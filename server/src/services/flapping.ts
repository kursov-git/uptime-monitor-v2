// Alert state machine for monitors: flapping protection (DOWN after N failures
// or T seconds), recovery, SSL expiry warning. State lives in
// MonitorAlertState, so every runtime role and every restart sees the same
// state; notifications are queued in the same transaction
// (services/notifications.ts).
import { PrismaClient, Monitor, MonitorAlertState, MonitorAgentState } from '@prisma/client';
import {
    buildMonitorDownMessage,
    buildMonitorRecoveryMessage,
    buildMonitorSslExpiringMessage,
    buildMonitorSslRecoveryMessage,
} from './notificationMessages';
import { enqueueNotification, NotificationEventType } from './notifications';
import { ExecutorStreak, ExecutorView, nextExecutorStreak, nextMultiExecutorState } from './multiExecutor';

export type AlertState = Omit<MonitorAlertState, 'monitorId' | 'updatedAt'>;

export interface AlertSettings {
    appBaseUrl: string | null;
    flappingFailCount: number;
    flappingIntervalSec: number;
}

export interface CheckContext {
    executorLabel?: string;
    statusCode?: number | null;
    responseTimeMs?: number | null;
    ssl?: {
        expiresAt: string | null;
        daysRemaining: number | null;
        issuer: string | null;
        subject: string | null;
    } | null;
}

export interface AlertEvent {
    eventType: NotificationEventType;
    message: string;
}

/** Shape returned to the UI as `flappingState` (packages/shared Monitor). */
export interface FlappingStateView {
    isFlapping: boolean;
    consecutiveFailures: number;
    firstFailureTime: string | null;
    lastError: string | null;
}

export type AlertMonitor = Pick<Monitor, 'id' | 'name' | 'url' | 'sslExpiryEnabled' | 'sslExpiryThresholdDays'>;

const SETTINGS_CACHE_TTL_MS = 60_000;
const SSL_RENOTIFY_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function emptyAlertState(): AlertState {
    return {
        consecutiveFailures: 0,
        firstFailureAt: null,
        notified: false,
        lastNotifiedAt: null,
        lastError: null,
        sslWarningActive: false,
        sslLastNotifiedAt: null,
    };
}

export function sameState(a: AlertState, b: AlertState): boolean {
    const time = (value: Date | null) => value?.getTime() ?? null;
    return a.consecutiveFailures === b.consecutiveFailures
        && time(a.firstFailureAt) === time(b.firstFailureAt)
        && a.notified === b.notified
        && time(a.lastNotifiedAt) === time(b.lastNotifiedAt)
        && a.lastError === b.lastError
        && a.sslWarningActive === b.sslWarningActive
        && time(a.sslLastNotifiedAt) === time(b.sslLastNotifiedAt);
}

/**
 * Pure transition: previous state + one check result -> next state and the
 * notifications it produces. No I/O, so the rules are testable on their own.
 */
export function nextAlertState(
    monitor: AlertMonitor,
    previous: AlertState,
    input: { isUp: boolean; error: string | null; context: CheckContext },
    settings: AlertSettings,
    now: Date,
): { state: AlertState; events: AlertEvent[] } {
    const state: AlertState = { ...previous };
    const events: AlertEvent[] = [];
    const { context } = input;

    if (input.isUp) {
        applySslState(monitor, state, events, context.ssl, settings, now);

        if (state.notified) {
            events.push({
                eventType: 'MONITOR_RECOVERED',
                message: buildMonitorRecoveryMessage(monitor, state.consecutiveFailures, {
                    ...context,
                    appBaseUrl: settings.appBaseUrl,
                }),
            });
        }

        state.consecutiveFailures = 0;
        state.firstFailureAt = null;
        state.notified = false;
        state.lastError = null;
        return { state, events };
    }

    state.lastError = input.error;
    state.consecutiveFailures += 1;
    if (state.firstFailureAt === null) {
        state.firstFailureAt = now;
    }

    if (!state.notified) {
        const downTimeSec = (now.getTime() - state.firstFailureAt.getTime()) / 1000;
        if (state.consecutiveFailures >= settings.flappingFailCount || downTimeSec >= settings.flappingIntervalSec) {
            state.notified = true;
            state.lastNotifiedAt = now;
            events.push({
                eventType: 'MONITOR_DOWN',
                message: buildMonitorDownMessage(monitor, input.error, state.consecutiveFailures, downTimeSec, {
                    ...context,
                    appBaseUrl: settings.appBaseUrl,
                }),
            });
        }
    }

    return { state, events };
}

