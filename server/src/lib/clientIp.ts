/** Client address as stored on the agent: IPv4-mapped IPv6 unwrapped, empty as null. */
export function normalizeClientIp(rawIp: string | null | undefined): string | null {
    const trimmed = rawIp?.trim();
    if (!trimmed) {
        return null;
    }
    return trimmed.startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed;
}
