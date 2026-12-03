/// <reference types="@testing-library/jest-dom" />
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import MonitorCard from '../components/MonitorCard';
import type { Monitor } from '../api';

function createMonitor(): Monitor {
    return {
        id: 'monitor-1',
        name: 'Homepage',
        serviceName: 'Core Web',
        type: 'HTTP',
        url: 'https://example.com',
        dnsRecordType: 'A',
        method: 'GET',
        intervalSeconds: 60,
        timeoutSeconds: 30,
        expectedStatus: 200,
        expectedBody: null,
        requestBody: null,
        bodyAssertionType: 'NONE',
        bodyAssertionPath: null,
        headers: null,
        authMethod: 'NONE',
        authUrl: null,
        hasAuthPayload: false,
        authTokenRegex: null,
        sslExpiryEnabled: true,
        sslExpiryThresholdDays: 14,
        isActive: true,
        isPublic: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastCheck: {
            id: 'check-1',
            monitorId: 'monitor-1',
            timestamp: new Date().toISOString(),
            isUp: true,
            responseTimeMs: 120,
            statusCode: 200,
            error: null,
            sslExpiresAt: '2026-06-10T12:00:00.000Z',
            sslDaysRemaining: 7,
            sslIssuer: 'Let\'s Encrypt E7',
            sslSubject: 'example.com',
        },
        flappingState: null,
    };
}

describe('MonitorCard', () => {
    it('shows history access for viewers while keeping write actions hidden', () => {
        const monitor = createMonitor();
        const onHistory = vi.fn();

        render(
            <MonitorCard
                monitor={monitor}
                isAdmin={false}
                onEdit={vi.fn()}
                onDelete={vi.fn()}
                onToggle={vi.fn()}
                onTogglePublic={vi.fn()}
                onHistory={onHistory}
            />
        );

        const historyButton = screen.getByTitle('History');
        expect(historyButton).toBeInTheDocument();
        expect(screen.queryByTitle('Edit')).not.toBeInTheDocument();
        expect(screen.queryByTitle('Delete')).not.toBeInTheDocument();
        expect(screen.queryByTitle('Pause')).not.toBeInTheDocument();

        fireEvent.click(historyButton);
        expect(onHistory).toHaveBeenCalledWith(monitor);
        expect(screen.getByText('SSL expires in 7 days')).toBeInTheDocument();
        expect(screen.getByText('Service')).toBeInTheDocument();
        expect(screen.getByText('Core Web')).toBeInTheDocument();
        expect(screen.getByText('Control Plane')).toBeInTheDocument();
        expect(screen.queryByText('Builtin Worker')).not.toBeInTheDocument();
    });

    it('lists every executor and shows UP when only one location failed', () => {
        const base = createMonitor();
        const monitor: Monitor = {
            ...base,
            agentId: 'a-msk',
            agentName: 'msk',
            extraAgents: [{ id: 'a-ekb', name: 'ekb' }],
            lastCheck: { ...base.lastCheck!, isUp: false, error: 'timeout', isUpOverall: true },
        };

        render(
            <MonitorCard
                monitor={monitor}
                isAdmin={false}
                onEdit={vi.fn()}
                onDelete={vi.fn()}
                onToggle={vi.fn()}
                onTogglePublic={vi.fn()}
                onHistory={vi.fn()}
            />
        );

        expect(screen.getByText('msk + ekb')).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'Up' })).toBeInTheDocument();
    });
});
