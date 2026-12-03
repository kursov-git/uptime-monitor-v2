import { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { authenticateJWT, authenticateSseJWT, requireAdmin, blockApiKeyWrites } from '../lib/auth';
import { validateMonitorInputWithOptions, CreateMonitorBody } from '../lib/validation';
import { logAction } from '../services/auditService';
import { toFlappingStateView } from '../services/flapping';
import { sseService } from '../services/sse';
import { decrypt } from '../lib/crypto';
import { serverEnv } from '../lib/env';
import { buildMonitorData, downsampleHistoryResults, serializeMonitorForViewer } from './monitorRouteModel';
import {
    MONITOR_EXTRA_AGENTS_INCLUDE,
    executorsOf,
    publishExecutorChanges,
    resolveExtraAgentIds,
    serializeExtraAgents,
} from './monitorExecutors';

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
                ...MONITOR_EXTRA_AGENTS_INCLUDE,
            },
            orderBy: { createdAt: 'desc' },
        });

        const result = monitors.map(m => serializeMonitorForViewer({
            ...m,
            agentName: m.agent?.name || null,
            extraAgents: serializeExtraAgents(m.extraAgents),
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
                ...MONITOR_EXTRA_AGENTS_INCLUDE,
            },
        });

            if (!monitor) {
                return reply.status(404).send({ error: 'Monitor not found' });
            }

            return serializeMonitorForViewer({
                ...monitor,
                agentName: monitor.agent?.name || null,
                extraAgents: serializeExtraAgents(monitor.extraAgents),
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
                // Monitor-level availability: a result of a multi-executor
                // monitor counts as up unless every live executor was failing.
                prisma.checkResult.count({
                    where: {
                        ...whereClause,
                        OR: [{ isUpOverall: true }, { isUpOverall: null, isUp: true }],
                    },
                }),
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
            extraAgentIds,
        } = request.body;
        const extras = await resolveExtraAgentIds(prisma, extraAgentIds ?? [], agentId ?? null);
        if (extras.error !== undefined) {
            return reply.status(400).send({ errors: [{ field: 'extraAgentIds', message: extras.error }] });
        }
        const monitor = await prisma.monitor.create({
            include: MONITOR_EXTRA_AGENTS_INCLUDE,
            data: {
                ...buildMonitorData({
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
                extraAgents: { create: extras.ids.map((id) => ({ agentId: id })) },
            },
        });


        const user = request.user;
        await logAction('CREATE_MONITOR', user?.id, { monitorId: monitor.id, name: monitor.name }, request.ip);
        publishExecutorChanges(monitor.id, [], executorsOf(monitor), true);

        return reply.status(201).send(serializeMonitorForViewer({
            ...monitor,
            extraAgents: serializeExtraAgents(monitor.extraAgents),
        }, request.user));
    });

    // PUT /api/monitors/:id — update monitor (admin only)
    fastify.put<{ Params: { id: string }; Body: Partial<CreateMonitorBody> }>(
        '/:id',
        { preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin] },
        async (request, reply) => {
            const { id } = request.params;

            const existing = await prisma.monitor.findUnique({ where: { id }, include: { extraAgents: true } });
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
                extraAgentIds: body.extraAgentIds,
            }, {
                allowPrivateTargets: serverEnv.allowPrivateMonitorTargets,
            });
            if (errors.length > 0) {
                return reply.status(400).send({ errors });
            }

            const nextPrimary = body.agentId !== undefined ? body.agentId : existing.agentId;
            const extras = await resolveExtraAgentIds(
                prisma,
                body.extraAgentIds ?? existing.extraAgents.map((row) => row.agentId),
                nextPrimary ?? null,
            );
            if (extras.error !== undefined) {
                return reply.status(400).send({ errors: [{ field: 'extraAgentIds', message: extras.error }] });
            }

            const before = executorsOf(existing);
            const monitor = await prisma.monitor.update({
                where: { id },
                include: MONITOR_EXTRA_AGENTS_INCLUDE,
                data: {
                    extraAgents: {
                        deleteMany: {},
                        create: extras.ids.map((agentId) => ({ agentId })),
                    },
                    ...buildMonitorData({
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
                },
            });

            const after = executorsOf(monitor);
            // Per-executor streaks only matter while several executors run the
            // monitor, and only for current executors.
            await prisma.monitorAgentState.deleteMany({
                where: after.length > 1
                    ? { monitorId: monitor.id, agentId: { notIn: after } }
                    : { monitorId: monitor.id },
            });

            const user = request.user;
            await logAction('UPDATE_MONITOR', user?.id, { monitorId: monitor.id, name: monitor.name }, request.ip);
            publishExecutorChanges(monitor.id, before, after, true);

            return serializeMonitorForViewer({
                ...monitor,
                extraAgents: serializeExtraAgents(monitor.extraAgents),
            }, request.user);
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
                include: MONITOR_EXTRA_AGENTS_INCLUDE,
            });

            const user = request.user;
            const action = monitor.isActive ? 'RESUME_MONITOR' : 'PAUSE_MONITOR';
            await logAction(action, user?.id, { monitorId: monitor.id, name: monitor.name }, request.ip);
            const executors = executorsOf(monitor);
            publishExecutorChanges(monitor.id, executors, executors, monitor.isActive);

            return serializeMonitorForViewer({
                ...monitor,
                extraAgents: serializeExtraAgents(monitor.extraAgents),
            }, request.user);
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

            const existing = await prisma.monitor.findUnique({ where: { id }, include: { extraAgents: true } });
            if (!existing) {
                return reply.status(404).send({ error: 'Monitor not found' });
            }

            await prisma.monitor.delete({ where: { id } });

            const user = request.user;
            await logAction('DELETE_MONITOR', user?.id, { monitorId: existing.id, name: existing.name }, request.ip);
            publishExecutorChanges(existing.id, executorsOf(existing), [], false);

            return { success: true };
        }
    );
}
