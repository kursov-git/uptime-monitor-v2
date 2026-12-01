import axios from 'axios';
import type { AxiosError, AxiosInstance } from 'axios';
import axiosRetry from 'axios-retry';
import { wrapper } from 'axios-cookiejar-support';
import { CookieJar } from 'tough-cookie';
import {
    assertSafeRedirectTarget,
    createGuardedLookup,
    isBlockedTargetError,
    type GuardedLookup,
} from './targetGuards';

/**
 * Responses larger than this fail the check instead of exhausting memory on
 * the control plane or a small agent host. Same cap as the Rust agent
 * (`MAX_RESPONSE_BYTES` in apps/agent-rs/src/checker/http.rs).
 */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

const RETRY_CONFIG = {
    retries: 3,
    retryDelay: (retryCount: number) => retryCount * 1000,
    retryCondition: (error: AxiosError) => {
        if (isBlockedTargetError(error)) {
            return false;
        }
        return axiosRetry.isNetworkOrIdempotentRequestError(error) ||
            error.code === 'EAI_AGAIN' ||
            (error.message && error.message.includes('EAI_AGAIN')) ||
            error.code === 'ECONNRESET';
    }
};

export interface CheckHttpClientOptions {
    allowPrivateTargets?: boolean;
    /** Test hook: resolver behind the guarded lookup. */
    baseLookup?: Parameters<typeof createGuardedLookup>[0];
}

/**
 * One axios client per check: own cookie jar, retries, response size cap
 * and, unless private targets are allowed, the SSRF guard on every
 * connection and redirect hop.
 */
export function createCheckHttpClient(options: CheckHttpClientOptions = {}): AxiosInstance {
    const guard = options.allowPrivateTargets
        ? {}
        : {
            lookup: createGuardedLookup(options.baseLookup) as GuardedLookup,
            beforeRedirect: assertSafeRedirectTarget,
        };

    const client = wrapper(axios.create({
        jar: new CookieJar(),
        validateStatus: () => true,
        maxContentLength: MAX_RESPONSE_BYTES,
        ...guard,
    } as Parameters<typeof axios.create>[0]));

    axiosRetry(client, RETRY_CONFIG);
    return client;
}
