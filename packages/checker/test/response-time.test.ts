// responseTimeMs leaves out retried attempts and retry delays, the same rule as
// the Rust agent (apps/agent-rs/tests/checker_local.rs,
// http_retries_idempotent_request_after_reset and
// http_failed_check_response_time_excludes_retries).
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { performCheck } from '../src/index';

const servers: http.Server[] = [];

afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function serveResettingFirst(resets: number): Promise<{ url: string; calls: () => number }> {
    let calls = 0;
    const server = http.createServer((req, res) => {
        calls += 1;
        if (calls <= resets) {
            req.socket.destroy();
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('recovered');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/flaky`, calls: () => calls };
}

function input(url: string) {
    return {
        url,
        method: 'GET',
        timeoutSeconds: 10,
        expectedStatus: 200,
        expectedBody: null,
        headers: null,
        authMethod: 'NONE',
        authUrl: null,
        authPayload: null,
        authTokenRegex: null,
        allowPrivateTargets: true,
    } as const;
}

describe('responseTimeMs without retries', () => {
    it('reports only the successful attempt after two connection resets', async () => {
        const srv = await serveResettingFirst(2);
        const startedAt = Date.now();

        const result = await performCheck(input(srv.url));

        expect(result.isUp).toBe(true);
        expect(srv.calls()).toBe(3);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(3_000); // 1 s + 2 s retry delays
        expect(result.responseTimeMs).toBeLessThan(1_000);
    }, 20_000);

    it('reports only the last attempt when every attempt fails', async () => {
        const srv = await serveResettingFirst(Number.POSITIVE_INFINITY);
        const startedAt = Date.now();

        const result = await performCheck(input(srv.url));

        expect(result.isUp).toBe(false);
        expect(srv.calls()).toBe(4);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(6_000); // 1 s + 2 s + 3 s
        expect(result.responseTimeMs).toBeLessThan(1_000);
    }, 20_000);
});
