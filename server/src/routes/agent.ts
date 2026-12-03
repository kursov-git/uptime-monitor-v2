import { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../lib/prisma';
import { authenticateAgent } from '../services/agentAuth';
import { agentSseService } from '../services/agentSse';
import { logAction } from '../services/auditService';
import { persistAgentResults } from '../services/agentResults';
import { serverEnv } from '../lib/env';
import { FlappingService } from '../services/flapping';
import { enqueueNotification } from '../services/notifications';
import { resolveAgentGeo } from '../services/geoip';
import { buildAgentOnlineMessage } from '../services/notificationMessages';
import { MONITOR_ALERT_SELECT, MONITOR_CHECK_SELECT } from '../lib/monitorSelect';
import { logger } from '../lib/logger';
import { monitorExecutorIds, monitorWhereForAgent } from '../lib/builtinAgent';

const agentRouteLogger = logger.child({ component: 'agent-routes' });
import { buildAcceptedAgentResults, buildAgentJobsResponse, buildFlappingCheckContext } from './agentRouteModel';

const resultItemSchema = z.object({
    idempotencyKey: z.string().min(8),
    monitorId: z.string().uuid(),
    checkedAt: z.string().datetime().optional(),
    isUp: z.boolean(),
    responseTimeMs: z.number().int().nonnegative(),
    statusCode: z.number().int().min(100).max(599).nullable().optional(),
    error: z.string().max(4000).nullable().optional(),
    meta: z.object({
        ssl: z.object({
            expiresAt: z.string().datetime().nullable().optional(),
            daysRemaining: z.number().int().nullable().optional(),
            issuer: z.string().max(512).nullable().optional(),
            subject: z.string().max(512).nullable().optional(),
        }).optional(),
    }).passthrough().optional(),
});

const resultsSchema = z.object({
    results: z.array(resultItemSchema).min(1).max(500),
});

const heartbeatSchema = z.object({
    agentVersion: z.string().max(128).optional(),
    queueSize: z.number().int().nonnegative().optional(),
    inFlightChecks: z.number().int().nonnegative().optional(),
});

async function enqueueAgentOnlineNotification(
    tx: Prisma.TransactionClient,
    agent: { id: string; name: string },
    previousLastSeen: Date,
    recoveredAt: Date,
): Promise<void> {
    const [settings, monitorsCount] = await Promise.all([
        tx.notificationSettings.findFirst(),
        tx.monitor.count({ where: monitorWhereForAgent(agent.id) }),
    ]);

    if (!settings) {
        return;
    }

    await enqueueNotification(tx, {
        scope: 'SYSTEM',
        monitorId: null,
        eventType: 'AGENT_ONLINE',
        message: buildAgentOnlineMessage(agent.name, previousLastSeen, {
            appBaseUrl: settings.appBaseUrl,
            monitorsCount,
            offlineDurationSec: (recoveredAt.getTime() - previousLastSeen.getTime()) / 1000,
        }),
    });
}

export default async function agentRoutes(fastify: FastifyInstance) {
    // One instance per app: its flapping-settings cache (60 s) outlives a request.
    const flappingService = new FlappingService(prisma);

    fastify.get('/stream', {
        preHandler: [authenticateAgent],
    }, async (request, reply) => {
        const agent = request.agent!;
        if (!serverEnv.agentSseEnabled) {
            return reply.status(503).send({
                error: 'Agent SSE disabled',
                command: 'RESYNC_JOBS',
            });
        }

        const rawLastEventId = request.headers['last-event-id'];
        const lastEventId = typeof rawLastEventId === 'string'
            ? Number.parseInt(rawLastEventId, 10) || 0
            : 0;

        reply.raw.setHeader('Content-Type', 'text/event-stream');
        reply.raw.setHeader('Cache-Control', 'no-cache, no-transform');
        reply.raw.setHeader('Connection', 'keep-alive');
        reply.raw.setHeader('X-Accel-Buffering', 'no');
        reply.raw.flushHeaders();

        const added = agentSseService.addClient(reply, agent.id);
        if (!added) {
            reply.header('Retry-After', '5');
            return reply.status(503).send({ error: 'Too many SSE connections' });
        }

        const replayStatus = agentSseService.replaySince(agent.id, lastEventId);
        if (replayStatus.stale) {
            reply.raw.write('event: agent.command\ndata: {"command":"RESYNC_JOBS"}\n\n');
        } else if (lastEventId > 0) {
            agentSseService.replayToClient(reply, agent.id, lastEventId);
        }

        reply.raw.write('event: connected\ndata: {"status":"ok"}\n\n');
        return reply.hijack();
    });

    fastify.get('/jobs', {
        preHandler: [authenticateAgent],
    }, async (request) => {
        const agent = request.agent!;

        const jobs = await prisma.monitor.findMany({
            where: {
                isActive: true,
                ...monitorWhereForAgent(agent.id),
            },
            select: MONITOR_CHECK_SELECT,
            orderBy: { createdAt: 'asc' },
        });

        return buildAgentJobsResponse(agent, jobs);
    });

    fastify.post('/results', {
        preHandler: [authenticateAgent],
        config: {
            rateLimit: {
                max: 60,
                timeWindow: '1 minute',
            },
        },
        bodyLimit: 1_000_000,
    }, async (request, reply) => {
        const parse = resultsSchema.safeParse(request.body);
        if (!parse.success) {
            return reply.status(400).send({ error: 'Invalid payload', details: parse.error.issues });
        }

        const agent = request.agent!;
        const { results } = parse.data;

        const monitorIds = [...new Set(results.map(r => r.monitorId))];
        const allowedMonitors = await prisma.monitor.findMany({
            where: {
                id: { in: monitorIds },
                ...monitorWhereForAgent(agent.id),
            },
            select: {
                ...MONITOR_ALERT_SELECT,
                agentId: true,
                intervalSeconds: true,
                extraAgents: { select: { agentId: true } },
            },
        });
        const allowedSet = new Set(allowedMonitors.map(m => m.id));
        const allowedMonitorMap = new Map(allowedMonitors.map((monitor) => [monitor.id, monitor]));

        let acceptedCount = 0;
        let duplicateCount = 0;
        const { acceptedResults, failed } = buildAcceptedAgentResults(results, allowedSet);

        const persisted = await persistAgentResults(prisma, agent.id, acceptedResults);
        acceptedCount += persisted.acceptedCount;
        duplicateCount += persisted.duplicateCount;
        failed.push(...persisted.failed);

        if (persisted.persistedKeys.length > 0) {
            // Alert state and queued notifications only: delivery runs in the
            // notifier role, so a slow Telegram does not delay this response.
            const persistedKeySet = new Set(persisted.persistedKeys);

            for (const result of acceptedResults) {
                if (!persistedKeySet.has(result.idempotencyKey)) {
                    continue;
                }

                const monitor = allowedMonitorMap.get(result.monitorId);
                if (!monitor) {
                    continue;
                }

                // Results are already stored: a 500 here would make the agent
                // resend a batch that is then skipped as duplicates. Log and go
                // on; the next result of this monitor recomputes from the
                // stored state, so a missed transition is delayed, not lost.
                try {
                    const executorIds = monitorExecutorIds(
                        monitor.agentId,
                        monitor.extraAgents.map((extra) => extra.agentId),
                    );
                    if (executorIds.length > 1) {
                        await flappingService.handleMultiExecutorResult(
                            monitor,
                            executorIds,
                            { agentId: agent.id, resultIdempotencyKey: result.idempotencyKey },
                            result.isUp,
                            result.error,
                            buildFlappingCheckContext(result, agent.name),
                        );
                    } else {
                        await flappingService.handleCheckResult(
                            monitor,
                            result.isUp,
                            result.error,
                            buildFlappingCheckContext(result, agent.name)
                        );
                    }
                } catch (err) {
                    agentRouteLogger.error({ err, monitorId: monitor.id, agentId: agent.id }, 'Alert processing failed for a stored result');
                }
            }
        }

        return {
            acceptedCount,
            duplicateCount,
            failed,
        };
    });

    fastify.post('/heartbeat', {
        preHandler: [authenticateAgent],
        config: {
            rateLimit: {
                max: 120,
                timeWindow: '1 minute',
            },
        },
    }, async (request, reply) => {
        const parse = heartbeatSchema.safeParse(request.body ?? {});
        if (!parse.success) {
            return reply.status(400).send({ error: 'Invalid payload', details: parse.error.issues });
        }

        const agent = request.agent!;
        const reportedVersion = parse.data.agentVersion?.trim() || null;
        const recoveredAt = new Date();
        const geo = resolveAgentGeo(request.ip);
        const currentAgent = await prisma.agent.findUnique({
            where: { id: agent.id },
            select: {
                lastSeen: true,
                status: true,
                lastSeenIp: true,
            },
        });

        if (!currentAgent) {
            return reply.status(401).send({ error: 'Agent not found' });
        }

        const cameOnline = agent.status !== 'ONLINE';
        // First heartbeat of a newly registered agent: there was no OFFLINE
        // alert, so no "ONLINE again" either (lastSeenIp is set by every heartbeat).
        const notifyOnline = cameOnline && currentAgent.lastSeenIp !== null;
        const updated = await prisma.$transaction(async (tx) => {
            const row = await tx.agent.update({
                where: { id: agent.id },
                data: {
                    ...(reportedVersion ? { agentVersion: reportedVersion } : {}),
                    lastSeen: recoveredAt,
                    lastSeenIp: geo.ip,
                    lastSeenCountry: geo.country,
                    lastSeenCity: geo.city,
                    status: 'ONLINE',
                },
                select: {
                    heartbeatIntervalSec: true,
                },
            });
            if (notifyOnline) {
                await enqueueAgentOnlineNotification(tx, agent, currentAgent.lastSeen, recoveredAt);
            }
            return row;
        });

        if (cameOnline) {
            await logAction('AGENT_ONLINE', null, { agentId: agent.id });
        }

        return {
            now: recoveredAt.toISOString(),
            heartbeatIntervalSec: updated.heartbeatIntervalSec,
            commands: ['NONE'],
        };
    });
}
