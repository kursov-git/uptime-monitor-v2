export type Role = 'ADMIN' | 'VIEWER';
export const CURRENT_AGENT_VERSION = '1.1.0';
// Allowed values of string columns (SQLite has no enums; see AGENTS.md).
// The server validates input against these lists. The client build cannot
// import values from this CommonJS package, only the types below.
export const MONITOR_TYPES = ['HTTP', 'TCP', 'DNS'] as const;
export const DNS_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS'] as const;
export const BODY_ASSERTION_TYPES = [
    'NONE',
    'AUTO',
    'CONTAINS',
    'REGEX',
    'JSON_PATH_EQUALS',
    'JSON_PATH_CONTAINS',
] as const;
export const AUTH_METHODS = ['NONE', 'BASIC', 'FORM_LOGIN', 'CSRF_FORM_LOGIN'] as const;
/** Methods the checker sends as-is (SUPPORTED_HTTP_METHODS in packages/checker). */
export const HTTP_METHODS = ['GET', 'DELETE', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'PURGE', 'LINK', 'UNLINK'] as const;
/** Monitor interval bounds in whole seconds (Monitor.intervalSeconds). */
export const MONITOR_INTERVAL_MIN_SECONDS = 1;
export const MONITOR_INTERVAL_MAX_SECONDS = 86400;

export type MonitorType = (typeof MONITOR_TYPES)[number];
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];
export type BodyAssertionType = (typeof BODY_ASSERTION_TYPES)[number];
export type AuthMethod = (typeof AUTH_METHODS)[number];

export interface SslCheckSnapshot {
    expiresAt: string | null;
    daysRemaining: number | null;
    issuer: string | null;
    subject: string | null;
}

export interface User {
    id: string;
    username: string;
    role: Role;
    createdAt: string;
    apiKey?: {
        id: string;
        key: string;
        createdAt: string;
        revokedAt: string | null;
    } | null;
}

export interface CheckResult {
    id: string;
    monitorId: string;
    timestamp: string;
    isUp: boolean;
    responseTimeMs: number;
    statusCode: number | null;
    error: string | null;
    sslExpiresAt?: string | null;
    sslDaysRemaining?: number | null;
    sslIssuer?: string | null;
    sslSubject?: string | null;
    /** Executor that produced the result (null: legacy builtin worker). */
    agentId?: string | null;
    /**
     * Monitor-level availability at this result for a monitor with several
     * executors (down only when every live executor failed); null otherwise.
     */
    isUpOverall?: boolean | null;
}

export interface MonitorExecutorRef {
    id: string;
    name: string;
}

export interface Monitor {
    id: string;
    name: string;
    serviceName: string | null;
    type: MonitorType;
    url: string;
    dnsRecordType: DnsRecordType;
    agentId?: string | null;
    agentName?: string | null;
    /** Executors besides the primary one; the monitor is DOWN only when it fails from all. */
    extraAgents?: MonitorExecutorRef[];
    method: string;
    intervalSeconds: number;
    timeoutSeconds: number;
    expectedStatus: number;
    expectedBody: string | null;
    requestBody: string | null;
    bodyAssertionType: BodyAssertionType;
    bodyAssertionPath: string | null;
    headers: string | null;

    authMethod: string;
    authUrl: string | null;
    /** Credentials are never returned; only whether some are saved. */
    hasAuthPayload: boolean;
    authTokenRegex: string | null;
    sslExpiryEnabled?: boolean;
    sslExpiryThresholdDays?: number;

    isActive: boolean;
    isPublic: boolean;
    createdAt: string;
    updatedAt: string;
    lastCheck: CheckResult | null;
    flappingState?: {
        isFlapping: boolean;
        consecutiveFailures: number;
        firstFailureTime: string | null;
        lastError: string | null;
    } | null;
}

export interface MonitorFormData {
    name: string;
    serviceName: string;
    type: MonitorType;
    url: string;
    dnsRecordType: DnsRecordType;
    agentId?: string | null;
    extraAgentIds?: string[];
    method: string;
    intervalSeconds: number;
    timeoutSeconds: number;
    expectedStatus: number;
    expectedBody: string;
    requestBody: string;
    bodyAssertionType: BodyAssertionType;
    bodyAssertionPath: string;
    headers: string;

    authMethod: string;
    authUrl: string;
    /** Omitted on update: the server keeps the saved (encrypted) credentials. */
    authPayload?: string;
    authTokenRegex: string;
    sslExpiryEnabled?: boolean;
    sslExpiryThresholdDays?: number;
}

export interface Agent {
    id: string;
    name: string;
    status: 'ONLINE' | 'OFFLINE' | string;
    agentVersion: string | null;
    heartbeatIntervalSec: number;
    offlineAfterSec: number;
    lastSeen: string;
    lastSeenIp: string | null;
    /** Declared by the operator, e.g. "Москва, Россия". */
    location: string | null;
    /** Hosting provider, declared by the operator. */
    provider: string | null;
    revokedAt: string | null;
    createdAt: string;
    updatedAt: string;
    _count?: {
        monitors: number;
    };
}

export interface AuditLogEntry {
    id: string;
    action: string;
    details: string | null;
    userId: string | null;
    user: { username: string } | null;
    ipAddress: string | null;
    timestamp: string;
}

export interface NotificationSettings {
    appBaseUrl: string | null;
    telegramBotToken: string;
    telegramChatId: string;
    telegramEnabled: boolean;
    zulipApiKey: string;
    zulipBotEmail: string;
    zulipServerUrl: string;
    zulipStream: string;
    zulipTopic: string;
    zulipEnabled: boolean;
    flappingFailCount: number;
    flappingIntervalSec: number;
    retentionDays: number;
}

export interface StatsResponse {
    results: CheckResult[];
    total: number;
    limit: number;
    offset: number;
    overallUptimePercent: string;
    overallAvgResponseMs: number;
}

export interface PublicStatusMonitor {
    id: string;
    name: string;
    serviceName: string | null;
    type: MonitorType;
    url: string;
    dnsRecordType: DnsRecordType;
    method: string;
    isActive: boolean;
    status: 'up' | 'down' | 'paused' | 'unknown';
    lastCheck: CheckResult | null;
    uptimePercent24h: string;
    history24h: PublicStatusBucket[];
}

export interface PublicStatusBucket {
    timestamp: string;
    totalChecks: number;
    upChecks: number;
    uptimePercent: number | null;
    avgResponseTimeMs: number | null;
}

export interface PublicStatusDrilldownFailure {
    timestamp: string;
    responseTimeMs: number;
    statusCode: number | null;
    error: string | null;
}

export interface PublicStatusDrilldownResponse {
    monitorId: string;
    monitorName: string;
    windowStart: string;
    windowEnd: string;
    bucketSizeMinutes: number;
    totalChecks: number;
    upChecks: number;
    uptimePercent: number | null;
    history: PublicStatusBucket[];
    failures: PublicStatusDrilldownFailure[];
}

export interface PublicStatusResponse {
    generatedAt: string;
    monitorCount: number;
    summary: {
        up: number;
        down: number;
        paused: number;
        unknown: number;
    };
    history24h: PublicStatusBucket[];
    monitors: PublicStatusMonitor[];
}

export interface NotificationHistoryEntry {
    id: string;
    monitorId: string | null;
    channel: string;
    status: 'SUCCESS' | 'FAILED';
    error: string | null;
    timestamp: string;
}
