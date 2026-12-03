import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { FastifyInstance } from 'fastify';
import bcrypt from 'bcrypt';
import { initApp } from '../index';
import prisma from '../lib/prisma';
import { serverEnv } from '../lib/env';

let app: FastifyInstance;

beforeAll(async () => {
    app = await initApp();
    await app.ready();
});

afterAll(async () => {
    await app.close();
});

beforeEach(async () => {
    await prisma.notificationHistory.deleteMany();
    await prisma.auditLog.deleteMany();
    await prisma.checkResult.deleteMany();
    await prisma.monitor.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.apiKey.deleteMany();
    await prisma.user.deleteMany();
});

async function createAdminToken() {
    const passwordHash = await bcrypt.hash('secret123', 10);
    const user = await prisma.user.create({
        data: { username: 'agents-admin', passwordHash, role: 'ADMIN' },
    });
    return app.jwt.sign({ id: user.id, username: user.username, role: user.role });
}

describe('Agents API (Integration)', () => {
    it('creates, lists, rotates and revokes agent token', async () => {
        const token = await createAdminToken();

        const createRes = await app.inject({
            method: 'POST',
            url: '/api/agents',
            headers: { Authorization: `Bearer ${token}` },
            payload: {
                name: 'us-east-1',
                heartbeatIntervalSec: 20,
                offlineAfterSec: 80,
            },
        });

        expect(createRes.statusCode).toBe(201);
        const created = JSON.parse(createRes.body);
        expect(created.agent.name).toBe('us-east-1');
        expect(typeof created.token).toBe('string');

        const listRes = await app.inject({
            method: 'GET',
            url: '/api/agents',
            headers: { Authorization: `Bearer ${token}` },
        });

        expect(listRes.statusCode).toBe(200);
        const list = JSON.parse(listRes.body);
        expect(list).toHaveLength(1);

        const rotateRes = await app.inject({
            method: 'POST',
            url: `/api/agents/${created.agent.id}/rotate-token`,
            headers: { Authorization: `Bearer ${token}` },
        });

        expect(rotateRes.statusCode).toBe(200);
        const rotated = JSON.parse(rotateRes.body);
        expect(typeof rotated.token).toBe('string');
        expect(rotated.token).not.toBe(created.token);

        const revokeRes = await app.inject({
            method: 'POST',
            url: `/api/agents/${created.agent.id}/revoke`,
            headers: { Authorization: `Bearer ${token}` },
        });
        expect(revokeRes.statusCode).toBe(200);

        const revokedAgent = await prisma.agent.findUniqueOrThrow({ where: { id: created.agent.id } });
        expect(revokedAgent.revokedAt).not.toBeNull();
        expect(revokedAgent.status).toBe('OFFLINE');

        const audit = await prisma.auditLog.findMany({ orderBy: { timestamp: 'asc' } });
        const actions = audit.map((a) => a.action);
        expect(actions).toContain('AGENT_CREATED');
        expect(actions).toContain('AGENT_TOKEN_ROTATED');
        expect(actions).toContain('AGENT_REVOKED');
    });

    it('stores the operator-declared location and provider, and clears them with an empty string', async () => {
        const token = await createAdminToken();
        const createRes = await app.inject({
            method: 'POST',
            url: '/api/agents',
            headers: { Authorization: `Bearer ${token}` },
            payload: { name: 'ruvdsekb', location: ' Екатеринбург, Россия ', provider: 'RUVDS' },
        });
        expect(createRes.statusCode).toBe(201);
        const created = JSON.parse(createRes.body).agent;
        expect(created).toMatchObject({ location: 'Екатеринбург, Россия', provider: 'RUVDS' });
        expect(created).not.toHaveProperty('lastSeenCountry');

        const patchRes = await app.inject({
            method: 'PATCH',
            url: `/api/agents/${created.id}`,
            headers: { Authorization: `Bearer ${token}` },
            payload: { location: 'Москва, Россия', provider: '' },
        });
        expect(patchRes.statusCode).toBe(200);
        expect(JSON.parse(patchRes.body)).toMatchObject({ location: 'Москва, Россия', provider: null });

        const tooLong = await app.inject({
            method: 'PATCH',
            url: `/api/agents/${created.id}`,
            headers: { Authorization: `Bearer ${token}` },
            payload: { provider: 'x'.repeat(121) },
        });
        expect(tooLong.statusCode).toBe(400);

        const listRes = await app.inject({ method: 'GET', url: '/api/agents', headers: { Authorization: `Bearer ${token}` } });
        expect(JSON.parse(listRes.body)[0]).toMatchObject({ location: 'Москва, Россия', provider: null });
    });

    it('deletes an unassigned agent and preserves historical results via set-null', async () => {
        const token = await createAdminToken();

        const createRes = await app.inject({
            method: 'POST',
            url: '/api/agents',
            headers: { Authorization: `Bearer ${token}` },
            payload: {
                name: 'to-delete',
            },
        });

        expect(createRes.statusCode).toBe(201);
        const created = JSON.parse(createRes.body);

        const monitor = await prisma.monitor.create({
            data: {
                name: 'historical-monitor',
                url: 'https://example.com/historical',
            },
        });

        await prisma.checkResult.create({
            data: {
                monitorId: monitor.id,
                agentId: created.agent.id,
                isUp: true,
                responseTimeMs: 50,
            },
        });

        const deleteRes = await app.inject({
            method: 'DELETE',
            url: `/api/agents/${created.agent.id}`,
            headers: { Authorization: `Bearer ${token}` },
        });

        expect(deleteRes.statusCode).toBe(204);

        const deletedAgent = await prisma.agent.findUnique({ where: { id: created.agent.id } });
        expect(deletedAgent).toBeNull();

        const result = await prisma.checkResult.findFirstOrThrow();
        expect(result.agentId).toBeNull();

        const audit = await prisma.auditLog.findMany({ orderBy: { timestamp: 'asc' } });
        expect(audit.map((entry) => entry.action)).toContain('AGENT_DELETED');
    });

    it('rejects deleting an agent that still has assigned monitors', async () => {
        const token = await createAdminToken();

        const createRes = await app.inject({
            method: 'POST',
            url: '/api/agents',
            headers: { Authorization: `Bearer ${token}` },
            payload: {
                name: 'assigned-agent',
            },
        });

        expect(createRes.statusCode).toBe(201);
        const created = JSON.parse(createRes.body);

        await prisma.monitor.create({
            data: {
                name: 'bound-monitor',
                url: 'https://example.com/bound',
                agentId: created.agent.id,
            },
        });

        const deleteRes = await app.inject({
            method: 'DELETE',
            url: `/api/agents/${created.agent.id}`,
            headers: { Authorization: `Bearer ${token}` },
        });

        expect(deleteRes.statusCode).toBe(409);
        expect(JSON.parse(deleteRes.body).error).toContain('assigned monitors');
    });

    it('counts unassigned monitors on BUILTIN_AGENT_ID and blocks deleting it', async () => {
        const token = await createAdminToken();
        const createRes = await app.inject({
            method: 'POST',
            url: '/api/agents',
            headers: { Authorization: `Bearer ${token}` },
            payload: { name: 'uptime-main' },
        });
        expect(createRes.statusCode).toBe(201);
        const created = JSON.parse(createRes.body);

        await prisma.monitor.create({
            data: { name: 'cp-monitor', url: 'https://example.com/cp', agentId: null },
        });

        const previousBuiltinId = serverEnv.builtinAgentId;
        serverEnv.builtinAgentId = created.agent.id;
        try {
            const listRes = await app.inject({
                method: 'GET',
                url: '/api/agents',
                headers: { Authorization: `Bearer ${token}` },
            });
            expect(listRes.statusCode).toBe(200);
            const list = JSON.parse(listRes.body);
            expect(list[0]._count.monitors).toBe(1);

            const rotateRes = await app.inject({
                method: 'POST',
                url: `/api/agents/${created.agent.id}/rotate-token`,
                headers: { Authorization: `Bearer ${token}` },
            });
            expect(rotateRes.statusCode).toBe(200);

            const revokeRes = await app.inject({
                method: 'POST',
                url: `/api/agents/${created.agent.id}/revoke`,
                headers: { Authorization: `Bearer ${token}` },
            });
            expect(revokeRes.statusCode).toBe(409);
            expect(JSON.parse(revokeRes.body).error).toContain('BUILTIN_AGENT_ID');

            const deleteRes = await app.inject({
                method: 'DELETE',
                url: `/api/agents/${created.agent.id}`,
                headers: { Authorization: `Bearer ${token}` },
            });
            expect(deleteRes.statusCode).toBe(409);
            expect(JSON.parse(deleteRes.body).error).toContain('BUILTIN_AGENT_ID');
        } finally {
            serverEnv.builtinAgentId = previousBuiltinId;
        }
    });
});
