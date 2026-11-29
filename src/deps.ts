import type { KeyObject } from 'node:crypto';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import type { Config } from './config.js';
import type { Database } from './db/client.js';
import type { AlertSender } from './lib/alerts.js';
import type { TelnyxClient } from './lib/telnyx-client.js';
import type { Logger } from './logger.js';
import type { Metrics } from './metrics.js';

/** Everything a handler needs, passed explicitly. No module-level singletons: tests build their own. */
export interface Deps {
  config: Config;
  pool: pg.Pool;
  db: Database;
  boss: PgBoss;
  telnyx: TelnyxClient;
  alerts: AlertSender;
  metrics: Metrics;
  logger: Logger;
  telnyxPublicKey: KeyObject;
  /** Injectable clock for sweeper/audit tests. */
  now: () => Date;
}
