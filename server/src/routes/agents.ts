import crypto from 'crypto';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import prisma from '../lib/prisma';
import { authenticateJWT, blockApiKeyWrites, requireAdmin } from '../lib/auth';
import { hashAgentToken } from '../services/agentAuth';
import { logAction } from '../services/auditService';
import { isBuiltinAgentId } from '../lib/builtinAgent';
import { serverEnv } from '../lib/env';

// Where the agent runs and who hosts it, as declared by the operator; an
// empty string clears the value.
const declaredText = z.string().trim().max(120).transform((value) => value || null).nullable().optional();

const createSchema = z.object({
    name: z.string().min(2).max(128),
    heartbeatIntervalSec: z.number().int().min(5).max(600).optional(),
    offlineAfterSec: z.number().int().min(10).max(3600).optional(),
    location: declaredText,
    provider: declaredText,
});

const updateSchema = z.object({
    name: z.string().min(2).max(128).optional(),
    heartbeatIntervalSec: z.number().int().min(5).max(600).optional(),
    offlineAfterSec: z.number().int().min(10).max(3600).optional(),
    location: declaredText,
    provider: declaredText,
});

function generateAgentToken(): string {
    return crypto.randomBytes(32).toString('base64url');
}

function builtinAgentGuardMessage(action: 'revoke' | 'delete'): string {
    return `Agent is configured as BUILTIN_AGENT_ID. Reconfigure BUILTIN_AGENT_ID before ${action === 'revoke' ? 'revoking' : 'deleting'} this agent.`;
}

