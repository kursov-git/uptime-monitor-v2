// The one notification service: channel resolution, the outbox, delivery to
// Telegram/Zulip and NotificationHistory. Producers (flapping, agent online,
// agent offline) only enqueue inside their own DB transaction; the `notifier`
// runtime role delivers. Flow: docs/architecture/system-overview.md,
// "Notification flow".
import { Prisma, PrismaClient } from '@prisma/client';
import { decrypt } from '../lib/crypto';
import { logger } from '../lib/logger';
import { TelegramConfig, TelegramNotifier } from './telegram';
import { ZulipConfig, ZulipNotifier } from './zulip';
import { htmlToNotifierText } from './notificationMessages';

const deliveryLogger = logger.child({ component: 'notification-delivery' });

export const NOTIFICATION_CHANNELS = ['TELEGRAM', 'ZULIP'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const NOTIFICATION_EVENT_TYPES = [
    'MONITOR_DOWN',
    'MONITOR_RECOVERED',
    'SSL_EXPIRING',
    'SSL_RECOVERED',
    'AGENT_OFFLINE',
    'AGENT_ONLINE',
] as const;
export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];

/** MONITOR: per-monitor overrides apply. SYSTEM: global settings only. */
export type NotificationScope = 'MONITOR' | 'SYSTEM';

export type OutboxStatus = 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED';

// Used when stream/topic are empty; the settings UI shows them as placeholders.
const ZULIP_STREAM_DEFAULT = 'alerts';
const ZULIP_TOPIC_DEFAULT = 'uptime-monitor';

export const DELIVERY_MAX_ATTEMPTS = 6;
const DELIVERY_BACKOFF_BASE_MS = 15_000;
const DELIVERY_BACKOFF_MAX_MS = 10 * 60_000;
/** A notification older than this is dropped as FAILED instead of being sent late. */
export const DELIVERY_MAX_AGE_MS = 24 * 60 * 60_000;
const DELIVERY_BATCH_PER_CHANNEL = 50;
const DEFAULT_DELIVERY_INTERVAL_MS = 2_000;
const COMPLETED_ROW_TTL_MS = 7 * 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;

type Db = PrismaClient | Prisma.TransactionClient;

export interface ChannelConfigs {
    telegram: TelegramConfig | null;
    zulip: ZulipConfig | null;
}

export interface SendResult {
    success: boolean;
    error?: string;
}

/**
 * Enabled channels with complete configuration for a scope. Secrets are
 * decrypted only when `withSecrets` is set (delivery); enqueue needs only to
 * know which channels are on.
 */
export async function resolveChannelConfigs(
    db: Db,
    scope: NotificationScope,
    monitorId: string | null,
    withSecrets: boolean,
): Promise<ChannelConfigs> {
    const [global, override] = await Promise.all([
        db.notificationSettings.findFirst(),
        scope === 'MONITOR' && monitorId
            ? db.monitorNotificationOverride.findUnique({ where: { monitorId } })
            : Promise.resolve(null),
    ]);

    if (!global && !override) {
        return { telegram: null, zulip: null };
    }

    const reveal = (ciphertext: string) => (withSecrets ? decrypt(ciphertext) : '');

    const telegramEnabled = override?.telegramEnabled ?? global?.telegramEnabled ?? false;
    const telegramChatId = override?.telegramChatId ?? global?.telegramChatId ?? '';
    const telegram = telegramEnabled && global?.telegramBotToken && telegramChatId
        ? { botToken: reveal(global.telegramBotToken), chatId: telegramChatId }
        : null;

    const zulipEnabled = override?.zulipEnabled ?? global?.zulipEnabled ?? false;
    const zulipStream = override?.zulipStream || global?.zulipStream || ZULIP_STREAM_DEFAULT;
    const zulipTopic = override?.zulipTopic || global?.zulipTopic || ZULIP_TOPIC_DEFAULT;
    const zulip = zulipEnabled && global?.zulipBotEmail && global?.zulipApiKey && global?.zulipServerUrl
        ? {
            botEmail: global.zulipBotEmail,
            apiKey: reveal(global.zulipApiKey),
            serverUrl: global.zulipServerUrl,
            stream: zulipStream,
            topic: zulipTopic,
        }
        : null;

    return { telegram, zulip };
}

