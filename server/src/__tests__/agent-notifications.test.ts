import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FastifyInstance } from 'fastify';
import axios from 'axios';
import { initApp } from '../index';
import prisma from '../lib/prisma';
import { serverEnv } from '../lib/env';
import { hashAgentToken } from '../services/agentAuth';
import { AgentOfflineMonitorService } from '../services/agentOfflineMonitor';
import { DELIVERY_MAX_ATTEMPTS, NotificationDeliveryService } from '../services/notifications';
import { FlappingService } from '../services/flapping';
import { createAdminToken, resetAuthTestState } from './authTestUtils';

vi.mock('axios');
vi.mock('@uptime-monitor/checker', () => ({
    performCheck: vi.fn(),
}));
const mockedAxios = vi.mocked(axios, true);

let app: FastifyInstance;
// Delivery runs in the notifier role; tests drive it explicitly.
const deliver = (now?: Date) => new NotificationDeliveryService(prisma).tick(now);

beforeAll(async () => {
    app = await initApp();
    await app.ready();
});

afterAll(async () => {
    await app.close();
});

beforeEach(async () => {
    await prisma.notificationHistory.deleteMany();
    await prisma.notificationOutbox.deleteMany();
    await prisma.monitorNotificationOverride.deleteMany();
    await prisma.checkResult.deleteMany();
    await prisma.monitor.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.notificationSettings.deleteMany();
    await prisma.auditLog.deleteMany();
    await resetAuthTestState();
    vi.clearAllMocks();
    mockedAxios.post.mockResolvedValue({ data: { ok: true, result: 'success' } });

    await prisma.notificationSettings.create({
        data: {
            appBaseUrl: 'https://uptime.example.com',
            flappingFailCount: 1,
            flappingIntervalSec: 300,
            telegramEnabled: true,
            telegramBotToken: 'test-bot-token',
            telegramChatId: '12345',
        },
    });
});

