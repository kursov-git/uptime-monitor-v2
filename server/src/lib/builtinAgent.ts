import { Prisma } from '@prisma/client';
import { serverEnv } from './env';

/** Returns true when `agentId` is the configured control-plane local agent. */
export function isBuiltinAgentId(agentId: string): boolean {
    return Boolean(serverEnv.builtinAgentId && serverEnv.builtinAgentId === agentId);
}

/**
 * Returns the monitor ownership filter for `agentId`, including unassigned
 * (`agentId: null`) monitors when `agentId` is `BUILTIN_AGENT_ID`.
 */
export function monitorWhereForAgent(agentId: string): Prisma.MonitorWhereInput {
    if (isBuiltinAgentId(agentId)) {
        return { OR: [{ agentId }, { agentId: null }] };
    }
    return { agentId };
}

/** Resolves the effective executor agent ID for SSE routing of monitor changes. */
export function resolveExecutorAgentId(agentId: string | null): string | null {
    return agentId ?? serverEnv.builtinAgentId;
}
