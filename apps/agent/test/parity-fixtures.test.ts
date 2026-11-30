// Shared parity fixtures: the same JSON file is asserted by the Rust port
// (apps/agent-rs/tests/parity_fixtures.rs). A case changed here must keep
// passing there, and vice versa.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PerformCheckResult } from '@uptime-monitor/checker';
import {
    buildBufferedResult,
    buildCheckInput,
    calculateSseReconnectDelayMs,
    decryptAgentPayload,
    parseSseEvent,
    shouldResyncJobsFromSseEvent,
    type AgentJob,
} from '../src/agentProtocol';
import { readAgentEnv } from '../src/config';

type Fixtures = {
    sseEvents: Array<{ raw: string; expected: unknown }>;
    resync: Array<{ event: string; payload: unknown; expected: boolean }>;
    sseBackoff: Array<{ attempt: number; random: number; expected: number }>;
    checkInputs: Array<{ name: string; job: AgentJob; authPayload: string | null; allowPrivate: boolean; expected: unknown }>;
    bufferedResults: Array<{
        name: string;
        job: AgentJob;
        result: PerformCheckResult;
        checkedAt: string;
        idempotencyKey: string;
        expected: unknown;
    }>;
    decrypt: Array<{
        name: string;
        ciphertext: string | null;
        keyVersion: number;
        keys: { byVersion: Record<string, string>; fallback: string | null };
        expected: string | null;
    }>;
    config: Array<{ name: string; env: Record<string, string>; expected?: unknown; error?: string }>;
};

const fx = JSON.parse(
    readFileSync(path.join(__dirname, 'fixtures', 'parity', 'agent-protocol.json'), 'utf8'),
) as Fixtures;

describe('parity fixtures: agent protocol', () => {
    it.each(fx.sseEvents.map((c) => [JSON.stringify(c.raw), c] as const))('parseSseEvent %s', (_raw, c) => {
        expect(parseSseEvent(c.raw)).toEqual(c.expected);
    });

    it.each(fx.resync.map((c) => [c.event, c] as const))('shouldResync %s', (_event, c) => {
        expect(shouldResyncJobsFromSseEvent(c.event, c.payload)).toBe(c.expected);
    });

    it.each(fx.sseBackoff.map((c) => [c.attempt, c.random, c] as const))('backoff attempt=%s random=%s', (_a, _r, c) => {
        expect(calculateSseReconnectDelayMs(c.attempt, c.random)).toBe(c.expected);
    });

    it.each(fx.checkInputs.map((c) => [c.name, c] as const))('buildCheckInput: %s', (_name, c) => {
        expect(buildCheckInput(c.job, c.authPayload, c.allowPrivate)).toEqual(c.expected);
    });

    it.each(fx.bufferedResults.map((c) => [c.name, c] as const))('buildBufferedResult: %s', (_name, c) => {
        // JSON round-trip: compare the wire shape (undefined fields are omitted).
        const built = JSON.parse(JSON.stringify(buildBufferedResult(c.job, c.result, c.checkedAt, c.idempotencyKey)));
        expect(built).toEqual(c.expected);
    });

    it.each(fx.decrypt.map((c) => [c.name, c] as const))('decrypt: %s', (_name, c) => {
        const keySource = {
            encryptionKeysByVersion: Object.fromEntries(
                Object.entries(c.keys.byVersion).map(([version, key]) => [Number(version), key]),
            ),
            fallbackEncryptionKey: c.keys.fallback,
        };
        expect(decryptAgentPayload(c.ciphertext, c.keyVersion, keySource)).toBe(c.expected);
    });

    it.each(fx.config.map((c) => [c.name, c] as const))('config: %s', (_name, c) => {
        if (c.error !== undefined) {
            // An empty `error` means "must throw"; the message is implementation-specific (zod).
            if (c.error) {
                expect(() => readAgentEnv(c.env)).toThrow(c.error);
            } else {
                expect(() => readAgentEnv(c.env)).toThrow();
            }
            return;
        }
        expect(readAgentEnv(c.env)).toEqual(c.expected);
    });
});
