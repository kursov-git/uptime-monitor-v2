import { describe, expect, it } from 'vitest';
import { resolveServerRole } from '../lib/serverRoles';

describe('resolveServerRole', () => {
    it('defaults to all when unset', () => {
        expect(resolveServerRole(undefined)).toBe('all');
    });

    it('accepts known roles', () => {
        expect(resolveServerRole('api')).toBe('api');
        expect(resolveServerRole('retention')).toBe('retention');
        expect(resolveServerRole('agent-offline-monitor')).toBe('agent-offline-monitor');
        expect(resolveServerRole('notifier')).toBe('notifier');
    });

    it('normalizes case and surrounding spaces', () => {
        expect(resolveServerRole(' Retention ')).toBe('retention');
    });

    it('rejects invalid roles', () => {
        expect(() => resolveServerRole('scheduler')).toThrow(/Invalid SERVER_ROLE/);
        // The builtin worker role was removed (PI-34): checks run in agents.
        expect(() => resolveServerRole('worker')).toThrow(/Invalid SERVER_ROLE/);
    });
});
