-- PI-33: alert state moves from process memory to the DB; notifications go
-- through an outbox. Additive only (new tables): the production schema has
-- columns that earlier migrations never recorded, so existing tables are not
-- rebuilt here.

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
CREATE INDEX "NotificationOutbox_channel_status_createdAt_idx" ON "NotificationOutbox"("channel", "status", "createdAt");

-- CreateIndex
CREATE INDEX "NotificationOutbox_status_completedAt_idx" ON "NotificationOutbox"("status", "completedAt");
