// Real axios + follow-redirects + cookie jar against local servers: the SSRF
// guard must hold on every redirect hop and connection, not only on the
// monitor URL checked up front by assertSafeCheckTargets.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { afterEach, describe, expect, it } from 'vitest';
import { createCheckHttpClient, MAX_RESPONSE_BYTES } from '../src/httpClient';
import { BLOCKED_TARGET_ERROR_CODE, createGuardedLookup, isBlockedTargetError } from '../src/targetGuards';

type Server = { url: string; port: number; hits: () => number; close: () => Promise<void> };

const servers: Server[] = [];

async function startServer(handler: http.RequestListener): Promise<Server> {
    let hits = 0;
    const server = http.createServer((req, res) => {
        hits += 1;
        handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const entry = {
        url: `http://127.0.0.1:${port}`,
        port,
        hits: () => hits,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
    servers.push(entry);
    return entry;
}

function redirectTo(location: string): http.RequestListener {
    return (_req, res) => {
        res.writeHead(302, { Location: location });
        res.end();
    };
}

const ok: http.RequestListener = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
};

// Resolves the test-only name to loopback, like a public name re-pointed at an
// internal address.
function fakeResolver(map: Record<string, string>) {
    return (
        hostname: string,
        _options: unknown,
        callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
    ) => {
        const address = map[hostname];
        if (!address) {
            const err: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
            err.code = 'ENOTFOUND';
            callback(err, []);
            return;
        }
        callback(null, [{ address, family: address.includes(':') ? 6 : 4 }]);
    };
}

afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('guarded lookup', () => {
    it('refuses a name that resolves to a private address', async () => {
        const lookup = createGuardedLookup(fakeResolver({ 'internal.test': '10.1.2.3' }));
        const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
            lookup('internal.test', {}, (error) => resolve(error));
        });
        expect(err?.code).toBe(BLOCKED_TARGET_ERROR_CODE);
        expect(err?.message).toBe('connection target resolves to a disallowed address: 10.1.2.3 (rfc1918-private)');
    });

    it('passes public addresses in both single and all forms', async () => {
        const lookup = createGuardedLookup(fakeResolver({ 'public.test': '93.184.216.34' }));
        const single = await new Promise<unknown[]>((resolve) => {
            lookup('public.test', {}, (...args) => resolve(args));
        });
        expect(single).toEqual([null, '93.184.216.34', 4]);
        const all = await new Promise<unknown[]>((resolve) => {
            lookup('public.test', { all: true }, (...args) => resolve(args));
        });
        expect(all).toEqual([null, [{ address: '93.184.216.34', family: 4 }]]);
    });
});

describe('check HTTP client SSRF guard', () => {
    it('refuses a redirect to a private IP literal and does not retry', async () => {
        const internal = await startServer(ok);
        const entry = await startServer(redirectTo(`${internal.url}/secret`));
        const client = createCheckHttpClient({ allowPrivateTargets: false });

        const error = await client.get(entry.url).then(() => null, (err: unknown) => err);

        expect(isBlockedTargetError(error)).toBe(true);
        expect((error as Error).message).toBe('Redirected request failed: redirect target is not allowed: loopback');
        expect(internal.hits()).toBe(0);
        expect(entry.hits()).toBe(1);
    });

    it('refuses a redirect to a name that resolves to a private address', async () => {
        const internal = await startServer(ok);
        const entry = await startServer(redirectTo(`http://internal.test:${internal.port}/secret`));
        const client = createCheckHttpClient({
            allowPrivateTargets: false,
            baseLookup: fakeResolver({ 'internal.test': '127.0.0.1' }),
        });

        const error = await client.get(entry.url).then(() => null, (err: unknown) => err);

        expect(isBlockedTargetError(error)).toBe(true);
        expect((error as Error).message).toBe('connection target resolves to a disallowed address: 127.0.0.1 (loopback)');
        expect(internal.hits()).toBe(0);
        expect(entry.hits()).toBe(1);
    });

    it('follows private redirects when private targets are allowed', async () => {
        const internal = await startServer(ok);
        const entry = await startServer(redirectTo(`${internal.url}/secret`));
        const client = createCheckHttpClient({ allowPrivateTargets: true });

        const response = await client.get(entry.url);

        expect(response.status).toBe(200);
        expect(response.data).toBe('ok');
        expect(internal.hits()).toBe(1);
    });
});

describe('check HTTP client response size cap', () => {
    it('fails a response larger than MAX_RESPONSE_BYTES', async () => {
        const chunk = Buffer.alloc(1024 * 1024, 'a');
        const big = await startServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            let sent = 0;
            const write = () => {
                while (sent <= MAX_RESPONSE_BYTES) {
                    sent += chunk.length;
                    if (!res.write(chunk)) {
                        res.once('drain', write);
                        return;
                    }
                }
                res.end();
            };
            res.on('error', () => undefined);
            write();
        });
        // POST: not an idempotent method, so only network-error retries apply.
        const client = createCheckHttpClient({ allowPrivateTargets: true });

        const error = await client.post(big.url, 'x').then(() => null, (err: unknown) => err);

        expect((error as Error).message).toBe(`maxContentLength size of ${MAX_RESPONSE_BYTES} exceeded`);
    }, 30_000);
});
