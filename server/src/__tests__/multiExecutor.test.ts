import { describe, expect, it } from 'vitest';
import { emptyAlertState, type AlertSettings, type AlertState } from '../services/flapping';
import {
    executorStaleAfterMs,
    nextExecutorStreak,
    nextMultiExecutorState,
    type ExecutorStreak,
    type ExecutorView,
} from '../services/multiExecutor';

const monitor = {
    id: 'm-1',
    name: 'alutech-group.com',
    url: 'https://alutech-group.com',
    sslExpiryEnabled: false,
    sslExpiryThresholdDays: 14,
    intervalSeconds: 10,
};
const settings: AlertSettings = { appBaseUrl: null, flappingFailCount: 3, flappingIntervalSec: 300 };
const now = new Date('2026-12-03T12:00:00.000Z');
const ago = (ms: number) => new Date(now.getTime() - ms);

function failing(consecutiveFailures: number, startedMsAgo = consecutiveFailures * 10_000): ExecutorStreak {
    return {
        lastIsUp: false,
        lastResultAt: ago(1_000),
        consecutiveFailures,
        firstFailureAt: ago(startedMsAgo),
        lastError: 'timeout',
    };
}

const up: ExecutorStreak = { lastIsUp: true, lastResultAt: ago(1_000), consecutiveFailures: 0, firstFailureAt: null, lastError: null };

function executor(agentId: string, streak: ExecutorStreak | null, online = true): ExecutorView {
    return { agentId, name: agentId, online, streak };
}

function evaluate(previous: AlertState, executors: ExecutorView[], reporterIsUp = false) {
    return nextMultiExecutorState(
        monitor,
        previous,
        executors,
        { agentId: 'msk', isUp: reporterIsUp, error: reporterIsUp ? null : 'timeout', context: { executorLabel: 'msk' } },
        settings,
        now,
    );
}

describe('nextExecutorStreak', () => {
    it('counts failures in a row and resets on success', () => {
        const first = nextExecutorStreak(null, { isUp: false, error: 'boom' }, ago(20_000));
        const second = nextExecutorStreak(first, { isUp: false, error: 'boom' }, now);
        expect(second).toMatchObject({ lastIsUp: false, consecutiveFailures: 2, firstFailureAt: ago(20_000), lastError: 'boom' });
        expect(nextExecutorStreak(second, { isUp: true, error: null }, now)).toMatchObject({
            lastIsUp: true,
            consecutiveFailures: 0,
            firstFailureAt: null,
        });
    });
});

describe('nextMultiExecutorState', () => {
    it('does not alert while another live executor still sees the target up', () => {
        const result = evaluate(emptyAlertState(), [executor('msk', failing(5)), executor('ekb', up)]);
        expect(result.events).toEqual([]);
        expect(result.isUpOverall).toBe(true);
        expect(result.state.notified).toBe(false);
        expect(result.state.consecutiveFailures).toBe(0);
    });

    it('alerts DOWN once every live executor is past the threshold, and only once', () => {
        const executors = [executor('msk', failing(3)), executor('ekb', failing(4))];
        const first = evaluate(emptyAlertState(), executors);
        expect(first.isUpOverall).toBe(false);
        expect(first.events.map((event) => event.eventType)).toEqual(['MONITOR_DOWN']);
        expect(first.events[0].message).toContain('all 2 executors (msk, ekb)');
        expect(first.state).toMatchObject({ notified: true, consecutiveFailures: 3 });

        const repeat = evaluate(first.state, [executor('msk', failing(4)), executor('ekb', failing(5))]);
        expect(repeat.events).toEqual([]);
        expect(repeat.state.notified).toBe(true);
    });

    it('waits while one executor is failing but below the threshold', () => {
        const result = evaluate(emptyAlertState(), [executor('msk', failing(5)), executor('ekb', failing(1))]);
        expect(result.events).toEqual([]);
        expect(result.isUpOverall).toBe(false);
        expect(result.state).toMatchObject({ notified: false, consecutiveFailures: 1 });
    });

    it('recovers as soon as one executor sees the target up again', () => {
        const down = { ...emptyAlertState(), notified: true, consecutiveFailures: 4, firstFailureAt: ago(60_000) };
        const result = evaluate(down, [executor('msk', failing(6)), executor('ekb', up)]);
        expect(result.events.map((event) => event.eventType)).toEqual(['MONITOR_RECOVERED']);
        expect(result.events[0].message).toContain('ekb');
        expect(result.state).toMatchObject({ notified: false, consecutiveFailures: 0, firstFailureAt: null });
    });

    it.each([
        ['offline', executor('ekb', up, false)],
        ['silent past its stale window', executor('ekb', { ...up, lastResultAt: ago(executorStaleAfterMs(10) + 1) })],
        ['not reporting yet', executor('ekb', null)],
    ])('leaves an executor that is %s out of the vote', (_label, other) => {
        const result = evaluate(emptyAlertState(), [executor('msk', failing(3)), other]);
        expect(result.events.map((event) => event.eventType)).toEqual(['MONITOR_DOWN']);
        expect(result.events[0].message).toContain('all 1 executors (msk)');
    });

    it('does not send a second DOWN when a monitor already DOWN gets more executors', () => {
        // Converted from a single executor while the outage was notified: the
        // new executor fails too but is still below the threshold.
        const down = { ...emptyAlertState(), notified: true, consecutiveFailures: 7, firstFailureAt: ago(70_000) };
        const result = evaluate(down, [executor('msk', failing(1)), executor('ekb', failing(1))]);
        expect(result.events).toEqual([]);
        expect(result.state.notified).toBe(true);
    });

    it('applies the SSL warning from an up result', () => {
        const result = nextMultiExecutorState(
            { ...monitor, sslExpiryEnabled: true },
            emptyAlertState(),
            [executor('msk', up), executor('ekb', up)],
            {
                agentId: 'msk',
                isUp: true,
                error: null,
                context: { ssl: { expiresAt: '2026-12-10T00:00:00.000Z', daysRemaining: 7, issuer: 'CA', subject: 'x' } },
            },
            settings,
            now,
        );
        expect(result.events.map((event) => event.eventType)).toEqual(['SSL_EXPIRING']);
        expect(result.state.sslWarningActive).toBe(true);
    });
});
