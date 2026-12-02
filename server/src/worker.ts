import { PrismaClient, Monitor } from '@prisma/client';
import { performCheck } from '@uptime-monitor/checker';
import { FlappingService } from './services/flapping';
import { sseService } from './services/sse';
import { decrypt } from './lib/crypto';
import { logger } from './lib/logger';
import { serverEnv } from './lib/env';

const workerLogger = logger.child({ component: 'check-worker' });

/** Timer delay for an interval in seconds; same floor/minimum as `timer_delay_ms` in apps/agent-rs/src/runtime.rs. */
export function timerDelayMs(intervalSeconds: number): number {
    const ms = Math.floor(intervalSeconds * 1000);
    return Number.isFinite(ms) && ms >= 1 ? ms : 1;
}

/**
 * Fixed-rate schedule, same as `next_slot` in apps/agent-rs/src/runtime.rs:
 * the first slot after `previousDue` (a planned start) that is still later
 * than `now`. Slots missed by a long check are skipped, not run in a burst.
 */
export function nextSlot(previousDue: number, intervalMs: number, now: number): number {
    const next = previousDue + intervalMs;
    if (next > now) {
        return next;
    }
    const skipped = Math.floor((now - next) / Math.max(intervalMs, 1)) + 1;
    return next + intervalMs * skipped;
}

interface CheckWorkerOptions {
    decryptAuthPayload?: (ciphertext: string) => string;
}

export class CheckWorker {
    private prisma: PrismaClient;
    private timers: Map<string, NodeJS.Timeout> = new Map();
    private syncInterval: NodeJS.Timeout | null = null;
    private flappingService: FlappingService;
    private decryptAuthPayload: (ciphertext: string) => string;
    private running = false;
    private lastRefreshAt: string | null = null;
    private lastRefreshDurationMs: number | null = null;
    private lastRefreshError: string | null = null;
    private lastCheckCompletedAt: string | null = null;
    private lastCheckMonitorId: string | null = null;
    private lastCheckMonitorName: string | null = null;
    private lastCheckError: string | null = null;

    constructor(prisma: PrismaClient, options: CheckWorkerOptions = {}) {
        this.prisma = prisma;
        this.flappingService = new FlappingService(prisma);
        this.decryptAuthPayload = options.decryptAuthPayload ?? decrypt;
    }

    async start() {
        this.running = true;
        workerLogger.info('CheckWorker starting');

        // Load all active monitors and schedule them
        const monitors = await this.prisma.monitor.findMany({
            where: { isActive: true, agentId: null },
        });

        for (const monitor of monitors) {
            this.scheduleMonitor(monitor);
        }

        workerLogger.info({ scheduledMonitors: monitors.length }, 'CheckWorker scheduled monitors');

        // Sync with DB every 30s for new/removed monitors
        this.syncInterval = setInterval(() => this.refreshSchedule(), 30000);
    }

    stop() {
        this.running = false;
        workerLogger.info('CheckWorker stopping');

        // Clear all timers
        for (const [id, timer] of this.timers) {
            clearTimeout(timer);
        }
        this.timers.clear();

        if (this.syncInterval) {
            clearInterval(this.syncInterval);
            this.syncInterval = null;
        }
    }

    getStatus() {
        return {
            running: this.running,
            scheduledMonitors: this.timers.size,
            syncLoopActive: this.syncInterval !== null,
            lastRefreshAt: this.lastRefreshAt,
            lastRefreshDurationMs: this.lastRefreshDurationMs,
            lastRefreshError: this.lastRefreshError,
            lastCheckCompletedAt: this.lastCheckCompletedAt,
            lastCheckMonitorId: this.lastCheckMonitorId,
            lastCheckMonitorName: this.lastCheckMonitorName,
            lastCheckError: this.lastCheckError,
        };
    }

    /**
     * Checks start every `intervalSeconds` from the planned start, not from the
     * end of the previous check, so the period does not stretch by the check
     * duration. `previousDue` is the planned start of the run that just ended.
     */
    private scheduleMonitor(monitor: Monitor, previousDue?: number) {
        if (!this.running) return;

        const intervalMs = timerDelayMs(monitor.intervalSeconds);
        const now = Date.now();
        const due = previousDue === undefined ? now + intervalMs : nextSlot(previousDue, intervalMs, now);

        const timer = setTimeout(async () => {
            if (!this.running) return;
            await this.runMonitorCheck(monitor);
            // Re-fetch monitor to get latest settings, then take the next slot.
            try {
                const updated = await this.prisma.monitor.findUnique({
                    where: { id: monitor.id },
                });
                if (updated && updated.isActive && updated.agentId === null && this.running) {
                    this.scheduleMonitor(updated, due);
                } else {
                    this.timers.delete(monitor.id);
                }
            } catch (err) {

                workerLogger.error({ err, monitorId: monitor.id }, 'Failed to fetch monitor for rescheduling');
                this.timers.delete(monitor.id);
            }
        }, due - now);

        this.timers.set(monitor.id, timer);
    }

