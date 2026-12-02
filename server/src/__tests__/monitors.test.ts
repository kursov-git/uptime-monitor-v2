import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { FastifyInstance } from 'fastify';
import { initApp } from '../index';
import prisma from '../lib/prisma';
import bcrypt from 'bcrypt';
import { decrypt } from '../lib/crypto';

let app: FastifyInstance;
let adminToken: string;
let viewerToken: string;

beforeAll(async () => {
    app = await initApp();
    await app.ready();

    // Create test users
    const passwordHash = await bcrypt.hash('password123', 10);

    // Clean up first
    await prisma.checkResult.deleteMany();
    await prisma.monitor.deleteMany();
    await prisma.apiKey.deleteMany();
    await prisma.user.deleteMany();

    const admin = await prisma.user.create({
        data: { username: 'admin_mon', passwordHash, role: 'ADMIN' }
    });

    const viewer = await prisma.user.create({
        data: { username: 'viewer_mon', passwordHash, role: 'VIEWER' }
    });

    adminToken = app.jwt.sign({ id: admin.id, username: admin.username, role: admin.role });
    viewerToken = app.jwt.sign({ id: viewer.id, username: viewer.username, role: viewer.role });
});

afterAll(async () => {
    await app.close();
});

beforeEach(async () => {
    // Clear monitors before each test
    await prisma.checkResult.deleteMany();
    await prisma.monitor.deleteMany();
});

