import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { CheckWorker, nextSlot, timerDelayMs } from '../worker';
import prisma from '../lib/prisma';
import { performCheck } from '@uptime-monitor/checker';
import { decrypt, encrypt } from '../lib/crypto';

vi.mock('@uptime-monitor/checker', () => ({
    performCheck: vi.fn(),
}));

describe('CheckWorker', () => {
    let worker: CheckWorker;

    beforeEach(async () => {
        worker = new CheckWorker(prisma);

        await prisma.checkResult.deleteMany();
        await prisma.monitorAlertState.deleteMany();
        await prisma.monitor.deleteMany();
        vi.clearAllMocks();
    });

    afterEach(() => {
        worker.stop();
        vi.restoreAllMocks();
    });

    it('should record a successful check on 200 OK', async () => {
        const monitor = await prisma.monitor.create({
            data: {
                name: 'Worker Test',
                url: 'https://example.com/api',
                method: 'GET',
                expectedStatus: 200,
            }
        });

        vi.mocked(performCheck).mockResolvedValue({
            isUp: true,
            responseTimeMs: 42,
            statusCode: 200,
            error: null,
            ssl: null,
        });

        await worker.runMonitorCheck(monitor);

        const results = await prisma.checkResult.findMany({ where: { monitorId: monitor.id } });
        expect(results).toHaveLength(1);
        expect(results[0].isUp).toBe(true);
        expect(results[0].statusCode).toBe(200);
        expect(results[0].error).toBeNull();
    });

    it('should record a failed check', async () => {
        const monitor = await prisma.monitor.create({
            data: {
                name: 'Bad Status Test',
                url: 'https://example.com/api',
                method: 'GET',
                expectedStatus: 200,
            }
        });

        vi.mocked(performCheck).mockResolvedValue({
            isUp: false,
            responseTimeMs: 100,
            statusCode: 500,
            error: 'Expected status 200, got 500',
            ssl: null,
        });

        await worker.runMonitorCheck(monitor);

        const results = await prisma.checkResult.findMany({ where: { monitorId: monitor.id } });
        expect(results).toHaveLength(1);
        expect(results[0].isUp).toBe(false);
        expect(results[0].statusCode).toBe(500);
        expect(results[0].error).toBe('Expected status 200, got 500');
    });

    it('should decrypt auth payload before delegating to checker', async () => {
        const encryptionEnv = { ENCRYPTION_KEY: 'b'.repeat(64) };
        worker = new CheckWorker(prisma, {
            decryptAuthPayload: (payload) => decrypt(payload, encryptionEnv),
        });
        const encryptedPayload = encrypt(JSON.stringify({
            username: 'worker_user',
            password: 'worker_pass',
        }), encryptionEnv);

        const monitor = await prisma.monitor.create({
            data: {
                name: 'Encrypted Basic Auth',
                url: 'https://example.com/protected',
                method: 'GET',
                expectedStatus: 200,
                authMethod: 'BASIC',
                authPayload: encryptedPayload,
            },
        });

        vi.mocked(performCheck).mockResolvedValue({
            isUp: true,
            responseTimeMs: 33,
            statusCode: 200,
            error: null,
            ssl: null,
        });

        await worker.runMonitorCheck(monitor);

        expect(performCheck).toHaveBeenCalledTimes(1);
        expect(vi.mocked(performCheck).mock.calls[0][0]).toMatchObject({
            authMethod: 'BASIC',
            authPayload: JSON.stringify({
                username: 'worker_user',
                password: 'worker_pass',
            }),
        });
    });

    it('should persist SSL snapshot data from successful checks', async () => {
        const monitor = await prisma.monitor.create({
            data: {
                name: 'Worker SSL Test',
                url: 'https://example.com/ssl',
                method: 'GET',
                expectedStatus: 200,
                sslExpiryEnabled: true,
                sslExpiryThresholdDays: 14,
            }
        });

        vi.mocked(performCheck).mockResolvedValue({
            isUp: true,
            responseTimeMs: 55,
            statusCode: 200,
            error: null,
            ssl: {
                expiresAt: '2026-06-10T12:00:00.000Z',
                daysRemaining: 89,
                issuer: 'Let\'s Encrypt E7',
                subject: 'example.com',
            },
        });

        await worker.runMonitorCheck(monitor);

        const result = await prisma.checkResult.findFirstOrThrow({ where: { monitorId: monitor.id } });
        expect(result.sslExpiresAt?.toISOString()).toBe('2026-06-10T12:00:00.000Z');
        expect(result.sslDaysRemaining).toBe(89);
        expect(result.sslIssuer).toBe('Let\'s Encrypt E7');
        expect(result.sslSubject).toBe('example.com');
    });

    it('should pass TCP monitor configuration to the checker', async () => {
        const monitor = await prisma.monitor.create({
            data: {
                name: 'TCP Worker Test',
                type: 'TCP',
                url: 'tcp://redis.example.com:6379',
            },
        });

        vi.mocked(performCheck).mockResolvedValue({
            isUp: true,
            responseTimeMs: 12,
            statusCode: null,
            error: null,
            ssl: null,
        });

        await worker.runMonitorCheck(monitor);

        expect(performCheck).toHaveBeenCalledWith(expect.objectContaining({
            type: 'TCP',
            url: 'tcp://redis.example.com:6379',
        }));
    });

    it('starts checks at a fixed rate: the period does not include the check duration', async () => {
        await prisma.monitor.create({
            data: { name: 'Fixed rate', url: 'https://example.com/fixed', intervalSeconds: 0.3 },
        });
        const starts: number[] = [];
        vi.mocked(performCheck).mockImplementation(async () => {
            starts.push(Date.now());
            await new Promise((resolve) => setTimeout(resolve, 150));
            return { isUp: true, responseTimeMs: 150, statusCode: 200, error: null, ssl: null };
        });

        await worker.start();
        await new Promise((resolve) => setTimeout(resolve, 1_450));
        worker.stop();

        const gaps = starts.slice(1).map((start, index) => start - starts[index]);
        expect(gaps.length).toBeGreaterThanOrEqual(3);
        // Old behaviour: interval + check (150 ms) + DB writes, i.e. >= 450 ms.
        for (const gap of gaps) {
            expect(gap).toBeGreaterThanOrEqual(250);
            expect(gap).toBeLessThan(400);
        }
    }, 10_000);
});

describe('worker schedule helpers', () => {
    it('nextSlot returns the next planned slot when the check finished in time', () => {
        expect(nextSlot(10_000, 60_000, 12_000)).toBe(70_000);
    });

    it('nextSlot skips slots missed by an overrunning check', () => {
        // Planned at 0, interval 10 s, check ended at 25 s: slots 10 s and 20 s are gone.
        expect(nextSlot(0, 10_000, 25_000)).toBe(30_000);
        // Ended exactly on a slot: that slot is not in the future, take the next one.
        expect(nextSlot(0, 10_000, 20_000)).toBe(30_000);
    });

    it('timerDelayMs floors to whole milliseconds with a 1 ms minimum', () => {
        expect(timerDelayMs(60)).toBe(60_000);
        expect(timerDelayMs(0.0004)).toBe(1);
        expect(timerDelayMs(Number.NaN)).toBe(1);
    });
});
