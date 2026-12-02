/// <reference types="@testing-library/jest-dom" />
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import DashboardPage from '../pages/DashboardPage';
import type { Monitor } from '../api';

vi.mock('react-router-dom', () => ({
    useNavigate: () => vi.fn(),
}));

vi.mock('../contexts/AuthContext', () => ({
    useAuth: () => ({
        isAdmin: true,
    }),
}));

function createMonitor(overrides: Partial<Monitor>): Monitor {
    return {
        id: crypto.randomUUID(),
        name: 'Monitor',
        serviceName: null,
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
        sslExpiryEnabled: false,
        sslExpiryThresholdDays: 14,
        isActive: true,
        isPublic: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastCheck: null,
        flappingState: null,
        ...overrides,
    };
}

describe('DashboardPage', () => {
    it('groups monitors by service name with standalone monitors last', () => {
        const monitors = [
            createMonitor({ name: 'Auth API', serviceName: 'Customer Portal' }),
            createMonitor({ name: 'Landing Page', serviceName: 'Website' }),
            createMonitor({ name: 'Checkout API', serviceName: 'Customer Portal' }),
            createMonitor({ name: 'Standalone Ping', serviceName: null }),
        ];

        render(
            <DashboardPage
                monitors={monitors}
                loading={false}
                onCreateMonitor={vi.fn()}
                onUpdateMonitor={vi.fn()}
                onDeleteMonitor={vi.fn()}
                onToggleMonitor={vi.fn()}
                onTogglePublicVisibility={vi.fn()}
            />
        );

        expect(screen.getByRole('heading', { name: 'Customer Portal' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Website' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Standalone Monitors' })).toBeInTheDocument();
        expect(screen.getByText('2 monitors')).toBeInTheDocument();
        expect(screen.getAllByText('1 monitor').length).toBe(2);
    });

    it('opens a confirmation modal before deleting', async () => {
        const deleteMonitor = vi.fn().mockResolvedValue(undefined);
        const monitor = createMonitor({ name: 'Monitor' });

        render(
            <DashboardPage
                monitors={[monitor]}
                loading={false}
                onCreateMonitor={vi.fn()}
                onUpdateMonitor={vi.fn()}
                onDeleteMonitor={deleteMonitor}
                onToggleMonitor={vi.fn()}
                onTogglePublicVisibility={vi.fn()}
            />
        );

        fireEvent.click(screen.getByTitle('Delete'));
        expect(screen.getByText('Delete monitor?')).toBeInTheDocument();
        expect(screen.getByText('This permanently removes the monitor and its check history. This action cannot be undone.')).toBeInTheDocument();
        expect(deleteMonitor).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('Delete Monitor'));
        await waitFor(() => {
            expect(deleteMonitor).toHaveBeenCalledWith(monitor.id);
        });
    });

    it('cancels the delete modal without deleting the monitor', async () => {
        const deleteMonitor = vi.fn().mockResolvedValue(undefined);
        const monitor = createMonitor({ name: 'Monitor' });

        render(
            <DashboardPage
                monitors={[monitor]}
                loading={false}
                onCreateMonitor={vi.fn()}
                onUpdateMonitor={vi.fn()}
                onDeleteMonitor={deleteMonitor}
                onToggleMonitor={vi.fn()}
                onTogglePublicVisibility={vi.fn()}
            />
        );

        fireEvent.click(screen.getByTitle('Delete'));
        expect(screen.getByText('Delete monitor?')).toBeInTheDocument();

        fireEvent.click(screen.getByTestId('delete-monitor-cancel'));

        await waitFor(() => {
            expect(screen.queryByText('Delete monitor?')).not.toBeInTheDocument();
        });
        expect(deleteMonitor).not.toHaveBeenCalled();
    });

    it('shows an error when a card action fails instead of failing silently', async () => {
        const toggle = vi.fn().mockRejectedValue({ isAxiosError: true, response: { data: { error: 'Monitor not found' } } });
        render(
            <DashboardPage
                monitors={[createMonitor({})]}
                loading={false}
                onCreateMonitor={vi.fn()}
                onUpdateMonitor={vi.fn()}
                onDeleteMonitor={vi.fn()}
                onToggleMonitor={toggle}
                onTogglePublicVisibility={vi.fn()}
            />
        );

        fireEvent.click(screen.getByTestId('monitor-execution-toggle'));
        expect(await screen.findByTestId('dashboard-action-error')).toHaveTextContent(/Monitor not found|Failed to pause or resume/);
    });

    it('keeps the delete dialog open with the error when delete fails, and closes it on Escape', async () => {
        const deleteMonitor = vi.fn().mockRejectedValue(new Error('boom'));
        render(
            <DashboardPage
                monitors={[createMonitor({})]}
                loading={false}
                onCreateMonitor={vi.fn()}
                onUpdateMonitor={vi.fn()}
                onDeleteMonitor={deleteMonitor}
                onToggleMonitor={vi.fn()}
                onTogglePublicVisibility={vi.fn()}
            />
        );

        fireEvent.click(screen.getByTitle('Delete'));
        const dialog = screen.getByRole('dialog', { name: 'Delete monitor?' });
        expect(dialog).toHaveAttribute('aria-modal', 'true');
        fireEvent.click(screen.getByText('Delete Monitor'));
        expect(await screen.findByRole('alert')).toBeInTheDocument();
        expect(screen.getByRole('dialog')).toBeInTheDocument();

        fireEvent.keyDown(document, { key: 'Escape' });
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });
});
