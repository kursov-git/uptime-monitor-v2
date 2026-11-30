// Shared parity fixtures: the same JSON files are asserted by the Rust port
// (apps/agent-rs/tests/parity_fixtures.rs). A case changed here must keep
// passing there, and vice versa.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import axios, { type AxiosResponseTransformer } from 'axios';
import { describe, expect, it } from 'vitest';
import { evaluateBodyAssertion } from '../src/bodyAssertions';
import { assertSafeCheckTargets, getBlockedAddressReason, getBlockedTargetReasonFromUrl } from '../src/targetGuards';

type BodyCase = {
    name: string;
    rawBody: string;
    expectedBody: string | null;
    type: string | null;
    path: string | null;
    expected: string | null;
};

type GuardFixtures = {
    urlReasons: Array<{ url: string; allowPrivate: boolean; expected: string | null }>;
    addressReasons: Array<{ address: string; expected: string | null }>;
    targetChecks: Array<{
        name: string;
        targets: Array<{ label: 'primary' | 'auth'; url: string | null }>;
        lookup: Record<string, string[]>;
        expectedError: string | null;
    }>;
};

function fixture<T>(name: string): T {
    return JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'parity', name), 'utf8')) as T;
}

// What axios hands to the checker as `response.data`: the http adapter strips
// a UTF-8 BOM, then the default transformResponse JSON-parses when possible.
function axiosResponseData(raw: string): unknown {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const transforms = axios.defaults.transformResponse as AxiosResponseTransformer[];
    const context = { transitional: axios.defaults.transitional, responseType: undefined };
    return transforms.reduce<unknown>(
        (data, transform) => transform.call(context as never, data, new axios.AxiosHeaders()),
        text,
    );
}

describe('parity fixtures: bodyAssertions', () => {
    const { cases } = fixture<{ cases: BodyCase[] }>('body-assertions.json');

    it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
        expect(evaluateBodyAssertion(axiosResponseData(c.rawBody), c.expectedBody, c.type, c.path)).toBe(c.expected);
    });
});

describe('parity fixtures: targetGuards', () => {
    const guards = fixture<GuardFixtures>('target-guards.json');

    it.each(guards.urlReasons.map((c) => [c.url, c] as const))('url %s', (_url, c) => {
        expect(getBlockedTargetReasonFromUrl(c.url, { allowPrivateTargets: c.allowPrivate })).toBe(c.expected);
    });

    it.each(guards.addressReasons.map((c) => [c.address, c] as const))('address %s', (_address, c) => {
        expect(getBlockedAddressReason(c.address)).toBe(c.expected);
    });

    it.each(guards.targetChecks.map((c) => [c.name, c] as const))('targets: %s', async (_name, c) => {
        const lookup = async (hostname: string) => {
            const addresses = c.lookup[hostname];
            if (!addresses) {
                throw new Error(`getaddrinfo ENOTFOUND ${hostname}`);
            }
            return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
        };

        const run = assertSafeCheckTargets(c.targets, { lookup: lookup as never });
        if (c.expectedError === null) {
            await expect(run).resolves.toBeUndefined();
        } else {
            await expect(run).rejects.toThrow(c.expectedError);
        }
    });
});
