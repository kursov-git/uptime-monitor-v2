-- CreateTable
CREATE TABLE "Monitor" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "serviceName" TEXT,
    "type" TEXT NOT NULL DEFAULT 'HTTP',
    "url" TEXT NOT NULL,
    "dnsRecordType" TEXT NOT NULL DEFAULT 'A',
    "method" TEXT NOT NULL DEFAULT 'GET',
    "intervalSeconds" REAL NOT NULL DEFAULT 60,
    "timeoutSeconds" INTEGER NOT NULL DEFAULT 30,
    "expectedStatus" INTEGER NOT NULL DEFAULT 200,
    "expectedBody" TEXT,
    "requestBody" TEXT,
    "bodyAssertionType" TEXT NOT NULL DEFAULT 'AUTO',
    "bodyAssertionPath" TEXT,
    "headers" TEXT,
    "authMethod" TEXT NOT NULL DEFAULT 'NONE',
    "authUrl" TEXT,
    "authPayload" TEXT,
    "authTokenRegex" TEXT,
    "sslExpiryEnabled" BOOLEAN NOT NULL DEFAULT false,
    "sslExpiryThresholdDays" INTEGER NOT NULL DEFAULT 14,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isPublic" BOOLEAN NOT NULL DEFAULT false,
    "agentId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Monitor_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "CheckResult" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "monitorId" TEXT NOT NULL,
    "agentId" TEXT,
    "resultIdempotencyKey" TEXT,
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "isUp" BOOLEAN NOT NULL,
    "responseTimeMs" INTEGER NOT NULL,
    "statusCode" INTEGER,
    "error" TEXT,
    "sslExpiresAt" DATETIME,
    "sslDaysRemaining" INTEGER,
    "sslIssuer" TEXT,
    "sslSubject" TEXT,
    CONSTRAINT "CheckResult_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CheckResult_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Agent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'ONLINE',
    "agentVersion" TEXT,
    "heartbeatIntervalSec" INTEGER NOT NULL DEFAULT 30,
    "offlineAfterSec" INTEGER NOT NULL DEFAULT 90,
    "lastSeen" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenIp" TEXT,
    "lastSeenCountry" TEXT,
    "lastSeenCity" TEXT,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "username" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'VIEWER',
    "sessionVersion" INTEGER NOT NULL DEFAULT 0,
    "failedLoginAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "ApiKey" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "key" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" DATETIME,
    CONSTRAINT "ApiKey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "action" TEXT NOT NULL,
    "details" TEXT,
    "userId" TEXT,
    "ipAddress" TEXT,
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AuditLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NotificationSettings" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "appBaseUrl" TEXT,
    "telegramEnabled" BOOLEAN NOT NULL DEFAULT false,
    "telegramBotToken" TEXT,
    "telegramChatId" TEXT,
    "zulipEnabled" BOOLEAN NOT NULL DEFAULT false,
    "zulipBotEmail" TEXT,
    "zulipApiKey" TEXT,
    "zulipServerUrl" TEXT,
    "zulipStream" TEXT,
    "zulipTopic" TEXT,
    "flappingFailCount" INTEGER NOT NULL DEFAULT 3,
    "flappingIntervalSec" INTEGER NOT NULL DEFAULT 300,
    "retentionDays" INTEGER NOT NULL DEFAULT 30,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "MonitorNotificationOverride" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "monitorId" TEXT NOT NULL,
    "telegramEnabled" BOOLEAN,
    "telegramChatId" TEXT,
    "zulipEnabled" BOOLEAN,
    "zulipStream" TEXT,
    "zulipTopic" TEXT,
    "flappingFailCount" INTEGER,
    "flappingIntervalSec" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "MonitorNotificationOverride_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NotificationHistory" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "monitorId" TEXT,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "timestamp" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "MonitorAlertState" (
    "monitorId" TEXT NOT NULL PRIMARY KEY,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "firstFailureAt" DATETIME,
    "notified" BOOLEAN NOT NULL DEFAULT false,
    "lastNotifiedAt" DATETIME,
    "lastError" TEXT,
    "sslWarningActive" BOOLEAN NOT NULL DEFAULT false,
    "sslLastNotifiedAt" DATETIME,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "MonitorAlertState_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "NotificationOutbox" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "channel" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "monitorId" TEXT,
    "eventType" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" DATETIME
);

-- CreateIndex
CREATE INDEX "Monitor_agentId_isActive_idx" ON "Monitor"("agentId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "CheckResult_resultIdempotencyKey_key" ON "CheckResult"("resultIdempotencyKey");

-- CreateIndex
CREATE INDEX "CheckResult_monitorId_timestamp_idx" ON "CheckResult"("monitorId", "timestamp" DESC);

-- CreateIndex
CREATE INDEX "CheckResult_agentId_timestamp_idx" ON "CheckResult"("agentId", "timestamp" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "Agent_tokenHash_key" ON "Agent"("tokenHash");

-- CreateIndex
CREATE INDEX "Agent_status_lastSeen_idx" ON "Agent"("status", "lastSeen");

-- CreateIndex
CREATE UNIQUE INDEX "User_username_key" ON "User"("username");

-- CreateIndex
CREATE UNIQUE INDEX "ApiKey_key_key" ON "ApiKey"("key");

-- CreateIndex
CREATE UNIQUE INDEX "ApiKey_userId_key" ON "ApiKey"("userId");

-- CreateIndex
CREATE INDEX "AuditLog_userId_timestamp_idx" ON "AuditLog"("userId", "timestamp" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "MonitorNotificationOverride_monitorId_key" ON "MonitorNotificationOverride"("monitorId");

-- CreateIndex
CREATE INDEX "NotificationHistory_monitorId_timestamp_idx" ON "NotificationHistory"("monitorId", "timestamp" DESC);

-- CreateIndex
CREATE INDEX "NotificationOutbox_channel_status_createdAt_idx" ON "NotificationOutbox"("channel", "status", "createdAt");

-- CreateIndex
CREATE INDEX "NotificationOutbox_status_completedAt_idx" ON "NotificationOutbox"("status", "completedAt");

