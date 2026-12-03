-- AlterTable
ALTER TABLE "CheckResult" ADD COLUMN "isUpOverall" BOOLEAN;

-- CreateTable
CREATE TABLE "MonitorExtraAgent" (
    "monitorId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("monitorId", "agentId"),
    CONSTRAINT "MonitorExtraAgent_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "MonitorExtraAgent_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MonitorAgentState" (
    "monitorId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "lastIsUp" BOOLEAN NOT NULL,
    "lastResultAt" DATETIME NOT NULL,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "firstFailureAt" DATETIME,
    "lastError" TEXT,
    "updatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("monitorId", "agentId"),
    CONSTRAINT "MonitorAgentState_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "MonitorAgentState_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "MonitorExtraAgent_agentId_idx" ON "MonitorExtraAgent"("agentId");
