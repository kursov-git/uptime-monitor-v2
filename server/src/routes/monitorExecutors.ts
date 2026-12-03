// Executors of a monitor in the monitor API: the extra-agent list
// (MonitorExtraAgent), its validation, its serialization, and the agent SSE
// events that tell each executor to pick a monitor up or drop it.
import type { Prisma, PrismaClient } from '@prisma/client';
import { monitorExecutorIds, resolveExecutorAgentId } from '../lib/builtinAgent';
import { agentSseService } from '../services/agentSse';

export const MONITOR_EXTRA_AGENTS_INCLUDE = {
    extraAgents: {
        select: { agent: { select: { id: true, name: true } } },
        orderBy: { createdAt: 'asc' },
    },
} as const satisfies Prisma.MonitorInclude;

type ExtraAgentRows = Array<{ agent: { id: string; name: string } }>;

export function serializeExtraAgents(rows: ExtraAgentRows): Array<{ id: string; name: string }> {
    return rows.map((row) => ({ id: row.agent.id, name: row.agent.name }));
}

/**
 * Requested extra executors as stored: without duplicates and without the
 * monitor's primary executor; every agent must exist and not be revoked.
 */
export async function resolveExtraAgentIds(
    db: PrismaClient,
    requested: readonly string[],
    primaryAgentId: string | null,
): Promise<{ ids: string[]; error?: undefined } | { ids?: undefined; error: string }> {
    const primary = resolveExecutorAgentId(primaryAgentId);
    const unique = [...new Set(requested)].filter((id) => id !== primary);
    if (unique.length === 0) {
        return { ids: [] };
    }

    const agents = await db.agent.findMany({
        where: { id: { in: unique } },
        select: { id: true, revokedAt: true },
    });
    const usable = new Set(agents.filter((agent) => agent.revokedAt === null).map((agent) => agent.id));
    const rejected = unique.filter((id) => !usable.has(id));
    if (rejected.length > 0) {
        return { error: `Unknown or revoked agents: ${rejected.join(', ')}` };
    }
    return { ids: unique };
}

export function executorsOf(monitor: { agentId: string | null; extraAgents: Array<{ agentId: string }> | ExtraAgentRows }): string[] {
    const extraIds = monitor.extraAgents.map((row) => ('agentId' in row ? row.agentId : row.agent.id));
    return monitorExecutorIds(monitor.agentId, extraIds);
}

/**
 * Tells executors about a monitor change: `monitor.delete` to each executor
 * that no longer runs it (all of them when the monitor stops running),
 * `monitor.upsert` to each current one.
 */
export function publishExecutorChanges(
    monitorId: string,
    before: readonly string[],
    after: readonly string[],
    running: boolean,
): void {
    for (const agentId of before) {
        if (!running || !after.includes(agentId)) {
            agentSseService.publish('monitor.delete', { monitorId, agentId });
        }
    }
    if (running) {
        for (const agentId of after) {
            agentSseService.publish('monitor.upsert', { monitorId, agentId });
        }
    }
}