    private async refreshSchedule() {
        if (!this.running) return;

        const startedAt = Date.now();
        try {
            const activeMonitors = await this.prisma.monitor.findMany({
                where: { isActive: true, agentId: null },
            });

            const activeIds = new Set(activeMonitors.map(m => m.id));

            // Remove timers for monitors that are no longer active
            for (const [id, timer] of this.timers) {
                if (!activeIds.has(id)) {
                    clearTimeout(timer);
                    this.timers.delete(id);
                }
            }

            // Add timers for new monitors
            for (const monitor of activeMonitors) {
                if (!this.timers.has(monitor.id)) {
                    this.scheduleMonitor(monitor);
                }
            }
            this.lastRefreshAt = new Date().toISOString();
            this.lastRefreshDurationMs = Date.now() - startedAt;
            this.lastRefreshError = null;
        } catch (err) {
            this.lastRefreshAt = new Date().toISOString();
            this.lastRefreshDurationMs = Date.now() - startedAt;
            this.lastRefreshError = err instanceof Error ? err.message : String(err);
            workerLogger.error({ err }, 'Error refreshing worker schedule');
        }
    }

    async runMonitorCheck(monitor: Monitor) {
        const authPayload = monitor.authPayload ? this.decryptAuthPayload(monitor.authPayload) : null;
        const result = await performCheck({
            type: monitor.type as 'HTTP' | 'TCP' | 'DNS',
            url: monitor.url,
            dnsRecordType: monitor.dnsRecordType as 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS',
            method: monitor.method,
            timeoutSeconds: monitor.timeoutSeconds,
            expectedStatus: monitor.expectedStatus,
            expectedBody: monitor.expectedBody,
            requestBody: monitor.requestBody,
            bodyAssertionType: monitor.bodyAssertionType || 'AUTO',
            bodyAssertionPath: monitor.bodyAssertionPath || null,
            headers: monitor.headers,
            authMethod: monitor.authMethod,
            authUrl: monitor.authUrl,
            authPayload,
            authTokenRegex: monitor.authTokenRegex,
            sslExpiryEnabled: monitor.sslExpiryEnabled,
            sslExpiryThresholdDays: monitor.sslExpiryThresholdDays,
            allowPrivateTargets: serverEnv.allowPrivateMonitorTargets,
        });

        // Store result
        try {
            await this.prisma.checkResult.create({
                data: {
                    monitorId: monitor.id,
                    isUp: result.isUp,
                    responseTimeMs: result.responseTimeMs,
                    statusCode: result.statusCode,
                    error: result.error,
                    sslExpiresAt: result.ssl?.expiresAt ? new Date(result.ssl.expiresAt) : null,
                    sslDaysRemaining: result.ssl?.daysRemaining ?? null,
                    sslIssuer: result.ssl?.issuer ?? null,
                    sslSubject: result.ssl?.subject ?? null,
                },
            });

            workerLogger.info({
                monitorId: monitor.id,
                monitorName: monitor.name,
                url: monitor.url,
                isUp: result.isUp,
                responseTimeMs: result.responseTimeMs,
                error: result.error ?? null,
            }, 'Monitor check completed');

            // Handle flapping/notifications
            await this.flappingService.handleCheckResult(monitor, result.isUp, result.error, {
                executorLabel: 'builtin worker',
                statusCode: result.statusCode,
                responseTimeMs: result.responseTimeMs,
                ssl: result.ssl,
            });

            // Broadcast the latest state to any connected clients
            // To ensure the UI accurately reflects any potential state changes (like DOWN)
            const updatedMonitor = await this.prisma.monitor.findUnique({
                where: { id: monitor.id }
            });
            if (updatedMonitor) {
                sseService.broadcast('monitor_update', updatedMonitor);
            }

            this.lastCheckCompletedAt = new Date().toISOString();
            this.lastCheckMonitorId = monitor.id;
            this.lastCheckMonitorName = monitor.name;
            this.lastCheckError = result.error ?? null;

        } catch (err) {
            this.lastCheckCompletedAt = new Date().toISOString();
            this.lastCheckMonitorId = monitor.id;
            this.lastCheckMonitorName = monitor.name;
            this.lastCheckError = err instanceof Error ? err.message : String(err);
            workerLogger.error({ err, monitorId: monitor.id, monitorName: monitor.name }, 'Error saving check result');
        }
    }
}
