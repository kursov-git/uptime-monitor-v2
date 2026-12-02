import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { FlappingService } from '../services/flapping';
import { NotificationDeliveryService } from '../services/notifications';
import prisma from '../lib/prisma';
import { Monitor } from '@prisma/client';
import axios from 'axios';

vi.mock('axios');
const mockedAxios = vi.mocked(axios, true);

const alertState = (monitorId: string) => prisma.monitorAlertState.findUnique({ where: { monitorId } });

describe('FlappingService', () => {
    let service: FlappingService;
    let dummyMonitor: Monitor;
    // Delivery runs in the notifier role; tests drive it explicitly.
    const deliver = () => new NotificationDeliveryService(prisma).tick();

    beforeEach(async () => {
        service = new FlappingService(prisma);

        // Clean up DB
        await prisma.notificationHistory.deleteMany();
        await prisma.notificationOutbox.deleteMany();
        await prisma.monitorNotificationOverride.deleteMany();
        await prisma.monitor.deleteMany();
        await prisma.notificationSettings.deleteMany();

        // Create a basic notification setting
        await prisma.notificationSettings.create({
            data: {
                appBaseUrl: 'https://uptime.example.com',
                flappingFailCount: 3,
                flappingIntervalSec: 300,
                telegramEnabled: true,
                telegramBotToken: 'secret_fake_token',
                telegramChatId: '12345',
            }
        });

        // Create a dummy monitor
        dummyMonitor = await prisma.monitor.create({
            data: {
                name: 'Flapping Test Monitor',
                url: 'https://flap.com',
                method: 'GET',
            }
        });

        vi.clearAllMocks();

        // Mock successful axios requests
        mockedAxios.post.mockResolvedValue({ data: { ok: true, result: 'success' } });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('should NOT notify on the first or second failure (requires 3)', async () => {
        await service.handleCheckResult(dummyMonitor, false, 'Connection Timeout');
        await service.handleCheckResult(dummyMonitor, false, 'Connection Timeout 2');

        const state = await alertState(dummyMonitor.id);
        expect(state?.consecutiveFailures).toBe(2);
        expect(state?.notified).toBe(false);

        // Verify that notification wasn't sent
        await deliver();
        expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('should notify on the third consecutive failure', async () => {
        await service.handleCheckResult(dummyMonitor, false, 'Err 1');
        await service.handleCheckResult(dummyMonitor, false, 'Err 2');
        await service.handleCheckResult(dummyMonitor, false, 'Err 3', {
            executorLabel: 'cloudruvm1',
            statusCode: 502,
            responseTimeMs: 187,
        });

        const state = await alertState(dummyMonitor.id);
        expect(state?.consecutiveFailures).toBe(3);
        expect(state?.notified).toBe(true);
        expect(state?.lastError).toBe('Err 3');

        expect(mockedAxios.post).not.toHaveBeenCalled(); // queued, not sent inline
        await deliver();
        const history = await prisma.notificationHistory.findMany({ where: { monitorId: dummyMonitor.id } });
        expect(history.length).toBe(1);
        expect(history[0].channel).toBe('TELEGRAM');
        expect(history[0].status).toBe('SUCCESS');
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('Check source: cloudruvm1');
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('HTTP status: 502');
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('Open monitor history');
    });

    it('should send a recovery notification when it comes back UP', async () => {
        // Trigger failures until notified
        await service.handleCheckResult(dummyMonitor, false, 'Down');
        await service.handleCheckResult(dummyMonitor, false, 'Down');
        await service.handleCheckResult(dummyMonitor, false, 'Down');

        let state = await alertState(dummyMonitor.id);
        expect(state?.notified).toBe(true);

        // Now recover
        await service.handleCheckResult(dummyMonitor, true, null);
        await deliver();

        state = await alertState(dummyMonitor.id);
        expect(state?.notified).toBe(false);
        expect(state?.consecutiveFailures).toBe(0);

        const history = await prisma.notificationHistory.findMany({ where: { monitorId: dummyMonitor.id } });
        // 1 for DOWN, 1 for UP
        expect(history.length).toBe(2);
    });

    it('should not send recovery if it was never notified as DOWN', async () => {
        await service.handleCheckResult(dummyMonitor, false, 'Down once');
        await service.handleCheckResult(dummyMonitor, true, null);
        await deliver();

        const history = await prisma.notificationHistory.findMany({ where: { monitorId: dummyMonitor.id } });
        expect(history.length).toBe(0); // 0 because it never reached fail Count of 3
    });

    it('should send SSL expiry warning and recovery notifications without marking the monitor down', async () => {
        await prisma.monitor.update({
            where: { id: dummyMonitor.id },
            data: {
                sslExpiryEnabled: true,
                sslExpiryThresholdDays: 14,
            },
        });
        dummyMonitor = await prisma.monitor.findUniqueOrThrow({ where: { id: dummyMonitor.id } });

        await service.handleCheckResult(dummyMonitor, true, null, {
            ssl: {
                expiresAt: '2026-03-20T00:00:00.000Z',
                daysRemaining: 7,
                issuer: 'Let\'s Encrypt E7',
                subject: 'flap.com',
            },
        });

        await service.handleCheckResult(dummyMonitor, true, null, {
            ssl: {
                expiresAt: '2026-03-20T00:00:00.000Z',
                daysRemaining: 6,
                issuer: 'Let\'s Encrypt E7',
                subject: 'flap.com',
            },
        });

        await deliver();
        let history = await prisma.notificationHistory.findMany({ where: { monitorId: dummyMonitor.id } });
        expect(history).toHaveLength(1);
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('SSL certificate is expiring soon');

        await service.handleCheckResult(dummyMonitor, true, null, {
            ssl: {
                expiresAt: '2026-06-20T00:00:00.000Z',
                daysRemaining: 90,
                issuer: 'Let\'s Encrypt E7',
                subject: 'flap.com',
            },
        });

        await deliver();
        history = await prisma.notificationHistory.findMany({ where: { monitorId: dummyMonitor.id } });
        expect(history).toHaveLength(2);
        expect(mockedAxios.post.mock.calls[1]?.[1]?.text).toContain('SSL certificate warning cleared');
    });

    it('keeps alert state across a restart mid-outage: no second DOWN, recovery still sent', async () => {
        await service.handleCheckResult(dummyMonitor, false, 'Down 1');
        await service.handleCheckResult(dummyMonitor, false, 'Down 2');
        await service.handleCheckResult(dummyMonitor, false, 'Down 3');
        await deliver();
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(mockedAxios.post.mock.calls[0]?.[1]?.text).toContain('is DOWN');

        // A process restart: a fresh module graph, so no module-level or static
        // memory survives; only the database does.
        vi.resetModules();
        const { FlappingService: RestartedFlappingService } = await import('../services/flapping');
        const { default: restartedPrisma } = await import('../lib/prisma');
        const restarted = new RestartedFlappingService(restartedPrisma);
        await restarted.handleCheckResult(dummyMonitor, false, 'Down 4');
        await restarted.handleCheckResult(dummyMonitor, false, 'Down 5');
        await restarted.handleCheckResult(dummyMonitor, false, 'Down 6');
        await deliver();
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect((await alertState(dummyMonitor.id))?.consecutiveFailures).toBe(6);

        await restarted.handleCheckResult(dummyMonitor, true, null);
        await restartedPrisma.$disconnect();
        await deliver();
        expect(mockedAxios.post).toHaveBeenCalledTimes(2);
        expect(mockedAxios.post.mock.calls[1]?.[1]?.text).toContain('recovered');

        const history = await prisma.notificationHistory.findMany({ where: { monitorId: dummyMonitor.id } });
        expect(history).toHaveLength(2);
    });

    it('does not write alert state for a monitor that stays up', async () => {
        await service.handleCheckResult(dummyMonitor, true, null);
        expect(await alertState(dummyMonitor.id)).toBeNull();
    });
});