describe('Agent notification flows', () => {
    it('sends monitor down notifications for results posted by a remote agent', async () => {
        const rawToken = 'remote-agent-token';
        const agent = await prisma.agent.create({
            data: {
                name: 'ruvdsekb',
                tokenHash: hashAgentToken(rawToken),
            },
        });

        const monitor = await prisma.monitor.create({
            data: {
                name: 'Remote API',
                url: 'https://remote.example.com/health',
                agentId: agent.id,
            },
        });

        const response = await app.inject({
            method: 'POST',
            url: '/api/agent/results',
            headers: {
                Authorization: `Bearer ${rawToken}`,
            },
            payload: {
                results: [{
                    idempotencyKey: 'remote-result-1',
                    monitorId: monitor.id,
                    isUp: false,
                    responseTimeMs: 412,
                    statusCode: 503,
                    error: 'Expected status 200, got 503',
                }],
            },
        });

        expect(response.statusCode).toBe(200);
        expect(mockedAxios.post).not.toHaveBeenCalled();
        await deliver();
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('Check source: ruvdsekb');
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('HTTP status: 503');
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('/monitors/');

        const history = await prisma.notificationHistory.findMany({
            where: { monitorId: monitor.id },
        });
        expect(history).toHaveLength(1);
        expect(history[0].channel).toBe('TELEGRAM');
        expect(history[0].status).toBe('SUCCESS');
    });

    it('sends an OFFLINE notification when an agent becomes stale', async () => {
        const staleAgent = await prisma.agent.create({
            data: {
                name: 'cloudruvm1',
                tokenHash: 'cloudruvm1-token-hash',
                status: 'ONLINE',
                lastSeen: new Date('2026-03-11T06:00:00.000Z'),
                offlineAfterSec: 90,
            },
        });

        await prisma.monitor.create({
            data: {
                name: 'Cloud API',
                url: 'https://cloud.example.com/health',
                agentId: staleAgent.id,
            },
        });

        const service = new AgentOfflineMonitorService();
        const changed = await service.tick(new Date('2026-03-11T06:05:00.000Z'));

        expect(changed).toBe(1);
        await deliver();
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('cloudruvm1');
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('Assigned monitors: 1');
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('/agents');

        const updatedAgent = await prisma.agent.findUniqueOrThrow({ where: { id: staleAgent.id } });
        expect(updatedAgent.status).toBe('OFFLINE');

        const history = await prisma.notificationHistory.findMany({
            where: { monitorId: null },
        });
        expect(history).toHaveLength(1);
        expect(history[0].channel).toBe('TELEGRAM');
        expect(history[0].status).toBe('SUCCESS');
    });

    it('sends an ONLINE notification when an offline agent reconnects', async () => {
        const rawToken = 'recovered-agent-token';
        const previousLastSeen = new Date('2026-03-11T06:00:00.000Z');
        const agent = await prisma.agent.create({
            data: {
                name: 'cloudruvm1',
                tokenHash: hashAgentToken(rawToken),
                status: 'OFFLINE',
                lastSeen: previousLastSeen,
                lastSeenIp: '203.0.113.5',
            },
        });

        await prisma.monitor.create({
            data: {
                name: 'Cloud API',
                url: 'https://cloud.example.com/health',
                agentId: agent.id,
            },
        });

        const response = await app.inject({
            method: 'POST',
            url: '/api/agent/heartbeat',
            headers: {
                Authorization: `Bearer ${rawToken}`,
            },
            payload: {
                agentVersion: '1.0.0',
            },
        });

        expect(response.statusCode).toBe(200);
        await deliver();
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('cloudruvm1');
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('is ONLINE again');
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('Assigned monitors: 1');
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('/agents');

        const updatedAgent = await prisma.agent.findUniqueOrThrow({ where: { id: agent.id } });
        expect(updatedAgent.status).toBe('ONLINE');
        expect(updatedAgent.lastSeen.getTime()).toBeGreaterThan(previousLastSeen.getTime());

        const history = await prisma.notificationHistory.findMany({
            where: { monitorId: null },
            orderBy: { timestamp: 'asc' },
        });
        expect(history).toHaveLength(1);
        expect(history[0].channel).toBe('TELEGRAM');
        expect(history[0].status).toBe('SUCCESS');
    });

    it('sends OFFLINE and ONLINE notifications across a full recovery cycle', async () => {
        const rawToken = 'full-cycle-agent-token';
        const previousLastSeen = new Date('2026-03-11T06:00:00.000Z');
        const agent = await prisma.agent.create({
            data: {
                name: 'ruvdsekb',
                tokenHash: hashAgentToken(rawToken),
                status: 'ONLINE',
                lastSeen: previousLastSeen,
                lastSeenIp: '203.0.113.6',
                offlineAfterSec: 90,
            },
        });

        await prisma.monitor.create({
            data: {
                name: 'Remote API',
                url: 'https://remote.example.com/health',
                agentId: agent.id,
            },
        });

        const service = new AgentOfflineMonitorService();
        const changed = await service.tick(new Date('2026-03-11T06:05:00.000Z'));

        expect(changed).toBe(1);
        await deliver();
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('is OFFLINE');

        const heartbeatResponse = await app.inject({
            method: 'POST',
            url: '/api/agent/heartbeat',
            headers: {
                Authorization: `Bearer ${rawToken}`,
            },
            payload: {
                agentVersion: '1.0.0',
            },
        });

        expect(heartbeatResponse.statusCode).toBe(200);
        await deliver();
        expect(mockedAxios.post).toHaveBeenCalledTimes(2);
        expect(mockedAxios.post.mock.calls[1]?.[1]?.text).toContain('is ONLINE again');
        expect(mockedAxios.post.mock.calls[1]?.[1]?.text).toContain('Assigned monitors: 1');

        const updatedAgent = await prisma.agent.findUniqueOrThrow({ where: { id: agent.id } });
        expect(updatedAgent.status).toBe('ONLINE');
        expect(updatedAgent.lastSeen.getTime()).toBeGreaterThan(previousLastSeen.getTime());

        const history = await prisma.notificationHistory.findMany({
            where: { monitorId: null },
            orderBy: { timestamp: 'asc' },
        });
        expect(history).toHaveLength(2);
        expect(history.every((entry) => entry.channel === 'TELEGRAM')).toBe(true);
        expect(history.every((entry) => entry.status === 'SUCCESS')).toBe(true);
    });

    it('answers POST /results without waiting for a slow notifier', async () => {
        const rawToken = 'slow-notifier-agent-token';
        const agent = await prisma.agent.create({
            data: { name: 'ruvdsekb', tokenHash: hashAgentToken(rawToken) },
        });
        const monitor = await prisma.monitor.create({
            data: { name: 'Remote API', url: 'https://remote.example.com/health', agentId: agent.id },
        });
        // Telegram that answers after 4 s.
        mockedAxios.post.mockImplementation(() => new Promise((resolve) => {
            setTimeout(() => resolve({ data: { ok: true } }), 4_000);
        }));

        const startedAt = Date.now();
        const response = await app.inject({
            method: 'POST',
            url: '/api/agent/results',
            headers: { Authorization: `Bearer ${rawToken}` },
            payload: {
                results: [{
                    idempotencyKey: 'slow-notifier-result-1',
                    monitorId: monitor.id,
                    isUp: false,
                    responseTimeMs: 30,
                    statusCode: 503,
                    error: 'Expected status 200, got 503',
                }],
            },
        });
        const elapsedMs = Date.now() - startedAt;

        expect(response.statusCode).toBe(200);
        expect(response.json().acceptedCount).toBe(1);
        expect(elapsedMs).toBeLessThan(1_000);
        expect(mockedAxios.post).not.toHaveBeenCalled();

        const queued = await prisma.notificationOutbox.findMany({ where: { monitorId: monitor.id } });
        expect(queued).toHaveLength(1);
        expect(queued[0]).toMatchObject({ channel: 'TELEGRAM', status: 'PENDING', eventType: 'MONITOR_DOWN' });
    }, 15_000);

    it('delivers a queued event after the delivery process restarts', async () => {
        const rawToken = 'restart-agent-token';
        const agent = await prisma.agent.create({
            data: { name: 'retzor-nl', tokenHash: hashAgentToken(rawToken) },
        });
        const monitor = await prisma.monitor.create({
            data: { name: 'Remote API', url: 'https://remote.example.com/health', agentId: agent.id },
        });
        await app.inject({
            method: 'POST',
            url: '/api/agent/results',
            headers: { Authorization: `Bearer ${rawToken}` },
            payload: {
                results: [{
                    idempotencyKey: 'restart-result-1',
                    monitorId: monitor.id,
                    isUp: false,
                    responseTimeMs: 30,
                    error: 'connect ECONNREFUSED',
                }],
            },
        });

        // First delivery process: Telegram fails, row stays queued for a retry; then the process dies.
        mockedAxios.post.mockRejectedValueOnce(new Error('socket hang up'));
        const t0 = new Date();
        await new NotificationDeliveryService(prisma).tick(t0);
        let row = await prisma.notificationOutbox.findFirstOrThrow({ where: { monitorId: monitor.id } });
        expect(row).toMatchObject({ status: 'PENDING', attempts: 1, lastError: 'socket hang up' });
        expect(await prisma.notificationHistory.count()).toBe(0);

        // A new process after restart: nothing in memory, the row is still due.
        const later = new Date(row.nextAttemptAt.getTime() + 1);
        await new NotificationDeliveryService(prisma).tick(later);
        row = await prisma.notificationOutbox.findFirstOrThrow({ where: { monitorId: monitor.id } });
        expect(row).toMatchObject({ status: 'SENT', attempts: 2 });
        expect(mockedAxios.post).toHaveBeenCalledTimes(2);

        const history = await prisma.notificationHistory.findMany({ where: { monitorId: monitor.id } });
        expect(history).toHaveLength(1);
        expect(history[0].status).toBe('SUCCESS');
    });

    it('gives up after the attempt limit and records one FAILED history row', async () => {
        await prisma.notificationOutbox.create({
            data: { channel: 'TELEGRAM', scope: 'SYSTEM', eventType: 'AGENT_OFFLINE', message: 'x' },
        });
        mockedAxios.post.mockRejectedValue(new Error('socket hang up'));

        let now = new Date();
        for (let attempt = 0; attempt < DELIVERY_MAX_ATTEMPTS; attempt++) {
            await deliver(now);
            now = new Date(now.getTime() + 60 * 60_000);
        }

        const row = await prisma.notificationOutbox.findFirstOrThrow();
        expect(row).toMatchObject({ status: 'FAILED', attempts: DELIVERY_MAX_ATTEMPTS });
        const history = await prisma.notificationHistory.findMany();
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({ status: 'FAILED', error: 'socket hang up' });
    });

    it('keeps per-channel order: a row waiting for retry holds back later rows', async () => {
        await prisma.notificationOutbox.create({
            data: { channel: 'TELEGRAM', scope: 'SYSTEM', eventType: 'MONITOR_DOWN', message: 'down', createdAt: new Date(Date.now() - 2_000) },
        });
        await prisma.notificationOutbox.create({
            data: { channel: 'TELEGRAM', scope: 'SYSTEM', eventType: 'MONITOR_RECOVERED', message: 'up', createdAt: new Date(Date.now() - 1_000) },
        });
        mockedAxios.post.mockRejectedValueOnce(new Error('socket hang up'));

        await deliver();
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(await prisma.notificationOutbox.count({ where: { status: 'PENDING' } })).toBe(2);

        await deliver(new Date(Date.now() + 60 * 60_000));
        expect(mockedAxios.post.mock.calls.map((call) => call[1]?.text)).toEqual(['down', 'down', 'up']);
    });

    it('serves builtin-worker alert state from the DB to a separate API instance', async () => {
        const { performCheck } = await import('@uptime-monitor/checker');
        vi.mocked(performCheck).mockResolvedValue({
            isUp: false,
            responseTimeMs: 12,
            statusCode: 502,
            error: 'Expected status 200, got 502',
            ssl: null,
        });
        await prisma.notificationSettings.updateMany({ data: { flappingFailCount: 3 } });
        const monitor = await prisma.monitor.create({
            data: { name: 'Builtin API', url: 'https://builtin.example.com/health' },
        });

        // The worker gets its own module graph: in split runtime it is a separate
        // process, so it shares nothing with the API but the database.
        vi.resetModules();
        const { CheckWorker } = await import('../worker');
        const { default: workerPrisma } = await import('../lib/prisma');
        const worker = new CheckWorker(workerPrisma);
        await worker.runMonitorCheck(monitor);
        await worker.runMonitorCheck(monitor);
        await workerPrisma.$disconnect();

        const adminToken = await createAdminToken(app, 'split-admin');
        const list = await app.inject({
            method: 'GET',
            url: '/api/monitors',
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        const listed = list.json().find((entry: { id: string }) => entry.id === monitor.id);
        expect(listed.flappingState).toEqual({
            isFlapping: true,
            consecutiveFailures: 2,
            firstFailureTime: expect.any(String),
            lastError: 'Expected status 200, got 502',
        });

        const single = await app.inject({
            method: 'GET',
            url: `/api/monitors/${monitor.id}`,
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        expect(single.json().flappingState).toMatchObject({ isFlapping: true, consecutiveFailures: 2 });
        expect(single.json().alertState).toBeUndefined();
    });

    it('sends Zulip with the default stream/topic when they are empty, for monitor and agent events', async () => {
        await prisma.notificationSettings.updateMany({
            data: {
                telegramEnabled: false,
                zulipEnabled: true,
                zulipBotEmail: 'bot@zulip.example.com',
                zulipApiKey: 'zulip-key',
                zulipServerUrl: 'https://zulip.example.com',
                zulipStream: '',
                zulipTopic: null,
            },
        });
        await prisma.notificationOutbox.createMany({
            data: [
                { channel: 'ZULIP', scope: 'MONITOR', eventType: 'MONITOR_DOWN', message: '<b>down</b>' },
                { channel: 'ZULIP', scope: 'SYSTEM', eventType: 'AGENT_OFFLINE', message: 'offline' },
            ],
        });

        await deliver();

        expect(mockedAxios.post).toHaveBeenCalledTimes(2);
        for (const call of mockedAxios.post.mock.calls) {
            const form = new URLSearchParams(call[1] as string);
            expect(form.get('to')).toBe('alerts');
            expect(form.get('topic')).toBe('uptime-monitor');
        }
        const contents = mockedAxios.post.mock.calls.map((call) => new URLSearchParams(call[1] as string).get('content'));
        expect(contents.sort()).toEqual(['**down**', 'offline']); // HTML rendered to Zulip markdown
    });

    it('registers a new agent as OFFLINE: no offline alert before install, no "online again" on first heartbeat', async () => {
        const adminToken = await createAdminToken(app, 'agent-admin');
        const created = await app.inject({
            method: 'POST',
            url: '/api/agents',
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: { name: 'fresh-host' },
        });
        expect(created.statusCode).toBe(201);
        expect(created.json().agent.status).toBe('OFFLINE');

        // Long after registration, still not installed: the offline monitor stays quiet.
        await new AgentOfflineMonitorService().tick(new Date(Date.now() + 60 * 60_000));
        const token = created.json().token as string;
        const heartbeat = await app.inject({
            method: 'POST',
            url: '/api/agent/heartbeat',
            headers: { Authorization: `Bearer ${token}` },
            payload: { agentVersion: '1.1.0' },
        });
        expect(heartbeat.statusCode).toBe(200);

        await deliver();
        expect(mockedAxios.post).not.toHaveBeenCalled();
        const agent = await prisma.agent.findUniqueOrThrow({ where: { id: created.json().agent.id } });
        expect(agent.status).toBe('ONLINE');
    });

    it('attributes unassigned monitor alerts and offline/online counts to BUILTIN_AGENT_ID', async () => {
        const rawToken = 'local-builtin-agent-token';
        const previousLastSeen = new Date('2026-03-11T06:00:00.000Z');
        const localAgent = await prisma.agent.create({
            data: {
                name: 'uptime-main',
                tokenHash: hashAgentToken(rawToken),
                status: 'ONLINE',
                lastSeen: previousLastSeen,
                lastSeenIp: '144.31.61.49',
                offlineAfterSec: 90,
            },
        });

        const monitor = await prisma.monitor.create({
            data: {
                name: 'Control Plane Target',
                url: 'https://cp.example.com/health',
                agentId: null,
            },
        });

        const previousBuiltinId = serverEnv.builtinAgentId;
        serverEnv.builtinAgentId = localAgent.id;
        try {
            const resultRes = await app.inject({
                method: 'POST',
                url: '/api/agent/results',
                headers: { Authorization: `Bearer ${rawToken}` },
                payload: {
                    results: [{
                        idempotencyKey: 'cp-down-1',
                        monitorId: monitor.id,
                        isUp: false,
                        responseTimeMs: 222,
                        statusCode: 503,
                        error: 'Expected status 200, got 503',
                    }],
                },
            });
            expect(resultRes.statusCode).toBe(200);
            await deliver();
            expect(mockedAxios.post).toHaveBeenCalledTimes(1);
            expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('Check source: uptime-main');

            const offlineChanged = await new AgentOfflineMonitorService().tick(new Date('2026-03-11T06:05:00.000Z'));
            expect(offlineChanged).toBe(1);
            await deliver();
            expect(mockedAxios.post).toHaveBeenCalledTimes(2);
            expect(mockedAxios.post.mock.calls[1]?.[1]?.text).toContain('uptime-main');
            expect(mockedAxios.post.mock.calls[1]?.[1]?.text).toContain('Assigned monitors: 1');

            const heartbeatRes = await app.inject({
                method: 'POST',
                url: '/api/agent/heartbeat',
                headers: { Authorization: `Bearer ${rawToken}` },
                payload: { agentVersion: '1.1.0' },
            });
            expect(heartbeatRes.statusCode).toBe(200);
            await deliver();
            expect(mockedAxios.post).toHaveBeenCalledTimes(3);
            expect(mockedAxios.post.mock.calls[2]?.[1]?.text).toContain('is ONLINE again');
            expect(mockedAxios.post.mock.calls[2]?.[1]?.text).toContain('Assigned monitors: 1');
        } finally {
            serverEnv.builtinAgentId = previousBuiltinId;
        }
    });

    it('acknowledges stored results even when alert processing fails for one of them', async () => {
        const agent = await prisma.agent.create({ data: { name: 'flaky-db', tokenHash: hashAgentToken('flaky-db-token') } });
        const [m1, m2] = await Promise.all([
            prisma.monitor.create({ data: { name: 'A', url: 'https://a.example.com', agentId: agent.id } }),
            prisma.monitor.create({ data: { name: 'B', url: 'https://b.example.com', agentId: agent.id } }),
        ]);
        const original = FlappingService.prototype.handleCheckResult;
        const spy = vi.spyOn(FlappingService.prototype, 'handleCheckResult').mockImplementation(function (this: FlappingService, monitor, ...rest) {
            if (monitor.id === m1.id) return Promise.reject(new Error('database is locked'));
            return original.call(this, monitor, ...rest);
        });
        try {
            const response = await app.inject({
                method: 'POST',
                url: '/api/agent/results',
                headers: { Authorization: 'Bearer flaky-db-token' },
                payload: {
                    results: [
                        { idempotencyKey: 'flaky-db-1', monitorId: m1.id, isUp: false, responseTimeMs: 5, error: 'down' },
                        { idempotencyKey: 'flaky-db-2', monitorId: m2.id, isUp: false, responseTimeMs: 5, error: 'down' },
                    ],
                },
            });
            expect(response.statusCode).toBe(200);
            expect(response.json().acceptedCount).toBe(2);
            expect(await prisma.monitorAlertState.findUnique({ where: { monitorId: m2.id } })).not.toBeNull();
        } finally {
            spy.mockRestore();
        }
    });
});