export function enabledChannels(configs: ChannelConfigs): NotificationChannel[] {
    const channels: NotificationChannel[] = [];
    if (configs.telegram) channels.push('TELEGRAM');
    if (configs.zulip) channels.push('ZULIP');
    return channels;
}

export interface NotificationEvent {
    scope: NotificationScope;
    monitorId: string | null;
    eventType: NotificationEventType;
    /** HTML message; Zulip receives its plain-text rendering. */
    message: string;
}

/**
 * Queue an event for every enabled channel. Call it with the transaction
 * client of the state change that produced the event, so both commit together.
 * Returns the number of rows queued (0 when no channel is enabled).
 */
export async function enqueueNotification(db: Db, event: NotificationEvent): Promise<number> {
    const channels = enabledChannels(await resolveChannelConfigs(db, event.scope, event.monitorId, false));
    for (const channel of channels) {
        await db.notificationOutbox.create({
            data: {
                channel,
                scope: event.scope,
                monitorId: event.monitorId,
                eventType: event.eventType,
                message: event.message,
            },
        });
    }
    return channels.length;
}

const telegramNotifier = new TelegramNotifier();
const zulipNotifier = new ZulipNotifier();

/**
 * The only place that calls a notifier. `retries` is the notifier's own
 * in-call retry count; outbox delivery passes 1 and retries across ticks.
 */
export async function sendToChannel(
    channel: 'TELEGRAM',
    config: TelegramConfig,
    htmlMessage: string,
    retries?: number,
): Promise<SendResult>;
export async function sendToChannel(
    channel: 'ZULIP',
    config: ZulipConfig,
    htmlMessage: string,
    retries?: number,
): Promise<SendResult>;
export async function sendToChannel(
    channel: NotificationChannel,
    config: TelegramConfig | ZulipConfig,
    htmlMessage: string,
    retries = 1,
): Promise<SendResult> {
    if (channel === 'TELEGRAM') {
        return telegramNotifier.send(config as TelegramConfig, htmlMessage, retries);
    }
    return zulipNotifier.send(config as ZulipConfig, htmlToNotifierText(htmlMessage), retries);
}

export async function recordNotificationHistory(
    db: Db,
    entry: { monitorId: string | null; channel: NotificationChannel; result: SendResult },
): Promise<void> {
    await db.notificationHistory.create({
        data: {
            monitorId: entry.monitorId,
            channel: entry.channel,
            status: entry.result.success ? 'SUCCESS' : 'FAILED',
            error: entry.result.error || null,
        },
    });
}

export function deliveryBackoffMs(attempts: number): number {
    return Math.min(DELIVERY_BACKOFF_BASE_MS * 2 ** Math.max(attempts - 1, 0), DELIVERY_BACKOFF_MAX_MS);
}

type OutboxRow = Prisma.NotificationOutboxGetPayload<Record<string, never>>;

/**
 * Delivers the outbox. Per channel, rows go strictly in creation order: a row
 * waiting for its retry holds back the rows behind it, so a recovery never
 * arrives before its DOWN. Delivery is at-least-once: a crash between the
 * send and the status update resends that row after restart.
 *
 * Run exactly one instance per database (the `notifier` role, or `all`).
 */
export class NotificationDeliveryService {
    private timer: NodeJS.Timeout | null = null;
    private ticking = false;
    private lastRunAt: string | null = null;
    private lastDurationMs: number | null = null;
    private lastSentCount = 0;
    private lastFailedCount = 0;
    private pendingCount = 0;
    private lastError: string | null = null;
    private lastPrunedAt = 0;

    constructor(private readonly prisma: PrismaClient) {}

    start(intervalMs = DEFAULT_DELIVERY_INTERVAL_MS) {
        if (this.timer) return;
        this.timer = setInterval(() => {
            this.tick().catch((err) => {
                deliveryLogger.error({ err }, 'Notification delivery tick error');
            });
        }, intervalMs);
    }

    stop() {
        if (!this.timer) return;
        clearInterval(this.timer);
        this.timer = null;
    }

    getStatus() {
        return {
            running: this.timer !== null,
            lastRunAt: this.lastRunAt,
            lastDurationMs: this.lastDurationMs,
            lastSentCount: this.lastSentCount,
            lastFailedCount: this.lastFailedCount,
            pendingCount: this.pendingCount,
            lastError: this.lastError,
        };
    }

