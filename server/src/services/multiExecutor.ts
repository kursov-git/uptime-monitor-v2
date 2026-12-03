// Alert rule for a monitor checked by several executors (primary agent plus
// MonitorExtraAgent rows). Each executor keeps its own failure streak
// (MonitorAgentState); the monitor-level state (MonitorAlertState) and its
// notifications are derived from the streaks of the executors that are live:
// - DOWN is sent once every live executor has failed past the flapping
//   threshold (count or duration) — a failure seen from one location only
//   never alerts;
// - RECOVERED is sent as soon as one live executor sees the target up again;
// - an executor that is offline, revoked or silent longer than its stale
//   window does not take part (its own AGENT_OFFLINE alert covers it).
// Pure functions here; the DB side is FlappingService.handleMultiExecutorResult.
import {
    buildMonitorDownMessage,
    buildMonitorRecoveryMessage,
} from './notificationMessages';
import {
    AlertEvent,
    AlertMonitor,
    AlertSettings,
    AlertState,
    CheckContext,
    applySslState,
} from './flapping';

/** Results older than this many intervals (and at least the floor) leave the vote. */
const STALE_INTERVALS = 3;
const STALE_FLOOR_MS = 120_000;

export interface ExecutorStreak {
    lastIsUp: boolean;
    lastResultAt: Date;
    consecutiveFailures: number;
    firstFailureAt: Date | null;
    lastError: string | null;
}

export interface ExecutorView {
    agentId: string;
    name: string;
    /** Agent ONLINE and not revoked. */
    online: boolean;
    /** null when this executor has not reported this monitor yet. */
    streak: ExecutorStreak | null;
}

export function executorStaleAfterMs(intervalSeconds: number): number {
    return Math.max(STALE_INTERVALS * intervalSeconds * 1000, STALE_FLOOR_MS);
}

/** One executor's streak after one of its results. */
export function nextExecutorStreak(
    previous: ExecutorStreak | null,
    input: { isUp: boolean; error: string | null },
    now: Date,
): ExecutorStreak {
    if (input.isUp) {
        return { lastIsUp: true, lastResultAt: now, consecutiveFailures: 0, firstFailureAt: null, lastError: null };
    }
    return {
        lastIsUp: false,
        lastResultAt: now,
        consecutiveFailures: (previous && !previous.lastIsUp ? previous.consecutiveFailures : 0) + 1,
        firstFailureAt: previous && !previous.lastIsUp && previous.firstFailureAt ? previous.firstFailureAt : now,
        lastError: input.error,
    };
}

function isLive(executor: ExecutorView, staleAfterMs: number, now: Date): executor is ExecutorView & { streak: ExecutorStreak } {
    return executor.online
        && executor.streak !== null
        && now.getTime() - executor.streak.lastResultAt.getTime() <= staleAfterMs;
}

function pastThreshold(streak: ExecutorStreak, settings: AlertSettings, now: Date): boolean {
    if (streak.lastIsUp) return false;
    const downTimeSec = streak.firstFailureAt ? (now.getTime() - streak.firstFailureAt.getTime()) / 1000 : 0;
    return streak.consecutiveFailures >= settings.flappingFailCount || downTimeSec >= settings.flappingIntervalSec;
}

/**
 * Monitor-level transition after `reporterId` reported a result. `executors`
 * already carries the reporter's new streak. `isUpOverall` is the
 * availability recorded on the result: down only when every live executor's
 * latest result failed.
 */
export function nextMultiExecutorState(
    monitor: AlertMonitor & { intervalSeconds: number },
    previous: AlertState,
    executors: ExecutorView[],
    reporter: { agentId: string; isUp: boolean; error: string | null; context: CheckContext },
    settings: AlertSettings,
    now: Date,
): { state: AlertState; events: AlertEvent[]; isUpOverall: boolean } {
    const state: AlertState = { ...previous };
    const events: AlertEvent[] = [];
    const staleAfterMs = executorStaleAfterMs(monitor.intervalSeconds);
    // The reporter is live by definition: it has just delivered this result.
    const live = executors.filter((executor) => executor.agentId === reporter.agentId || isLive(executor, staleAfterMs, now))
        .filter((executor): executor is ExecutorView & { streak: ExecutorStreak } => executor.streak !== null);

    if (reporter.isUp) {
        applySslState(monitor, state, events, reporter.context.ssl, settings, now);
    }

    const failing = live.length > 0 && live.every((executor) => !executor.streak.lastIsUp);

    if (!failing) {
        if (state.notified) {
            const upNames = live.filter((executor) => executor.streak.lastIsUp).map((executor) => executor.name);
            events.push({
                eventType: 'MONITOR_RECOVERED',
                message: buildMonitorRecoveryMessage(monitor, state.consecutiveFailures, {
                    ...reporter.context,
                    executorLabel: upNames.join(', ') || reporter.context.executorLabel,
                    appBaseUrl: settings.appBaseUrl,
                }),
            });
        }
        state.consecutiveFailures = 0;
        state.firstFailureAt = null;
        state.notified = false;
        state.lastError = null;
        return { state, events, isUpOverall: true };
    }

    // Every live executor is failing: the monitor-level streak is the shortest
    // one, counted from the moment the last executor started failing.
    state.consecutiveFailures = Math.min(...live.map((executor) => executor.streak.consecutiveFailures));
    state.firstFailureAt = live
        .map((executor) => executor.streak.firstFailureAt)
        .reduce<Date | null>((latest, value) => (value && (!latest || value > latest) ? value : latest), null);
    state.lastError = reporter.isUp ? state.lastError : reporter.error;

    if (!state.notified && live.every((executor) => pastThreshold(executor.streak, settings, now))) {
        const downTimeSec = state.firstFailureAt ? (now.getTime() - state.firstFailureAt.getTime()) / 1000 : 0;
        state.notified = true;
        state.lastNotifiedAt = now;
        events.push({
            eventType: 'MONITOR_DOWN',
            message: buildMonitorDownMessage(monitor, state.lastError, state.consecutiveFailures, downTimeSec, {
                ...reporter.context,
                executorLabel: `all ${live.length} executors (${live.map((executor) => executor.name).join(', ')})`,
                appBaseUrl: settings.appBaseUrl,
            }),
        });
    }

    return { state, events, isUpOverall: false };
}
