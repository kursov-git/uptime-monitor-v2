-- Operator-declared agent location and provider; IP geolocation removed
-- (geoip-lite placed every rented VPS range in the wrong country).
-- Plain ALTER TABLE instead of Prisma's table redefinition: Agent is
-- referenced by Monitor, CheckResult, MonitorExtraAgent and MonitorAgentState.
ALTER TABLE "Agent" ADD COLUMN "location" TEXT;
ALTER TABLE "Agent" ADD COLUMN "provider" TEXT;
ALTER TABLE "Agent" DROP COLUMN "lastSeenCountry";
ALTER TABLE "Agent" DROP COLUMN "lastSeenCity";