export function applySslState(
    monitor: AlertMonitor,
    state: AlertState,
    events: AlertEvent[],
    ssl: CheckContext['ssl'],
    settings: AlertSettings,
    now: Date,
) {
    if (!monitor.sslExpiryEnabled) {
        state.sslWarningActive = false;
        state.sslLastNotifiedAt = null;
        return;
    }

    if (!ssl || ssl.daysRemaining === null || ssl.daysRemaining === undefined) {
        return;
    }

    const sslMessageContext = {
        appBaseUrl: settings.appBaseUrl,
        thresholdDays: monitor.sslExpiryThresholdDays,
        expiresAt: ssl.expiresAt,
        daysRemaining: ssl.daysRemaining,
        issuer: ssl.issuer,
        subject: ssl.subject,
    };

    if (ssl.daysRemaining <= monitor.sslExpiryThresholdDays) {
        const shouldNotify = !state.sslWarningActive
            || !state.sslLastNotifiedAt
            || (now.getTime() - state.sslLastNotifiedAt.getTime()) >= SSL_RENOTIFY_INTERVAL_MS;

        state.sslWarningActive = true;
        if (shouldNotify) {
            state.sslLastNotifiedAt = now;
            events.push({
                eventType: 'SSL_EXPIRING',
                message: buildMonitorSslExpiringMessage(monitor, sslMessageContext),
            });
        }
        return;
    }

    if (state.sslWarningActive) {
        events.push({
            eventType: 'SSL_RECOVERED',
            message: buildMonitorSslRecoveryMessage(monitor, sslMessageContext),
        });
    }

    state.sslWarningActive = false;
    state.sslLastNotifiedAt = null;
}

export function toFlappingStateView(row: MonitorAlertState | null | undefined): FlappingStateView | null {
    if (!row) return null;
    return {
        isFlapping: row.consecutiveFailures > 0 && !row.notified,
        consecutiveFailures: row.consecutiveFailures,
        firstFailureTime: row.firstFailureAt ? row.firstFailureAt.toISOString() : null,
        lastError: row.lastError,
    };
}

export class FlappingService {
    private settingsCache: Map<string, { data: AlertSettings; cachedAt: number }> = new Map();
    // Results of one monitor from different executors may arrive in parallel
    // requests; the monitor-level state is read and written per monitor in order.
    private monitorQueues: Map<string, Promise<unknown>> = new Map();

    constructor(private readonly prisma: PrismaClient) {}

    async handleCheckResult(
        monitor: AlertMonitor,
        isUp: boolean,
        error: string | null,
        context: CheckContext = {},
        now = new Date(),
    ): Promise<AlertEvent[]> {
        const settings = await this.getSettings(monitor.id);
        const row = await this.prisma.monitorAlertState.findUnique({ where: { monitorId: monitor.id } });
        const previous = row ? stripRow(row) : emptyAlertState();
        const { state, events } = nextAlertState(monitor, previous, { isUp, error, context }, settings, now);

        // No row means the empty state, so a monitor that stays up writes nothing.
        if (events.length === 0 && sameState(previous, state)) {
            return events;
        }

        // The read above is outside the transaction on purpose: a SQLite
        // transaction that reads first and writes later fails with SQLITE_BUSY
        // when another process (API vs worker) committed in between. Starting
        // with the write takes the lock up front. One process handles a given
        // monitor's results, so the state read cannot go stale here.
        await this.prisma.$transaction(async (tx) => {
            await tx.monitorAlertState.upsert({
                where: { monitorId: monitor.id },
                create: { monitorId: monitor.id, ...state },
                update: state,
            });

            for (const event of events) {
                await enqueueNotification(tx, {
                    scope: 'MONITOR',
                    monitorId: monitor.id,
                    eventType: event.eventType,
                    message: event.message,
                });
            }
        });

        return events;
    }

