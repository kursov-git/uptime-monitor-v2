import type { Prisma } from '@prisma/client';

/** Check definition of a monitor: what an executor needs to run it (agent jobs). */
export const MONITOR_CHECK_SELECT = {
    id: true,
    serviceName: true,
    type: true,
    url: true,
    dnsRecordType: true,
    method: true,
    intervalSeconds: true,
    timeoutSeconds: true,
    expectedStatus: true,
    expectedBody: true,
    requestBody: true,
    bodyAssertionType: true,
    bodyAssertionPath: true,
    headers: true,
    authMethod: true,
    authUrl: true,
    authPayload: true,
    authTokenRegex: true,
    sslExpiryEnabled: true,
    sslExpiryThresholdDays: true,
    updatedAt: true,
} as const satisfies Prisma.MonitorSelect;

/** What the alert pipeline (services/flapping.ts) reads from a monitor. */
export const MONITOR_ALERT_SELECT = {
    id: true,
    name: true,
    url: true,
    sslExpiryEnabled: true,
    sslExpiryThresholdDays: true,
} as const satisfies Prisma.MonitorSelect;
