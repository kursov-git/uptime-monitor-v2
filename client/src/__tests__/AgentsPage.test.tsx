/// <reference types="@testing-library/jest-dom" />
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AgentsPage from '../pages/AgentsPage';
import { agentsApi } from '../api';
import type { Agent } from '../api';
import { mockAxiosResponse } from './testUtils';
import { CURRENT_AGENT_VERSION } from '../lib/agentsView';

describe('AgentsPage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('renders sorted agent attention summary and normalized location metadata', async () => {
        const agents: Agent[] = [
            {
                id: 'agent-1',
                name: 'cloudruvm1',
                status: 'ONLINE',
                agentVersion: CURRENT_AGENT_VERSION,
                heartbeatIntervalSec: 30,
                offlineAfterSec: 90,
                lastSeen: '2026-03-12T18:00:00.000Z',
                lastSeenIp: '203.0.113.10',
                location: 'Москва, Россия',
                provider: 'Selectel',
                revokedAt: null,
                createdAt: '2026-03-12T17:00:00.000Z',
                updatedAt: '2026-03-12T18:00:00.000Z',
                _count: {
                    monitors: 2,
                },
            },
            {
                id: 'agent-2',
                name: 'ruvdsekb',
                status: 'ONLINE',
                agentVersion: CURRENT_AGENT_VERSION,
                heartbeatIntervalSec: 30,
                offlineAfterSec: 90,
                lastSeen: '2026-03-12T18:02:00.000Z',
                lastSeenIp: '203.0.113.11',
                location: 'Казань, Россия',
                provider: null,
                revokedAt: null,
                createdAt: '2026-03-12T17:02:00.000Z',
                updatedAt: '2026-03-12T18:02:00.000Z',
                _count: {
                    monitors: 1,
                },
            },
            {
                id: 'agent-3',
                name: 'euwest-old',
                status: 'OFFLINE',
                agentVersion: '0.9.0',
                heartbeatIntervalSec: 30,
                offlineAfterSec: 90,
                lastSeen: '2026-03-12T17:30:00.000Z',
                lastSeenIp: '203.0.113.12',
                location: null,
                provider: null,
                revokedAt: null,
                createdAt: '2026-03-12T17:03:00.000Z',
                updatedAt: '2026-03-12T18:03:00.000Z',
                _count: {
                    monitors: 4,
                },
            },
        ];

        vi.spyOn(agentsApi, 'get').mockResolvedValueOnce(mockAxiosResponse(agents));

        render(<AgentsPage />);

        await waitFor(() => {
            expect(screen.getByText('cloudruvm1')).toBeInTheDocument();
        });

        expect(screen.getByText('Needs Attention')).toBeInTheDocument();
        expect(screen.getByTestId('agent-summary-total')).toHaveTextContent('3');
        expect(screen.getByTestId('agent-summary-online')).toHaveTextContent('2');
        expect(screen.getByTestId('agent-summary-attention')).toHaveTextContent('1');
        expect(screen.getByTestId('agent-summary-outdated')).toHaveTextContent('1');
        expect(screen.getAllByText('ONLINE')).toHaveLength(2);
        expect(screen.getByText('OFFLINE')).toBeInTheDocument();
        expect(screen.getByText('Update needed')).toBeInTheDocument();
        expect(screen.getByText('203.0.113.10')).toBeInTheDocument();
        expect(screen.getByText('Москва, Россия')).toBeInTheDocument();
        expect(screen.getByText('Selectel')).toBeInTheDocument();
        expect(screen.getByText('Казань, Россия')).toBeInTheDocument();
        expect(screen.queryByText('Geo')).not.toBeInTheDocument();
        const headings = screen.getAllByText(/cloudruvm1|ruvdsekb|euwest-old/).map((entry) => entry.textContent);
        expect(headings[0]).toBe('euwest-old');
    });

    it('keeps polling after registration until the new agent sends its first heartbeat', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            const fresh: Agent = {
                id: 'agent-new',
                name: 'new-host',
                status: 'OFFLINE',
                agentVersion: null,
                heartbeatIntervalSec: 30,
                offlineAfterSec: 90,
                lastSeen: '2026-12-02T12:00:00.000Z',
                lastSeenIp: null,
                location: null,
                provider: null,
                revokedAt: null,
                createdAt: '2026-12-02T12:00:00.000Z',
                updatedAt: '2026-12-02T12:00:00.000Z',
            } as Agent;
            const get = vi.spyOn(agentsApi, 'get')
                .mockResolvedValueOnce(mockAxiosResponse([]))
                .mockResolvedValueOnce(mockAxiosResponse([fresh]))
                .mockResolvedValue(mockAxiosResponse([{ ...fresh, status: 'ONLINE', lastSeenIp: '203.0.113.20' }]));
            vi.spyOn(agentsApi, 'post').mockResolvedValue(mockAxiosResponse({ token: 'tok', agent: fresh }) as never);

            render(<AgentsPage />);
            fireEvent.change(screen.getByLabelText('Agent Name'), { target: { value: 'new-host' } });
            fireEvent.click(screen.getByRole('button', { name: 'Register Agent' }));
            expect(await screen.findByText(/waiting for first heartbeat/)).toBeInTheDocument();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(5_000);
            });
            await waitFor(() => expect(screen.getByText(/\(online now\)/)).toBeInTheDocument());
            expect(get.mock.calls.length).toBeGreaterThanOrEqual(3);
        } finally {
            vi.useRealTimers();
        }
    });
});
