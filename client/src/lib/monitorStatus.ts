import type { CheckResult, Monitor } from '../api';

export type MonitorStatus = 'up' | 'down' | 'paused' | 'unknown' | 'flapping';

/** One rule for the card, the dashboard counters and the history page. */
export function getMonitorStatus(
    monitor: Pick<Monitor, 'isActive' | 'flappingState' | 'lastCheck'>,
    latestResult: CheckResult | null = monitor.lastCheck,
): MonitorStatus {
    if (!monitor.isActive) return 'paused';
    if (monitor.flappingState?.isFlapping) return 'flapping';
    if (!latestResult) return 'unknown';
    // Several executors: a failure seen from one of them only is not DOWN.
    return (latestResult.isUpOverall ?? latestResult.isUp) ? 'up' : 'down';
}