describe('Monitors API (Integration)', () => {
    it('should allow ADMIN to create monitor', async () => {
        const res = await app.inject({
            method: 'POST',
            url: '/api/monitors/',
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: {
                name: 'Test Monitor',
                serviceName: 'Customer Portal',
                url: 'https://example.com',
                method: 'GET',
                intervalSeconds: 60,
                timeoutSeconds: 30,
                expectedStatus: 200
            }
        });

        expect(res.statusCode).toBe(201);
        const data = JSON.parse(res.body);
        expect(data.name).toBe('Test Monitor');
        expect(data.serviceName).toBe('Customer Portal');
        expect(data.id).toBeDefined();
    });

    it('should allow ADMIN to create TCP and DNS monitors', async () => {
        const tcpRes = await app.inject({
            method: 'POST',
            url: '/api/monitors/',
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: {
                name: 'Redis TCP',
                type: 'TCP',
                url: 'tcp://redis.example.com:6379',
            },
        });

        expect(tcpRes.statusCode).toBe(201);
        expect(JSON.parse(tcpRes.body)).toMatchObject({
            type: 'TCP',
            url: 'tcp://redis.example.com:6379',
        });

        const dnsRes = await app.inject({
            method: 'POST',
            url: '/api/monitors/',
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: {
                name: 'DNS A',
                type: 'DNS',
                url: 'dns://example.com',
                dnsRecordType: 'A',
                expectedBody: '93.184',
            },
        });

        expect(dnsRes.statusCode).toBe(201);
        expect(JSON.parse(dnsRes.body)).toMatchObject({
            type: 'DNS',
            dnsRecordType: 'A',
            url: 'dns://example.com',
        });
    });

    it('should reject private monitor targets by default', async () => {
        const res = await app.inject({
            method: 'POST',
            url: '/api/monitors/',
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: {
                name: 'Internal Target',
                url: 'http://127.0.0.1:8080/health',
                method: 'GET',
            }
        });

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).errors).toContainEqual({
            field: 'url',
            message: 'Target URL is not allowed: loopback',
        });
    });

    it('should reject private auth URLs on monitor update', async () => {
        const monitor = await prisma.monitor.create({
            data: {
                name: 'Auth Target',
                url: 'https://example.com/health',
                method: 'GET',
                authMethod: 'NONE',
            }
        });

        const res = await app.inject({
            method: 'PUT',
            url: `/api/monitors/${monitor.id}`,
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: {
                authMethod: 'FORM_LOGIN',
                authUrl: 'http://192.168.1.15/login',
                authPayload: '{"username":"alice","password":"secret"}',
            }
        });

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).errors).toContainEqual({
            field: 'authUrl',
            message: 'Auth URL is not allowed: rfc1918-private',
        });
    });

    it('never returns the auth payload and masks headers for viewers', async () => {
        const created = await app.inject({
            method: 'POST',
            url: '/api/monitors/',
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: {
                name: 'Basic Auth Target',
                url: 'https://example.com/private',
                headers: '{"Authorization":"Bearer target-token","X-Trace":"1"}',
                authMethod: 'BASIC',
                authPayload: 'admin:s3cret',
            },
        });
        expect(created.statusCode).toBe(201);
        expect(created.json()).not.toHaveProperty('authPayload');
        expect(created.json().hasAuthPayload).toBe(true);
        const id = created.json().id;

        const asAdmin = await app.inject({ method: 'GET', url: `/api/monitors/${id}`, headers: { Authorization: `Bearer ${adminToken}` } });
        expect(asAdmin.json()).not.toHaveProperty('authPayload');
        expect(asAdmin.json().headers).toBe('{"Authorization":"Bearer target-token","X-Trace":"1"}');

        for (const url of [`/api/monitors/${id}`, '/api/monitors']) {
            const asViewer = await app.inject({ method: 'GET', url, headers: { Authorization: `Bearer ${viewerToken}` } });
            const body = Array.isArray(asViewer.json()) ? asViewer.json().find((m: { id: string }) => m.id === id) : asViewer.json();
            expect(body).not.toHaveProperty('authPayload');
            expect(body.hasAuthPayload).toBe(true);
            expect(body.headers).toBe('{"Authorization":"****","X-Trace":"****"}');
            expect(JSON.stringify(asViewer.json())).not.toContain('target-token');
        }
    });

    it('keeps saved credentials when an edit omits the auth payload or echoes a stored ciphertext', async () => {
        const previousKey = process.env.ENCRYPTION_KEY;
        process.env.ENCRYPTION_KEY = 'b'.repeat(64);
        try {
            const created = await app.inject({
                method: 'POST',
                url: '/api/monitors/',
                headers: { Authorization: `Bearer ${adminToken}` },
                payload: { name: 'Basic Auth Target', url: 'https://example.com/private', authMethod: 'BASIC', authPayload: 'admin:s3cret' },
            });
            const id = created.json().id;

            await app.inject({
                method: 'PUT',
                url: `/api/monitors/${id}`,
                headers: { Authorization: `Bearer ${adminToken}` },
                payload: { name: 'Renamed', authMethod: 'BASIC' },
            });
            let row = await prisma.monitor.findUniqueOrThrow({ where: { id } });
            expect(decrypt(row.authPayload!)).toBe('admin:s3cret');

            // An older client that echoes the ciphertext it once received.
            await app.inject({
                method: 'PUT',
                url: `/api/monitors/${id}`,
                headers: { Authorization: `Bearer ${adminToken}` },
                payload: { name: 'Renamed again', authMethod: 'BASIC', authPayload: row.authPayload },
            });
            row = await prisma.monitor.findUniqueOrThrow({ where: { id } });
            expect(decrypt(row.authPayload!)).toBe('admin:s3cret');
        } finally {
            if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
            else process.env.ENCRYPTION_KEY = previousKey;
        }
    });

    it('should FORBID VIEWER from creating monitors', async () => {
        const res = await app.inject({
            method: 'POST',
            url: '/api/monitors/',
            headers: { Authorization: `Bearer ${viewerToken}` },
            payload: {
                name: 'Hacker Monitor',
                url: 'https://hacker.com',
                method: 'GET'
            }
        });

        expect(res.statusCode).toBe(403);
    });

    it('should list monitors for any authenticated user', async () => {
        // Create one first
        await prisma.monitor.create({
            data: {
                name: 'Exist',
                url: 'http://test.com',
                method: 'GET'
            }
        });

        const res = await app.inject({
            method: 'GET',
            url: '/api/monitors/',
            headers: { Authorization: `Bearer ${viewerToken}` }
        });

        expect(res.statusCode).toBe(200);
        const data = JSON.parse(res.body);
        expect(Array.isArray(data)).toBe(true);
        expect(data.length).toBe(1);
        expect(data[0].name).toBe('Exist');
    });

    it('should return more than 1000 history rows for long monitor ranges', async () => {
        const monitor = await prisma.monitor.create({
            data: {
                name: 'Dense History',
                url: 'https://history.example.com',
                method: 'GET',
                intervalSeconds: 10,
            },
        });

        const baseTime = new Date('2026-04-02T00:00:00.000Z').getTime();
        await prisma.checkResult.createMany({
            data: Array.from({ length: 1205 }, (_, index) => ({
                monitorId: monitor.id,
                isUp: true,
                responseTimeMs: 200 + (index % 5),
                statusCode: 200,
                error: null,
                timestamp: new Date(baseTime + index * 10_000),
            })),
        });

        const res = await app.inject({
            method: 'GET',
            url: `/api/monitors/${monitor.id}/stats?limit=5000&offset=0`,
            headers: { Authorization: `Bearer ${adminToken}` },
        });

        expect(res.statusCode).toBe(200);
        const data = JSON.parse(res.body);
        expect(data.limit).toBe(5000);
        expect(data.results.length).toBe(1205);
        expect(data.total).toBe(1205);
    });

    it('should downsample chart history when sampleTo is provided', async () => {
        const monitor = await prisma.monitor.create({
            data: {
                name: 'Sampled History',
                url: 'https://sampled-history.example.com',
                method: 'GET',
                intervalSeconds: 10,
            },
        });

        const baseTime = new Date('2026-04-02T00:00:00.000Z').getTime();
        await prisma.checkResult.createMany({
            data: Array.from({ length: 2400 }, (_, index) => ({
                monitorId: monitor.id,
                isUp: index % 211 !== 0,
                responseTimeMs: 150 + (index % 90),
                statusCode: 200,
                error: index % 211 === 0 ? 'Timeout' : null,
                timestamp: new Date(baseTime + index * 10_000),
            })),
        });

        const res = await app.inject({
            method: 'GET',
            url: `/api/monitors/${monitor.id}/stats?limit=5000&offset=0&sampleTo=300`,
            headers: { Authorization: `Bearer ${adminToken}` },
        });

        expect(res.statusCode).toBe(200);
        const data = JSON.parse(res.body);
        expect(data.total).toBe(2400);
        expect(data.results.length).toBeLessThanOrEqual(300);
        expect(data.results.length).toBeGreaterThan(50);
    });

    it('should reject unauthenticated access', async () => {
        const res = await app.inject({
            method: 'GET',
            url: '/api/monitors/'
        });

        expect(res.statusCode).toBe(401);
    });

    it('should reject JWT query token on regular REST endpoints', async () => {
        await prisma.monitor.create({
            data: { name: 'Query Token Monitor', url: 'http://query-token.test', method: 'GET' }
        });

        const res = await app.inject({
            method: 'GET',
            url: `/api/monitors/?token=${adminToken}`,
        });

        expect(res.statusCode).toBe(401);
        expect(JSON.parse(res.body).error).toBe('Authentication required');
    });

    it('should reject invalid JWT query token', async () => {
        const res = await app.inject({
            method: 'GET',
            url: '/api/monitors/?token=this-is-not-a-valid-jwt',
        });

        expect(res.statusCode).toBe(401);
        expect(JSON.parse(res.body).error).toBe('Authentication required');
    });

    it('should allow API key read access but block write operations', async () => {
        const generateKeyRes = await app.inject({
            method: 'POST',
            url: '/api/apikeys/generate',
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        expect(generateKeyRes.statusCode).toBe(200);
        const apiKey = JSON.parse(generateKeyRes.body).key as string;
        expect(apiKey.startsWith('um_')).toBe(true);

        const readRes = await app.inject({
            method: 'GET',
            url: '/api/monitors/',
            headers: { 'x-api-key': apiKey },
        });
        expect(readRes.statusCode).toBe(200);

        const writeRes = await app.inject({
            method: 'POST',
            url: '/api/monitors/',
            headers: { 'x-api-key': apiKey },
            payload: {
                name: 'Blocked By API Key',
                url: 'https://example.com',
                method: 'GET',
            },
        });

        expect(writeRes.statusCode).toBe(403);
        expect(JSON.parse(writeRes.body).error).toBe('API keys are read-only');
    });

    it('should allow ADMIN to delete a monitor', async () => {
        const monitor = await prisma.monitor.create({
            data: { name: 'To Delete', url: 'http://test.com', method: 'GET' }
        });

        const res = await app.inject({
            method: 'DELETE',
            url: `/api/monitors/${monitor.id}`,
            headers: { Authorization: `Bearer ${adminToken}` }
        });

        expect(res.statusCode).toBe(200);

        const check = await prisma.monitor.findUnique({ where: { id: monitor.id } });
        expect(check).toBeNull();
    });

    it('should allow ADMIN to publish and unpublish monitor on public status page', async () => {
        const monitor = await prisma.monitor.create({
            data: { name: 'Public Toggle', url: 'https://example.com/status', method: 'GET' }
        });

        const publishRes = await app.inject({
            method: 'PATCH',
            url: `/api/monitors/${monitor.id}/public`,
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: { isPublic: true },
        });

        expect(publishRes.statusCode).toBe(200);
        expect(JSON.parse(publishRes.body).isPublic).toBe(true);

        const unpublishRes = await app.inject({
            method: 'PATCH',
            url: `/api/monitors/${monitor.id}/public`,
            headers: { Authorization: `Bearer ${adminToken}` },
            payload: { isPublic: false },
        });

        expect(unpublishRes.statusCode).toBe(200);
        expect(JSON.parse(unpublishRes.body).isPublic).toBe(false);
    });

    it('should forbid VIEWER from changing public visibility', async () => {
        const monitor = await prisma.monitor.create({
            data: { name: 'Viewer Public Toggle', url: 'https://example.com/viewer-status', method: 'GET' }
        });

        const res = await app.inject({
            method: 'PATCH',
            url: `/api/monitors/${monitor.id}/public`,
            headers: { Authorization: `Bearer ${viewerToken}` },
            payload: { isPublic: true },
        });

        expect(res.statusCode).toBe(403);
    });
});
