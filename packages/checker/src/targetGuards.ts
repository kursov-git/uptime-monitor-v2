import dns from 'node:dns/promises';
import dnsCallback, { type LookupAddress, type LookupOptions } from 'node:dns';
import net from 'node:net';

export interface TargetGuardOptions {
    allowPrivateTargets?: boolean;
}

export interface CheckTargetValidationOptions extends TargetGuardOptions {
    lookup?: typeof dns.lookup;
}

type TargetLabel = 'primary' | 'auth';

const METADATA_HOSTNAMES = new Set([
    'metadata.google.internal',
]);

function normalizeHostname(hostname: string): string {
    return hostname.trim().toLowerCase().replace(/\.+$/, '');
}

function parseIpv4(address: string): number[] | null {
    const parts = address.split('.');
    if (parts.length !== 4) {
        return null;
    }

    const octets = parts.map((part) => Number(part));
    if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
        return null;
    }

    return octets;
}

function isIpv4MappedIpv6(address: string): string | null {
    const normalized = address.toLowerCase();
    if (!normalized.startsWith('::ffff:')) {
        return null;
    }

    return normalized.slice('::ffff:'.length);
}

export function getBlockedAddressReason(address: string): string | null {
    const mappedIpv4 = isIpv4MappedIpv6(address);
    if (mappedIpv4) {
        return getBlockedAddressReason(mappedIpv4);
    }

    const ipVersion = net.isIP(address);
    if (!ipVersion) {
        return null;
    }

    if (ipVersion === 4) {
        const octets = parseIpv4(address);
        if (!octets) {
            return null;
        }

        const [first, second] = octets;

        if (first === 127) {
            return 'loopback';
        }

        if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)) {
            return 'rfc1918-private';
        }

        if (first === 169 && second === 254) {
            return address === '169.254.169.254' ? 'metadata' : 'link-local';
        }

        return null;
    }

    const normalized = address.toLowerCase();
    if (normalized === '::1') {
        return 'loopback';
    }

    if (normalized === '::') {
        return 'link-local';
    }

    if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
        return 'link-local';
    }

    if (normalized.startsWith('fc') || normalized.startsWith('fd')) {
        return 'rfc4193-private';
    }

    return null;
}

export function getBlockedHostnameReason(hostname: string): string | null {
    const normalized = normalizeHostname(hostname);
    if (!normalized) {
        return null;
    }

    if (normalized === 'localhost' || normalized.endsWith('.localhost')) {
        return 'loopback';
    }

    if (METADATA_HOSTNAMES.has(normalized)) {
        return 'metadata';
    }

    return getBlockedAddressReason(normalized);
}

export function getBlockedTargetReasonFromUrl(url: string, options: TargetGuardOptions = {}): string | null {
    if (options.allowPrivateTargets) {
        return null;
    }

    const parsed = new URL(url);
    return getBlockedHostnameReason(parsed.hostname);
}

export async function assertSafeCheckTargets(
    targets: Array<{ label: TargetLabel; url: string | null | undefined }>,
    options: CheckTargetValidationOptions = {}
): Promise<void> {
    if (options.allowPrivateTargets) {
        return;
    }

    const lookup = options.lookup ?? dns.lookup;

    for (const target of targets) {
        if (!target.url) {
            continue;
        }

        const parsed = new URL(target.url);
        const blockedHostnameReason = getBlockedHostnameReason(parsed.hostname);
        if (blockedHostnameReason) {
            throw new Error(`${target.label} target is not allowed: ${blockedHostnameReason}`);
        }

        if (net.isIP(parsed.hostname)) {
            continue;
        }

        try {
            const resolved = await lookup(parsed.hostname, { all: true, verbatim: true });
            for (const entry of resolved) {
                const blockedAddressReason = getBlockedAddressReason(entry.address);
                if (blockedAddressReason) {
                    throw new Error(`${target.label} target resolves to a disallowed address: ${entry.address} (${blockedAddressReason})`);
                }
            }
        } catch (error) {
            if (error instanceof Error && error.message.includes('disallowed address')) {
                throw error;
            }
        }
    }
}

export const BLOCKED_TARGET_ERROR_CODE = 'ERR_BLOCKED_TARGET';

/** A check target refused by the SSRF guard. Never retried. */
export class BlockedTargetError extends Error {
    readonly code = BLOCKED_TARGET_ERROR_CODE;
}

/** True for a BlockedTargetError or an error caused by one (axios and
 * follow-redirects wrap the original error in `cause`). */
export function isBlockedTargetError(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current; depth += 1) {
        if ((current as { code?: unknown }).code === BLOCKED_TARGET_ERROR_CODE) {
            return true;
        }
        current = (current as { cause?: unknown }).cause;
    }
    return false;
}

export type GuardedLookup = net.LookupFunction;

type BaseLookup = (
    hostname: string,
    options: LookupOptions & { all: true },
    callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

/**
 * `lookup` for sockets opened by a check (HTTP incl. every redirect hop, TCP,
 * TLS snapshot). It runs at connect time, so a hostname that passed
 * assertSafeCheckTargets cannot be re-pointed at a private address before the
 * connection (DNS rebinding), and a redirect to a name that resolves to a
 * private address is refused. IP-literal hosts never reach a lookup; redirects
 * to them are covered by assertSafeRedirectTarget.
 */
export function createGuardedLookup(baseLookup: BaseLookup = dnsCallback.lookup as BaseLookup): GuardedLookup {
    return (hostname, options, callback) => {
        // Older callers pass a bare family number instead of an options object.
        const raw = options as LookupOptions | number | undefined;
        const normalized: LookupOptions = typeof raw === 'number' ? { family: raw } : { ...(raw ?? {}) };
        const wantAll = normalized.all === true;
        const fail = (err: NodeJS.ErrnoException) => callback(err, wantAll ? [] : '');

        baseLookup(hostname, { ...normalized, all: true }, (err, addresses) => {
            if (err) {
                fail(err);
                return;
            }

            for (const entry of addresses) {
                const reason = getBlockedAddressReason(entry.address);
                if (reason) {
                    fail(new BlockedTargetError(
                        `connection target resolves to a disallowed address: ${entry.address} (${reason})`
                    ));
                    return;
                }
            }

            if (addresses.length === 0) {
                const notFound: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
                notFound.code = 'ENOTFOUND';
                fail(notFound);
                return;
            }

            if (wantAll) {
                callback(null, addresses);
            } else {
                callback(null, addresses[0].address, addresses[0].family);
            }
        });
    };
}

/**
 * axios `beforeRedirect` hook: refuses a redirect whose host is a blocked
 * hostname or IP literal. Names are checked again by the guarded lookup.
 */
export function assertSafeRedirectTarget(options: { hostname?: unknown; host?: unknown }): void {
    const hostname = typeof options.hostname === 'string'
        ? options.hostname
        : typeof options.host === 'string' ? options.host : '';
    const reason = getBlockedHostnameReason(hostname.replace(/^\[|\]$/g, ''));
    if (reason) {
        throw new BlockedTargetError(`redirect target is not allowed: ${reason}`);
    }
}