    /**
     * Result of a monitor with several executors (services/multiExecutor.ts):
     * updates the reporter's streak, derives the monitor-level alert state,
     * queues notifications and records `isUpOverall` on the stored result, all
     * in one transaction that starts with a write (see handleCheckResult).
     */
    async handleMultiExecutorResult(
        monitor: AlertMonitor & { intervalSeconds: number },
        executorIds: string[],
        reporter: { agentId: string; resultIdempotencyKey: string },
        isUp: boolean,
        error: string | null,
        context: CheckContext = {},
        now = new Date(),
    ): Promise<AlertEvent[]> {
        const run = async () => {
            const settings = await this.getSettings(monitor.id);
            // Only this executor writes its own row, so reading it before the
            // transaction cannot go stale.
            const previousRow = await this.prisma.monitorAgentState.findUnique({
                where: { monitorId_agentId: { monitorId: monitor.id, agentId: reporter.agentId } },
            });
            const streak = nextExecutorStreak(previousRow ? toStreak(previousRow) : null, { isUp, error }, now);

            return this.prisma.$transaction(async (tx) => {
                await tx.monitorAgentState.upsert({
                    where: { monitorId_agentId: { monitorId: monitor.id, agentId: reporter.agentId } },
                    create: { monitorId: monitor.id, agentId: reporter.agentId, ...streak },
                    update: streak,
                });

                const [agents, rows, aggregateRow] = await Promise.all([
                    tx.agent.findMany({
                        where: { id: { in: executorIds } },
                        select: { id: true, name: true, status: true, revokedAt: true },
                    }),
                    tx.monitorAgentState.findMany({ where: { monitorId: monitor.id, agentId: { in: executorIds } } }),
                    tx.monitorAlertState.findUnique({ where: { monitorId: monitor.id } }),
                ]);
                const rowByAgent = new Map(rows.map((row) => [row.agentId, row]));
                const executors: ExecutorView[] = agents.map((agent) => {
                    const row = rowByAgent.get(agent.id);
                    return {
                        agentId: agent.id,
                        name: agent.name,
                        online: agent.status === 'ONLINE' && agent.revokedAt === null,
                        streak: row ? toStreak(row) : null,
                    };
                });

                const previous = aggregateRow ? stripRow(aggregateRow) : emptyAlertState();
                const { state, events, isUpOverall } = nextMultiExecutorState(
                    monitor,
                    previous,
                    executors,
                    { agentId: reporter.agentId, isUp, error, context },
                    settings,
                    now,
                );

                if (events.length > 0 || !sameState(previous, state)) {
                    await tx.monitorAlertState.upsert({
                        where: { monitorId: monitor.id },
                        create: { monitorId: monitor.id, ...state },
                        update: state,
                    });
                }
                for (const event of events) {
                    await enqueueNotification(tx, {
                        scope: 'MONITOR',
                        monitorId: monitor.id,
                        eventType: event.eventType,
                        message: event.message,
                    });
                }
                await tx.checkResult.updateMany({
                    where: { resultIdempotencyKey: reporter.resultIdempotencyKey },
                    data: { isUpOverall },
                });
                return events;
            });
        };

        const previousRun = this.monitorQueues.get(monitor.id) ?? Promise.resolve();
        const current = previousRun.catch(() => undefined).then(run);
        this.monitorQueues.set(monitor.id, current);
        try {
            return await current;
        } finally {
            if (this.monitorQueues.get(monitor.id) === current) {
                this.monitorQueues.delete(monitor.id);
            }
        }
    }

    /** Invalidate cached flapping settings (all monitors when no id is given). */
    invalidateCache(monitorId?: string) {
        if (monitorId) {
            this.settingsCache.delete(monitorId);
        } else {
            this.settingsCache.clear();
        }
    }

    private async getSettings(monitorId: string): Promise<AlertSettings> {
        const cached = this.settingsCache.get(monitorId);
        if (cached && (Date.now() - cached.cachedAt) < SETTINGS_CACHE_TTL_MS) {
            return cached.data;
        }

        const [override, global] = await Promise.all([
            this.prisma.monitorNotificationOverride.findUnique({ where: { monitorId } }),
            this.prisma.notificationSettings.findFirst(),
        ]);
        const data: AlertSettings = {
            appBaseUrl: global?.appBaseUrl ?? null,
            flappingFailCount: override?.flappingFailCount ?? global?.flappingFailCount ?? 3,
            flappingIntervalSec: override?.flappingIntervalSec ?? global?.flappingIntervalSec ?? 300,
        };
        this.settingsCache.set(monitorId, { data, cachedAt: Date.now() });
        return data;
    }
}

function toStreak(row: MonitorAgentState): ExecutorStreak {
    return {
        lastIsUp: row.lastIsUp,
        lastResultAt: row.lastResultAt,
        consecutiveFailures: row.consecutiveFailures,
        firstFailureAt: row.firstFailureAt,
        lastError: row.lastError,
    };
}

function stripRow(row: MonitorAlertState): AlertState {
    const { monitorId: _monitorId, updatedAt: _updatedAt, ...state } = row;
    return state;
}

