import { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { authenticateJWT, authenticateSseJWT, requireAdmin, blockApiKeyWrites } from '../lib/auth';
import { validateMonitorInputWithOptions, CreateMonitorBody } from '../lib/validation';
import { logAction } from '../services/auditService';
import { toFlappingStateView } from '../services/flapping';
import { sseService } from '../services/sse';
import { agentSseService } from '../services/agentSse';
import { decrypt } from '../lib/crypto';
import { serverEnv } from '../lib/env';
import { resolveExecutorAgentId } from '../lib/builtinAgent';
import { buildMonitorData, downsampleHistoryResults, serializeMonitorForViewer } from './monitorRouteModel';

const MAX_MONITOR_STATS_LIMIT = 100000;
const DEFAULT_CHART_SAMPLE_POINTS = 1800;

export default async function monitorRoutes(fastify: FastifyInstance) {
    // GET /api/monitors/stream — Server-Sent Events for monitor updates
    fastify.get('/stream', {
        preHandler: [authenticateSseJWT],
    }, async (request, reply) => {
        reply.raw.setHeader('Content-Type', 'text/event-stream');
        reply.raw.setHeader('Cache-Control', 'no-cache, no-transform');
        reply.raw.setHeader('Connection', 'keep-alive');
        reply.raw.setHeader('X-Accel-Buffering', 'no');
        reply.raw.flushHeaders();

        const added = sseService.addClient(reply);
        if (!added) {
            reply.header('Retry-After', '5');
            return reply.status(503).send({ error: 'Too many SSE connections' });
        }

        // Send a connected event to verify it works
        reply.raw.write(`event: connected\ndata: {"status": "ok"}\n\n`);

        // Keep the request open
        return reply.hijack();
    });


    // GET /api/monitors — list all monitors (auth required)
    fastify.get('/', {
        preHandler: [authenticateJWT],
    }, async (request, reply) => {
        const monitors = await prisma.monitor.findMany({
            include: {
                agent: {
                    select: { id: true, name: true },
                },
                checkResults: {
                    orderBy: { timestamp: 'desc' },
                    take: 1,
                },
                alertState: true,
            },
            orderBy: { createdAt: 'desc' },
        });

        const result = monitors.map(m => serializeMonitorForViewer({
            ...m,
            agentName: m.agent?.name || null,
            requestBody: m.requestBody ?? null,
            lastCheck: m.checkResults[0] || null,
            checkResults: undefined,
            alertState: undefined,
            flappingState: toFlappingStateView(m.alertState),
        }, request.user));

        return result;
    });

    // GET /api/monitors/:id — single monitor with stats
    fastify.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
        '/:id',
        { preHandler: [authenticateJWT] },
        async (request, reply) => {
            const { id } = request.params;

            const limit = Math.min(parseInt(request.query.limit || '100', 10), MAX_MONITOR_STATS_LIMIT);

            const monitor = await prisma.monitor.findUnique({
                where: { id },
                include: {
                checkResults: {
                    orderBy: { timestamp: 'desc' },
                    take: limit,
                },
                agent: {
                    select: { id: true, name: true },
                },
                alertState: true,
            },
        });

            if (!monitor) {
                return reply.status(404).send({ error: 'Monitor not found' });
            }

            return serializeMonitorForViewer({
                ...monitor,
                agentName: monitor.agent?.name || null,
                requestBody: monitor.requestBody ?? null,
                lastCheck: monitor.checkResults[0] || null,
                checkResults: undefined,
                alertState: undefined,
                flappingState: toFlappingStateView(monitor.alertState),
            }, request.user);
        }
    );

    // GET /api/monitors/:id/stats — monitor history
    fastify.get<{ Params: { id: string }; Querystring: { limit?: string; offset?: string; from?: string; to?: string; sampleTo?: string } }>(
        '/:id/stats',
        { preHandler: [authenticateJWT] },
        async (request, reply) => {
            const { id } = request.params;

            const limit = Math.min(parseInt(request.query.limit || '100', 10), MAX_MONITOR_STATS_LIMIT);
            const offset = parseInt(request.query.offset || '0', 10);
            const sampleTo = request.query.sampleTo
                ? Math.min(parseInt(request.query.sampleTo, 10), DEFAULT_CHART_SAMPLE_POINTS)
                : null;
            const { from, to } = request.query;

            const whereClause: Prisma.CheckResultWhereInput = { monitorId: id };
            if (from || to) {
                whereClause.timestamp = {};
                if (from) {
                    whereClause.timestamp.gte = /^\d+$/.test(from) ? new Date(parseInt(from, 10)) : new Date(from);
                }
                if (to) {
                    whereClause.timestamp.lte = /^\d+$/.test(to) ? new Date(parseInt(to, 10)) : new Date(to);
                }
            }

            const [results, total, upCount, avgRes] = await Promise.all([
                prisma.checkResult.findMany({
                    where: whereClause,
                    orderBy: { timestamp: 'desc' },
                    take: limit,
                    skip: offset,
                }),
                prisma.checkResult.count({ where: whereClause }),
                prisma.checkResult.count({ where: { ...whereClause, isUp: true } }),
                prisma.checkResult.aggregate({
                    where: whereClause,
                    _avg: { responseTimeMs: true },
                }),
            ]);

            const overallUptimePercent = total > 0 ? ((upCount / total) * 100).toFixed(1) : '—';
            const overallAvgResponseMs = avgRes._avg.responseTimeMs ? Math.round(avgRes._avg.responseTimeMs) : 0;

            return {
                results: sampleTo ? downsampleHistoryResults(results, sampleTo) : results,
                total,
                limit,
                offset,
                overallUptimePercent,
                overallAvgResponseMs,
            };
        }
    );

    // POST /api/monitors — create monitor (admin only)
    fastify.post<{ Body: CreateMonitorBody }>('/', {
        preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin],
    }, async (request, reply) => {
        const errors = validateMonitorInputWithOptions(request.body, {
            allowPrivateTargets: serverEnv.allowPrivateMonitorTargets,
        });
        if (errors.length > 0) {
            return reply.status(400).send({ errors });
        }

        const {
            name,
            serviceName,
            type,
            url,
            dnsRecordType,
            agentId,
            method,
            intervalSeconds,
            timeoutSeconds,
            expectedStatus,
            expectedBody,
            requestBody,
            bodyAssertionType,
            bodyAssertionPath,
            headers,
            authMethod,
            authUrl,
            authPayload,
            authTokenRegex,
            sslExpiryEnabled,
            sslExpiryThresholdDays,
        } = request.body;
        const monitor = await prisma.monitor.create({
            data: buildMonitorData({
                name,
                serviceName,
                type: type || 'HTTP',
                url,
                dnsRecordType,
                agentId,
                method,
                intervalSeconds,
                timeoutSeconds,
                expectedStatus,
                expectedBody,
                requestBody,
                bodyAssertionType,
                bodyAssertionPath,
                headers,
                authMethod,
                authUrl,
                authPayload,
                authTokenRegex,
                sslExpiryEnabled,
                sslExpiryThresholdDays,
            }),
        });


        const user = request.user;
        await logAction('CREATE_MONITOR', user?.id, { monitorId: monitor.id, name: monitor.name }, request.ip);
        const targetAgentId = resolveExecutorAgentId(monitor.agentId);
        if (targetAgentId) {
            agentSseService.publish('monitor.upsert', { monitorId: monitor.id, agentId: targetAgentId });
        }

        return reply.status(201).send(serializeMonitorForViewer(monitor, request.user));
    });

    // PUT /api/monitors/:id — update monitor (admin only)
    fastify.put<{ Params: { id: string }; Body: Partial<CreateMonitorBody> }>(
        '/:id',
        { preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin] },
        async (request, reply) => {
            const { id } = request.params;

            const existing = await prisma.monitor.findUnique({ where: { id } });
            if (!existing) {
                return reply.status(404).send({ error: 'Monitor not found' });
            }

            const body = request.body;
            // GET returns the stored payload encrypted; a client that sends it
            // back unchanged means "keep it", not "encrypt this string again".
            const authPayloadInput = body.authPayload !== undefined && existing.authPayload !== null && body.authPayload === existing.authPayload
                ? undefined
                : body.authPayload;
            const errors = validateMonitorInputWithOptions({
                name: body.name ?? existing.name,
                serviceName: body.serviceName ?? existing.serviceName ?? undefined,
                type: body.type ?? existing.type,
                url: body.url ?? existing.url,
                dnsRecordType: body.dnsRecordType ?? existing.dnsRecordType,
                method: body.method ?? existing.method,
                intervalSeconds: body.intervalSeconds ?? existing.intervalSeconds,
                timeoutSeconds: body.timeoutSeconds ?? existing.timeoutSeconds,
                expectedStatus: body.expectedStatus ?? existing.expectedStatus,
                expectedBody: body.expectedBody ?? existing.expectedBody ?? undefined,
                requestBody: body.requestBody ?? existing.requestBody ?? undefined,
                bodyAssertionType: body.bodyAssertionType ?? existing.bodyAssertionType,
                bodyAssertionPath: body.bodyAssertionPath ?? existing.bodyAssertionPath ?? undefined,
                headers: body.headers ?? existing.headers ?? undefined,
                authMethod: body.authMethod ?? existing.authMethod,
                authUrl: body.authUrl ?? existing.authUrl ?? undefined,
                authPayload: authPayloadInput ?? (existing.authPayload ? decrypt(existing.authPayload) : undefined),
                authTokenRegex: body.authTokenRegex ?? existing.authTokenRegex ?? undefined,
                sslExpiryEnabled: body.sslExpiryEnabled ?? existing.sslExpiryEnabled,
                sslExpiryThresholdDays: body.sslExpiryThresholdDays ?? existing.sslExpiryThresholdDays,
                agentId: body.agentId !== undefined ? body.agentId : existing.agentId,
            }, {
                allowPrivateTargets: serverEnv.allowPrivateMonitorTargets,
            });
            if (errors.length > 0) {
                return reply.status(400).send({ errors });
            }

            const monitor = await prisma.monitor.update({
                where: { id },
                data: buildMonitorData({
                    name: body.name ?? existing.name,
                    serviceName: body.serviceName ?? existing.serviceName,
                    type: body.type ?? existing.type,
                    url: body.url ?? existing.url,
                    dnsRecordType: body.dnsRecordType ?? existing.dnsRecordType,
                    agentId: body.agentId !== undefined ? body.agentId : existing.agentId,
                    method: body.method ?? existing.method,
                    intervalSeconds: body.intervalSeconds ?? existing.intervalSeconds,
                    timeoutSeconds: body.timeoutSeconds ?? existing.timeoutSeconds,
                    expectedStatus: body.expectedStatus ?? existing.expectedStatus,
                    expectedBody: body.expectedBody ?? existing.expectedBody,
                    requestBody: body.requestBody ?? existing.requestBody,
                    bodyAssertionType: body.bodyAssertionType ?? existing.bodyAssertionType,
                    bodyAssertionPath: body.bodyAssertionPath ?? existing.bodyAssertionPath,
                    headers: body.headers ?? existing.headers,
                    authMethod: body.authMethod ?? existing.authMethod,
                    authUrl: body.authUrl ?? existing.authUrl,
                    authPayload: authPayloadInput ?? (existing.authPayload ? decrypt(existing.authPayload) : null),
                    authTokenRegex: body.authTokenRegex ?? existing.authTokenRegex,
                    sslExpiryEnabled: body.sslExpiryEnabled ?? existing.sslExpiryEnabled,
                    sslExpiryThresholdDays: body.sslExpiryThresholdDays ?? existing.sslExpiryThresholdDays,
                }),
            });

            const user = request.user;
            await logAction('UPDATE_MONITOR', user?.id, { monitorId: monitor.id, name: monitor.name }, request.ip);
            const previousAgentId = resolveExecutorAgentId(existing.agentId);
            const nextAgentId = resolveExecutorAgentId(monitor.agentId);
            if (previousAgentId && previousAgentId !== nextAgentId) {
                agentSseService.publish('monitor.delete', { monitorId: monitor.id, agentId: previousAgentId });
            }
            if (nextAgentId) {
                agentSseService.publish('monitor.upsert', { monitorId: monitor.id, agentId: nextAgentId });
            }

            return serializeMonitorForViewer(monitor, request.user);
        }
    );

    // PATCH /api/monitors/:id/toggle — pause/resume (admin only)
    fastify.patch<{ Params: { id: string } }>(
        '/:id/toggle',
        { preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin] },
        async (request, reply) => {
            const { id } = request.params;

            const existing = await prisma.monitor.findUnique({ where: { id } });
            if (!existing) {
                return reply.status(404).send({ error: 'Monitor not found' });
            }

            const monitor = await prisma.monitor.update({
                where: { id },
                data: { isActive: !existing.isActive },
            });

            const user = request.user;
            const action = monitor.isActive ? 'RESUME_MONITOR' : 'PAUSE_MONITOR';
            await logAction(action, user?.id, { monitorId: monitor.id, name: monitor.name }, request.ip);
            const targetAgentId = resolveExecutorAgentId(monitor.agentId);
            if (targetAgentId) {
                agentSseService.publish(
                    monitor.isActive ? 'monitor.upsert' : 'monitor.delete',
                    { monitorId: monitor.id, agentId: targetAgentId },
                );
            }

            return serializeMonitorForViewer(monitor, request.user);
        }
    );

    fastify.patch<{ Params: { id: string }; Body: { isPublic?: boolean } }>(
        '/:id/public',
        { preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin] },
        async (request, reply) => {
            const { id } = request.params;
            if (typeof request.body?.isPublic !== 'boolean') {
                return reply.status(400).send({ error: 'isPublic boolean is required' });
            }

            const existing = await prisma.monitor.findUnique({ where: { id } });
            if (!existing) {
                return reply.status(404).send({ error: 'Monitor not found' });
            }

            const monitor = await prisma.monitor.update({
                where: { id },
                data: { isPublic: request.body.isPublic },
            });

            await logAction(
                request.body.isPublic ? 'PUBLISH_MONITOR' : 'UNPUBLISH_MONITOR',
                request.user?.id,
                { monitorId: monitor.id, name: monitor.name },
                request.ip
            );

            return serializeMonitorForViewer(monitor, request.user);
        }
    );

    // DELETE /api/monitors/:id — delete monitor (admin only)
    fastify.delete<{ Params: { id: string } }>(
        '/:id',
        { preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin] },
        async (request, reply) => {
            const { id } = request.params;

            const existing = await prisma.monitor.findUnique({ where: { id } });
            if (!existing) {
                return reply.status(404).send({ error: 'Monitor not found' });
            }

            await prisma.monitor.delete({ where: { id } });

            const user = request.user;
            await logAction('DELETE_MONITOR', user?.id, { monitorId: existing.id, name: existing.name }, request.ip);
            const targetAgentId = resolveExecutorAgentId(existing.agentId);
            if (targetAgentId) {
                agentSseService.publish('monitor.delete', { monitorId: existing.id, agentId: targetAgentId });
            }

            return { success: true };
        }
    );
}