export default async function agentsRoutes(fastify: FastifyInstance) {
    fastify.get('/', {
        preHandler: [authenticateJWT, requireAdmin],
    }, async () => {
        const [agents, unassignedCount] = await Promise.all([
            prisma.agent.findMany({
                select: {
                    id: true,
                    name: true,
                    status: true,
                    agentVersion: true,
                    heartbeatIntervalSec: true,
                    offlineAfterSec: true,
                    lastSeen: true,
                    lastSeenIp: true,
                    location: true,
                    provider: true,
                    revokedAt: true,
                    createdAt: true,
                    updatedAt: true,
                    _count: {
                        select: {
                            monitors: true,
                            extraMonitors: true,
                        },
                    },
                },
                orderBy: { createdAt: 'asc' },
            }),
            serverEnv.builtinAgentId
                ? prisma.monitor.count({ where: { agentId: null } })
                : Promise.resolve(0),
        ]);

        // `_count.monitors` counts every monitor the agent executes: primary
        // assignments, extra-executor entries and, for BUILTIN_AGENT_ID, the
        // unassigned monitors.
        return agents.map(({ _count, ...agent }) => ({
            ...agent,
            _count: {
                monitors: _count.monitors + _count.extraMonitors + (isBuiltinAgentId(agent.id) ? unassignedCount : 0),
            },
        }));
    });

    fastify.post('/', {
        preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin],
    }, async (request, reply) => {
        const parse = createSchema.safeParse(request.body);
        if (!parse.success) {
            return reply.status(400).send({ error: 'Invalid payload', details: parse.error.issues });
        }

        const token = generateAgentToken();
        const tokenHash = hashAgentToken(token);

        const agent = await prisma.agent.create({
            data: {
                name: parse.data.name,
                tokenHash,
                heartbeatIntervalSec: parse.data.heartbeatIntervalSec ?? 30,
                offlineAfterSec: parse.data.offlineAfterSec ?? 90,
                location: parse.data.location ?? null,
                provider: parse.data.provider ?? null,
                // Not ONLINE until its first heartbeat: the schema default
                // (ONLINE) made a never-installed agent look connected and then
                // raised an AGENT_OFFLINE alert 90 s after registration.
                status: 'OFFLINE',
            },
            select: {
                id: true,
                name: true,
                status: true,
                agentVersion: true,
                heartbeatIntervalSec: true,
                offlineAfterSec: true,
                lastSeen: true,
                lastSeenIp: true,
                location: true,
                provider: true,
                revokedAt: true,
                createdAt: true,
                updatedAt: true,
            },
        });

        await logAction('AGENT_CREATED', request.user?.id, { agentId: agent.id, name: agent.name }, request.ip);

        return reply.status(201).send({
            agent,
            token,
        });
    });

    fastify.patch<{ Params: { id: string } }>('/:id', {
        preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin],
    }, async (request, reply) => {
        const parse = updateSchema.safeParse(request.body);
        if (!parse.success) {
            return reply.status(400).send({ error: 'Invalid payload', details: parse.error.issues });
        }

        const { id } = request.params;
        const existing = await prisma.agent.findUnique({ where: { id } });
        if (!existing) {
            return reply.status(404).send({ error: 'Agent not found' });
        }

        const updated = await prisma.agent.update({
            where: { id },
            data: parse.data,
            select: {
                id: true,
                name: true,
                status: true,
                agentVersion: true,
                heartbeatIntervalSec: true,
                offlineAfterSec: true,
                lastSeen: true,
                lastSeenIp: true,
                location: true,
                provider: true,
                revokedAt: true,
                createdAt: true,
                updatedAt: true,
            },
        });

        await logAction('AGENT_UPDATED', request.user?.id, { agentId: id }, request.ip);

        return updated;
    });

    fastify.post<{ Params: { id: string } }>('/:id/rotate-token', {
        preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin],
    }, async (request, reply) => {
        const { id } = request.params;
        const existing = await prisma.agent.findUnique({ where: { id } });
        if (!existing) {
            return reply.status(404).send({ error: 'Agent not found' });
        }

        const token = generateAgentToken();
        const tokenHash = hashAgentToken(token);

        await prisma.agent.update({
            where: { id },
            data: {
                tokenHash,
                revokedAt: null,
            },
        });

        await logAction('AGENT_TOKEN_ROTATED', request.user?.id, { agentId: id }, request.ip);

        return { token };
    });

    fastify.post<{ Params: { id: string } }>('/:id/revoke', {
        preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin],
    }, async (request, reply) => {
        const { id } = request.params;
        const existing = await prisma.agent.findUnique({ where: { id } });
        if (!existing) {
            return reply.status(404).send({ error: 'Agent not found' });
        }

        if (isBuiltinAgentId(id)) {
            return reply.status(409).send({
                error: builtinAgentGuardMessage('revoke'),
            });
        }

        const revoked = await prisma.agent.update({
            where: { id },
            data: {
                revokedAt: new Date(),
                status: 'OFFLINE',
            },
            select: {
                id: true,
                revokedAt: true,
                status: true,
            },
        });

        await logAction('AGENT_REVOKED', request.user?.id, { agentId: id }, request.ip);

        return revoked;
    });

    fastify.delete<{ Params: { id: string } }>('/:id', {
        preHandler: [authenticateJWT, blockApiKeyWrites, requireAdmin],
    }, async (request, reply) => {
        const { id } = request.params;
        const existing = await prisma.agent.findUnique({
            where: { id },
            include: {
                _count: {
                    select: {
                        monitors: true,
                        extraMonitors: true,
                        results: true,
                    },
                },
            },
        });

        if (!existing) {
            return reply.status(404).send({ error: 'Agent not found' });
        }

        if (isBuiltinAgentId(id)) {
            return reply.status(409).send({
                error: builtinAgentGuardMessage('delete'),
            });
        }

        if (existing._count.monitors > 0 || existing._count.extraMonitors > 0) {
            return reply.status(409).send({
                error: 'Agent still has assigned monitors. Unassign or move them before deleting the agent.',
            });
        }

        await prisma.agent.delete({
            where: { id },
        });

        await logAction(
            'AGENT_DELETED',
            request.user?.id,
            {
                agentId: id,
                name: existing.name,
                preservedResults: existing._count.results,
            },
            request.ip
        );

        return reply.status(204).send();
    });
}
