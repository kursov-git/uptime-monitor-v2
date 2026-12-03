import { Prisma } from '@prisma/client';
import { serverEnv } from './env';

/** Returns true when `agentId` is the configured control-plane local agent. */
export function isBuiltinAgentId(agentId: string): boolean {
    return Boolean(serverEnv.builtinAgentId && serverEnv.builtinAgentId === agentId);
}

/**
 * Monitors executed by `agentId`: its primary assignments (`Monitor.agentId`),
 * the unassigned ones (`agentId: null`) when it is `BUILTIN_AGENT_ID`, and the
 * monitors that list it as an extra executor (`MonitorExtraAgent`).
 */
export function monitorWhereForAgent(agentId: string): Prisma.MonitorWhereInput {
    const or: Prisma.MonitorWhereInput[] = [
        { agentId },
        { extraAgents: { some: { agentId } } },
    ];
    if (isBuiltinAgentId(agentId)) {
        or.push({ agentId: null });
    }
    return { OR: or };
}

/** Effective primary executor: the assigned agent, or BUILTIN_AGENT_ID for unassigned monitors. */
export function resolveExecutorAgentId(agentId: string | null): string | null {
    return agentId ?? serverEnv.builtinAgentId;
}

/**
 * All executors of a monitor, primary first, without duplicates. A monitor
 * with more than one executor goes through the multi-executor alert rule.
 */
export function monitorExecutorIds(agentId: string | null, extraAgentIds: readonly string[]): string[] {
    const ids: string[] = [];
    const primary = resolveExecutorAgentId(agentId);
    if (primary) {
        ids.push(primary);
    }
    for (const id of extraAgentIds) {
        if (!ids.includes(id)) {
            ids.push(id);
        }
    }
    return ids;
}
