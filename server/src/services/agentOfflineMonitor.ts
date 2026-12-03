import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { logAction } from './auditService';
import { logger } from '../lib/logger';
import { buildAgentOfflineMessage } from './notificationMessages';
import { enqueueNotification } from './notifications';
import { isBuiltinAgentId } from '../lib/builtinAgent';

const DEFAULT_INTERVAL_MS = 10_000;
const offlineMonitorLogger = logger.child({ component: 'agent-offline-monitor' });

export class AgentOfflineMonitorService {
    private timer: NodeJS.Timeout | null = null;
    private lastRunAt: string | null = null;
    private lastDurationMs: number | null = null;
    private lastMarkedOfflineCount = 0;
    private lastError: string | null = null;

    start(intervalMs = DEFAULT_INTERVAL_MS) {
        if (this.timer) return;
        this.timer = setInterval(() => {
            this.tick().catch((err) => {
                offlineMonitorLogger.error({ err }, 'AgentOfflineMonitor tick error');
            });
        }, intervalMs);
    }

    stop() {
        if (!this.timer) return;
        clearInterval(this.timer);
        this.timer = null;
    }

    getStatus() {
        return {
            running: this.timer !== null,
            lastRunAt: this.lastRunAt,
            lastDurationMs: this.lastDurationMs,
            lastMarkedOfflineCount: this.lastMarkedOfflineCount,
            lastError: this.lastError,
        };
    }

    async tick(now = new Date()): Promise<number> {
        const startedAt = Date.now();
        try {
            const agents = await prisma.agent.findMany({
                where: {
                    status: 'ONLINE',
                    revokedAt: null,
                },
                select: {
                    id: true,
                    name: true,
                    lastSeen: true,
                    offlineAfterSec: true,
                    _count: {
                        select: {
                            monitors: true,
                            extraMonitors: true,
                        },
                    },
                },
            });

            const toOffline = agents.filter(
                (agent) => now.getTime() - agent.lastSeen.getTime() > agent.offlineAfterSec * 1000
            );

            if (toOffline.length === 0) {
                this.lastRunAt = new Date().toISOString();
                this.lastDurationMs = Date.now() - startedAt;
                this.lastMarkedOfflineCount = 0;
                this.lastError = null;
                return 0;
            }

            // Status change and its notifications commit together. The ONLINE
            // guard skips an agent whose heartbeat landed after the read above.
            const res = await prisma.$transaction(async (tx) => {
                const updated = await tx.agent.updateMany({
                    where: { id: { in: toOffline.map((agent) => agent.id) }, status: 'ONLINE' },
                    data: { status: 'OFFLINE' },
                });
                if (updated.count > 0) {
                    await this.enqueueOfflineNotifications(tx, toOffline);
                }
                return updated;
            });
            if (res.count > 0) {
                await logAction('AGENT_OFFLINE', null, { agentIds: toOffline.map((agent) => agent.id) });
            }

            this.lastRunAt = new Date().toISOString();
            this.lastDurationMs = Date.now() - startedAt;
            this.lastMarkedOfflineCount = res.count;
            this.lastError = null;
            return res.count;
        } catch (err) {
            this.lastRunAt = new Date().toISOString();
            this.lastDurationMs = Date.now() - startedAt;
            this.lastError = err instanceof Error ? err.message : String(err);
            throw err;
        }
    }

    private async enqueueOfflineNotifications(
        tx: Prisma.TransactionClient,
        agents: Array<{
            id: string;
            name: string;
            lastSeen: Date;
            offlineAfterSec: number;
            _count: { monitors: number; extraMonitors: number };
        }>
    ): Promise<void> {
        const settings = await tx.notificationSettings.findFirst();
        if (!settings) {
            return;
        }

        const needsUnassignedCount = agents.some((agent) => isBuiltinAgentId(agent.id));
        const unassignedCount = needsUnassignedCount
            ? await tx.monitor.count({ where: { agentId: null } })
            : 0;

        for (const agent of agents) {
            const monitorsCount = agent._count.monitors
                + agent._count.extraMonitors
                + (isBuiltinAgentId(agent.id) ? unassignedCount : 0);
            await enqueueNotification(tx, {
                scope: 'SYSTEM',
                monitorId: null,
                eventType: 'AGENT_OFFLINE',
                message: buildAgentOfflineMessage(agent.name, agent.lastSeen, agent.offlineAfterSec, {
                    appBaseUrl: settings.appBaseUrl,
                    monitorsCount,
                }),
            });
        }
    }
}
