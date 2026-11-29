import type { Dispatcher } from 'undici';
import type { Config } from './config.js';
import { createDb, createPool } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import type { Deps } from './deps.js';
import { AlertSender } from './lib/alerts.js';
import { TelnyxClient } from './lib/telnyx-client.js';
import { importTelnyxPublicKey } from './lib/telnyx-signature.js';
import { createLogger, type Logger } from './logger.js';
import { createMetrics } from './metrics.js';
import { createBoss } from './queue/queues.js';

export interface BootstrapOptions {
  dispatcher?: Dispatcher;
  logger?: Logger;
  bossSchema?: string;
  now?: () => Date;
  defaultMetrics?: boolean;
}

/** Wires dependencies. Does not start workers or listen: callers decide (server vs tests vs scripts). */
export async function createDeps(config: Config, opts: BootstrapOptions = {}): Promise<Deps> {
  const logger = opts.logger ?? createLogger(config.LOG_LEVEL);
  const pool = createPool(config.DATABASE_URL, config.DATABASE_POOL_MAX);
  pool.on('error', (err) => logger.error({ err: { message: err.message } }, 'idle postgres client error'));

  if (config.RUN_MIGRATIONS_ON_BOOT) await runMigrations(pool);

  const boss = createBoss(config.DATABASE_URL, opts.bossSchema);
  boss.on('error', (err) => logger.error({ err: { message: err.message } }, 'pg-boss error'));
  await boss.start();

  return {
    config,
    pool,
    db: createDb(pool),
    boss,
    logger,
    metrics: createMetrics({ defaultMetrics: opts.defaultMetrics ?? true }),
    telnyxPublicKey: importTelnyxPublicKey(config.TELNYX_PUBLIC_KEY),
    telnyx: new TelnyxClient({
      apiKey: config.TELNYX_API_KEY,
      baseUrl: config.TELNYX_API_BASE_URL,
      messagingProfileId: config.TELNYX_MESSAGING_PROFILE_ID,
      dryRun: config.TELNYX_DRY_RUN,
      dispatcher: opts.dispatcher,
      logger,
    }),
    alerts: new AlertSender({
      telegramBotToken: config.TELEGRAM_BOT_TOKEN,
      smtpUrl: config.SMTP_URL,
      emailFrom: config.ALERT_EMAIL_FROM,
      dispatcher: opts.dispatcher,
    }),
    now: opts.now ?? (() => new Date()),
  };
}
