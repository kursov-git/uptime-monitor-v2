import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FastifyInstance } from 'fastify';
import { initApp } from '../index';
import prisma from '../lib/prisma';
import { serverEnv } from '../lib/env';
import { agentSseService } from '../services/agentSse';
import { hashAgentToken } from '../services/agentAuth';
import { createAdminToken, resetAuthTestState } from './authTestUtils';

vi.mock('../services/geoip', () => ({
    resolveAgentGeo: vi.fn(() => ({ ip: '203.0.113.10', country: 'RU', city: 'Moscow' })),
}));

let app: FastifyInstance;
let adminToken: string;

beforeAll(async () => {
    app = await initApp();
    await app.ready();
});

afterAll(async () => {
    await app.close();
});

beforeEach(async () => {
    await prisma.notificationOutbox.deleteMany();
    await prisma.notificationHistory.deleteMany();
    await prisma.auditLog.deleteMany();
    await prisma.checkResult.deleteMany();
    await prisma.monitorAgentState.deleteMany();
    await prisma.monitorExtraAgent.deleteMany();
    await prisma.monitorAlertState.deleteMany();
    await prisma.monitorNotificationOverride.deleteMany();
    await prisma.monitor.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.apiKey.deleteMany();
    await prisma.user.deleteMany();
    await prisma.notificationSettings.deleteMany();
    await resetAuthTestState();
    vi.restoreAllMocks();
    await prisma.notificationSettings.create({
        data: { flappingFailCount: 2, flappingIntervalSec: 300, telegramEnabled: true, telegramBotToken: 't', telegramChatId: '1' },
    });
    adminToken = await createAdminToken(app, 'multi-admin');
});

async function agent(name: string) {
    const token = `${name}-token`;
    const row = await prisma.agent.create({ data: { name, tokenHash: hashAgentToken(token), status: 'ONLINE' } });
    return { ...row, token };
}