    /** One delivery pass. Returns the number of rows that reached a final status. */
    async tick(now = new Date()): Promise<number> {
        if (this.ticking) return 0;
        this.ticking = true;
        const startedAt = Date.now();
        let sent = 0;
        let failed = 0;
        try {
            for (const channel of NOTIFICATION_CHANNELS) {
                for (let i = 0; i < DELIVERY_BATCH_PER_CHANNEL; i++) {
                    const row = await this.prisma.notificationOutbox.findFirst({
                        where: { channel, status: 'PENDING' },
                        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                    });
                    if (!row) break;
                    if (row.nextAttemptAt.getTime() > now.getTime()
                        && now.getTime() - row.createdAt.getTime() < DELIVERY_MAX_AGE_MS) {
                        break;
                    }

                    const outcome = await this.deliver(row, now);
                    if (outcome === 'SENT') sent += 1;
                    if (outcome === 'FAILED') failed += 1;
                    if (outcome === 'RETRY') break;
                }
            }

            if (now.getTime() - this.lastPrunedAt >= PRUNE_EVERY_MS) {
                await this.prisma.notificationOutbox.deleteMany({
                    where: {
                        status: { in: ['SENT', 'FAILED', 'SKIPPED'] },
                        completedAt: { lt: new Date(now.getTime() - COMPLETED_ROW_TTL_MS) },
                    },
                });
                this.lastPrunedAt = now.getTime();
            }

            this.pendingCount = await this.prisma.notificationOutbox.count({ where: { status: 'PENDING' } });
            this.lastError = null;
            return sent + failed;
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err);
            throw err;
        } finally {
            this.lastRunAt = new Date().toISOString();
            this.lastDurationMs = Date.now() - startedAt;
            this.lastSentCount = sent;
            this.lastFailedCount = failed;
            this.ticking = false;
        }
    }

    private async deliver(row: OutboxRow, now: Date): Promise<'SENT' | 'FAILED' | 'SKIPPED' | 'RETRY'> {
        const channel = row.channel as NotificationChannel;

        if (now.getTime() - row.createdAt.getTime() >= DELIVERY_MAX_AGE_MS) {
            const result = { success: false, error: `Not delivered within ${DELIVERY_MAX_AGE_MS / 3_600_000}h: ${row.lastError ?? 'delivery did not run'}` };
            await this.complete(row, 'FAILED', now, result.error);
            await recordNotificationHistory(this.prisma, { monitorId: row.monitorId, channel, result });
            return 'FAILED';
        }

        const configs = await resolveChannelConfigs(this.prisma, row.scope as NotificationScope, row.monitorId, true);
        const result = channel === 'TELEGRAM'
            ? configs.telegram && await sendToChannel('TELEGRAM', configs.telegram, row.message, 1)
            : configs.zulip && await sendToChannel('ZULIP', configs.zulip, row.message, 1);

        if (!result) {
            // Channel switched off or unconfigured after the event was queued.
            await this.complete(row, 'SKIPPED', now, 'channel disabled before delivery');
            return 'SKIPPED';
        }

        const attempts = row.attempts + 1;
        if (result.success) {
            await this.complete(row, 'SENT', now, null, attempts);
            await recordNotificationHistory(this.prisma, { monitorId: row.monitorId, channel, result });
            return 'SENT';
        }

        if (attempts >= DELIVERY_MAX_ATTEMPTS) {
            await this.complete(row, 'FAILED', now, result.error ?? 'unknown error', attempts);
            await recordNotificationHistory(this.prisma, { monitorId: row.monitorId, channel, result });
            deliveryLogger.error({ outboxId: row.id, channel, eventType: row.eventType, attempts, error: result.error }, 'Notification delivery gave up');
            return 'FAILED';
        }

        const delayMs = deliveryBackoffMs(attempts);
        await this.prisma.notificationOutbox.update({
            where: { id: row.id },
            data: {
                attempts,
                lastError: result.error ?? 'unknown error',
                nextAttemptAt: new Date(now.getTime() + delayMs),
            },
        });
        deliveryLogger.warn({ outboxId: row.id, channel, eventType: row.eventType, attempts, delayMs, error: result.error }, 'Notification delivery failed, will retry');
        return 'RETRY';
    }

    private async complete(row: OutboxRow, status: OutboxStatus, now: Date, error: string | null, attempts = row.attempts) {
        await this.prisma.notificationOutbox.update({
            where: { id: row.id },
            data: { status, attempts, lastError: error, completedAt: now },
        });
    }
}
