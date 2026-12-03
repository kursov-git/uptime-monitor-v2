import type { Monitor } from '../api';

type ExecutorFields = Pick<Monitor, 'agentId' | 'agentName' | 'extraAgents'>;

const CONTROL_PLANE = 'Control Plane';

/** Executors as shown on the card and the history page, primary first. */
export function executorSummary(monitor: ExecutorFields): string {
    const names = [monitor.agentName || CONTROL_PLANE, ...(monitor.extraAgents ?? []).map((agent) => agent.name)];
    return names.join(' + ');
}

export function hasSeveralExecutors(monitor: ExecutorFields): boolean {
    return (monitor.extraAgents?.length ?? 0) > 0;
}

/** Name of the executor that produced a result of this monitor. */
export function executorNameForResult(monitor: ExecutorFields, agentId: string | null | undefined): string {
    if (agentId && agentId === monitor.agentId && monitor.agentName) return monitor.agentName;
    const extra = monitor.extraAgents?.find((agent) => agent.id === agentId);
    if (extra) return extra.name;
    return monitor.agentId ? 'Former executor' : CONTROL_PLANE;
}