let resultSeq = 0;
async function report(token: string, monitorId: string, isUp: boolean) {
    resultSeq += 1;
    const res = await app.inject({
        method: 'POST',
        url: '/api/agent/results',
        headers: { Authorization: `Bearer ${token}` },
        payload: {
            results: [{
                idempotencyKey: `multi-${resultSeq}-${token}`,
                monitorId,
                checkedAt: new Date().toISOString(),
                isUp,
                responseTimeMs: 20,
                statusCode: isUp ? 200 : 503,
                error: isUp ? null : 'Expected status 200, got 503',
            }],
        },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as { acceptedCount: number; failed: Array<{ reason: string }> };
}

async function createMonitor(payload: Record<string, unknown>) {
    const res = await app.inject({
        method: 'POST',
        url: '/api/monitors/',
        headers: { Authorization: `Bearer ${adminToken}` },
        payload: { name: 'alutech-group.com', url: 'https://alutech-group.com', ...payload },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string; extraAgents: Array<{ id: string; name: string }> };
}

const events = async (monitorId: string) =>
    (await prisma.notificationOutbox.findMany({ where: { monitorId }, orderBy: { createdAt: 'asc' } }))
        .map((row) => row.eventType);

describe('Monitors with several executors', () => {
    it('serves the monitor to every executor only and accepts their results', async () => {
        const msk = await agent('msk');
        const ekb = await agent('ekb');
        const other = await agent('nl');
        const monitor = await createMonitor({ agentId: msk.id, extraAgentIds: [ekb.id] });
        expect(monitor.extraAgents).toEqual([{ id: ekb.id, name: 'ekb' }]);

        for (const [who, expected] of [[msk, true], [ekb, true], [other, false]] as const) {
            const jobs = await app.inject({ method: 'GET', url: '/api/agent/jobs', headers: { Authorization: `Bearer ${who.token}` } });
            expect(jobs.json().jobs.some((job: { monitorId: string }) => job.monitorId === monitor.id)).toBe(expected);
        }

        expect((await report(msk.token, monitor.id, true)).acceptedCount).toBe(1);
        expect((await report(ekb.token, monitor.id, true)).acceptedCount).toBe(1);
        expect((await report(other.token, monitor.id, true)).failed[0].reason).toBe('MONITOR_NOT_ASSIGNED_TO_AGENT');
    });

    it('alerts DOWN only when every executor fails, and RECOVERED when one is back', async () => {
        const msk = await agent('msk');
        const ekb = await agent('ekb');
        const monitor = await createMonitor({ agentId: msk.id, extraAgentIds: [ekb.id] });

        await report(ekb.token, monitor.id, true);
        await report(msk.token, monitor.id, false);
        await report(msk.token, monitor.id, false);
        await report(msk.token, monitor.id, false);
        expect(await events(monitor.id)).toEqual([]);

        await report(ekb.token, monitor.id, false);
        expect(await events(monitor.id)).toEqual([]);
        await report(ekb.token, monitor.id, false);
        expect(await events(monitor.id)).toEqual(['MONITOR_DOWN']);
        await report(msk.token, monitor.id, false);
        expect(await events(monitor.id)).toEqual(['MONITOR_DOWN']);

        await report(ekb.token, monitor.id, true);
        expect(await events(monitor.id)).toEqual(['MONITOR_DOWN', 'MONITOR_RECOVERED']);

        const results = await prisma.checkResult.findMany({ where: { monitorId: monitor.id }, orderBy: { timestamp: 'asc' } });
        // A failure seen from one location only does not count as downtime.
        expect(results.map((row) => [row.isUp, row.isUpOverall])).toEqual([
            [true, true],
            [false, true],
            [false, true],
            [false, true],
            [false, false],
            [false, false],
            [false, false],
            [true, true],
        ]);

        const stats = await app.inject({
            method: 'GET',
            url: `/api/monitors/${monitor.id}/stats`,
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        expect(stats.json().overallUptimePercent).toBe('62.5');
    });

    it('lets an offline executor drop out of the vote', async () => {
        const msk = await agent('msk');
        const ekb = await agent('ekb');
        const monitor = await createMonitor({ agentId: msk.id, extraAgentIds: [ekb.id] });

        await report(ekb.token, monitor.id, true);
        await prisma.agent.update({ where: { id: ekb.id }, data: { status: 'OFFLINE' } });
        await report(msk.token, monitor.id, false);
        await report(msk.token, monitor.id, false);
        expect(await events(monitor.id)).toEqual(['MONITOR_DOWN']);
    });

    it('keeps single-executor monitors on the original alert path', async () => {
        const msk = await agent('msk');
        const monitor = await createMonitor({ agentId: msk.id });
        expect(monitor.extraAgents).toEqual([]);

        await report(msk.token, monitor.id, false);
        await report(msk.token, monitor.id, false);
        expect(await events(monitor.id)).toEqual(['MONITOR_DOWN']);
        expect(await prisma.monitorAgentState.count()).toBe(0);
        const rows = await prisma.checkResult.findMany({ where: { monitorId: monitor.id } });
        expect(rows.every((row) => row.isUpOverall === null)).toBe(true);
    });

    it('treats the control plane as the primary executor of an unassigned monitor', async () => {
        const local = await agent('uptime-main');
        const ekb = await agent('ekb');
        const previousBuiltinId = serverEnv.builtinAgentId;
        serverEnv.builtinAgentId = local.id;
        try {
            // Listing the control-plane agent again as an extra is dropped.
            const monitor = await createMonitor({ agentId: null, extraAgentIds: [ekb.id, local.id] });
            expect(monitor.extraAgents).toEqual([{ id: ekb.id, name: 'ekb' }]);

            await report(ekb.token, monitor.id, true);
            await report(local.token, monitor.id, false);
            await report(local.token, monitor.id, false);
            expect(await events(monitor.id)).toEqual([]);
            await report(ekb.token, monitor.id, false);
            await report(ekb.token, monitor.id, false);
            expect(await events(monitor.id)).toEqual(['MONITOR_DOWN']);
        } finally {
            serverEnv.builtinAgentId = previousBuiltinId;
        }
    });

    it('tells each executor about changes of the executor list', async () => {
        const msk = await agent('msk');
        const ekb = await agent('ekb');
        const nl = await agent('nl');
        const publish = vi.spyOn(agentSseService, 'publish');
        const monitor = await createMonitor({ agentId: msk.id, extraAgentIds: [ekb.id] });
        expect(publish).toHaveBeenCalledWith('monitor.upsert', { monitorId: monitor.id, agentId: msk.id });
        expect(publish).toHaveBeenCalledWith('monitor.upsert', { monitorId: monitor.id, agentId: ekb.id });

        await report(ekb.token, monitor.id, false);
        publish.mockClear();
        const update = await app.inject({
            method: 'PUT',
            url: `/api/monitors/${monitor.id}`,
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: { extraAgentIds: [nl.id] },
        });
        expect(update.statusCode).toBe(200);
        expect(update.json().extraAgents).toEqual([{ id: nl.id, name: 'nl' }]);
        expect(publish).toHaveBeenCalledWith('monitor.delete', { monitorId: monitor.id, agentId: ekb.id });
        expect(publish).toHaveBeenCalledWith('monitor.upsert', { monitorId: monitor.id, agentId: nl.id });
        expect(publish).toHaveBeenCalledWith('monitor.upsert', { monitorId: monitor.id, agentId: msk.id });
        // The dropped executor's streak is removed with it.
        expect(await prisma.monitorAgentState.count({ where: { agentId: ekb.id } })).toBe(0);

        // A PUT without extraAgentIds keeps the list.
        const rename = await app.inject({
            method: 'PUT',
            url: `/api/monitors/${monitor.id}`,
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: { name: 'renamed' },
        });
        expect(rename.json().extraAgents).toEqual([{ id: nl.id, name: 'nl' }]);

        publish.mockClear();
        await app.inject({ method: 'PATCH', url: `/api/monitors/${monitor.id}/toggle`, headers: { Authorization: `Bearer ${adminToken}` } });
        expect(publish).toHaveBeenCalledWith('monitor.delete', { monitorId: monitor.id, agentId: msk.id });
        expect(publish).toHaveBeenCalledWith('monitor.delete', { monitorId: monitor.id, agentId: nl.id });
    });

    it('rejects unknown or revoked extra executors', async () => {
        const msk = await agent('msk');
        const revoked = await prisma.agent.create({
            data: { name: 'gone', tokenHash: hashAgentToken('gone-token'), revokedAt: new Date() },
        });
        for (const extra of [revoked.id, '11111111-1111-4111-8111-111111111111']) {
            const res = await app.inject({
                method: 'POST',
                url: '/api/monitors/',
                headers: { Authorization: `Bearer ${adminToken}` },
                payload: { name: 'x', url: 'https://example.com', agentId: msk.id, extraAgentIds: [extra] },
            });
            expect(res.statusCode).toBe(400);
        }
    });

    it('counts extra assignments on the agent and blocks deleting it', async () => {
        const msk = await agent('msk');
        const ekb = await agent('ekb');
        await createMonitor({ agentId: msk.id, extraAgentIds: [ekb.id] });

        const list = await app.inject({ method: 'GET', url: '/api/agents/', headers: { Authorization: `Bearer ${adminToken}` } });
        const counts = Object.fromEntries(list.json().map((row: { name: string; _count: { monitors: number } }) => [row.name, row._count.monitors]));
        expect(counts).toEqual({ msk: 1, ekb: 1 });

        const del = await app.inject({ method: 'DELETE', url: `/api/agents/${ekb.id}`, headers: { Authorization: `Bearer ${adminToken}` } });
        expect(del.statusCode).toBe(409);
    });
});
