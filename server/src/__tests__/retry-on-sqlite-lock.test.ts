import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const script = path.resolve(__dirname, '../../scripts/retry-on-sqlite-lock.sh');

/** A command that fails `failures` times with `message`, then prints "ok". */
function flakyCommand(failures: number, message: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'sqlite-lock-'));
    const counter = path.join(dir, 'count');
    const cmd = path.join(dir, 'cmd.sh');
    writeFileSync(counter, '0');
    writeFileSync(cmd, `#!/bin/sh
n=$(cat "${counter}"); n=$((n + 1)); echo "$n" > "${counter}"
if [ "$n" -le ${failures} ]; then echo "Error: ${message}"; exit 7; fi
echo "ok after $n"
`, { mode: 0o755 });
    return cmd;
}

function run(cmd: string, retries = 5) {
    return spawnSync('sh', [script, cmd], {
        env: { ...process.env, SQLITE_LOCK_RETRIES: String(retries), SQLITE_LOCK_RETRY_DELAY_SEC: '0' },
        encoding: 'utf8',
    });
}

describe('retry-on-sqlite-lock.sh', () => {
    it('retries while SQLite is locked, then succeeds', () => {
        const res = run(flakyCommand(2, 'SQLite database error\ndatabase is locked'));
        expect(res.status).toBe(0);
        expect(res.stdout).toContain('ok after 3');
        expect(res.stderr.match(/retry \d+\/5/g)).toHaveLength(2);
    });

    it('returns any other failure at once with its exit code', () => {
        const res = run(flakyCommand(5, 'P3018 table already exists'));
        expect(res.status).toBe(7);
        expect(res.stderr).not.toMatch(/retry/);
    });

    it('gives up after the retry limit', () => {
        const res = run(flakyCommand(10, 'database is locked'), 3);
        expect(res.status).toBe(7);
        expect(res.stderr).toContain('still locked after 3 attempts');
    });
});
