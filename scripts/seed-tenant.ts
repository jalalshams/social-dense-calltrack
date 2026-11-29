/**
 * Create (or update) a tenant and its tracking numbers; prints a NEW dashboard token.
 *
 *   npm run seed -- --name "Acme Plumbing" --forward +14255550199 \
 *     --number "+12065550100=Google Ads" --number "+12065550101=Yard Signs" \
 *     [--template "Sorry we missed you at {{business_name}}! ..."] [--template-b "..."] [--ab] \
 *     [--alert https://hooks.example/abc | telegram:<chat_id> | mailto:owner@x.com] [--tz America/Los_Angeles]
 *
 *   npm run seed -- --demo     # the demo tenant the simulator uses
 */
import { parseArgs } from 'node:util';
import { eq } from 'drizzle-orm';
import { createDb, createPool } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { tenants, trackingNumbers } from '../src/db/schema.js';
import { generateToken, hashToken } from '../src/http/auth.js';
import { isE164 } from '../src/lib/phone.js';

export const DEMO = {
  name: 'Demo Plumbing Co',
  forward: '+14255550199',
  numbers: ['+12065550100=Google Ads', '+12065550101=Website', '+12065550102=Yard Signs'],
  template: 'Sorry we missed your call at {{business_name}}! What can we help with? We will call you right back.',
  templateB: 'Hi, this is {{business_name}} — we saw your call and want to help. Reply with what you need and a good time.',
};

const { values } = parseArgs({
  options: {
    name: { type: 'string' },
    forward: { type: 'string' },
    number: { type: 'string', multiple: true },
    template: { type: 'string' },
    'template-b': { type: 'string' },
    ab: { type: 'boolean', default: false },
    alert: { type: 'string' },
    tz: { type: 'string' },
    demo: { type: 'boolean', default: false },
  },
});

const cfg = values.demo
  ? { ...DEMO, templateB: DEMO.templateB, ab: true, alert: values.alert, tz: values.tz }
  : {
      name: values.name,
      forward: values.forward,
      numbers: values.number ?? [],
      template: values.template ?? 'Sorry we missed your call at {{business_name}}! How can we help? We will call you right back.',
      templateB: values['template-b'],
      ab: values.ab,
      alert: values.alert,
      tz: values.tz,
    };

if (!cfg.name || !cfg.forward || cfg.numbers.length === 0) {
  console.error('Usage: --name, --forward (E.164) and at least one --number "+1...=Channel" are required (or --demo).');
  process.exit(1);
}
if (!isE164(cfg.forward)) throw new Error(`--forward must be E.164: ${cfg.forward}`);
const numbers = cfg.numbers.map((n) => {
  const [num, ...label] = n.split('=');
  if (!num || !isE164(num) || label.length === 0) throw new Error(`--number must look like "+12065550100=Google Ads": ${n}`);
  return { e164: num, label: label.join('=').trim() };
});

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required (see .env)');
const pool = createPool(url, 2);
await runMigrations(pool);
const db = createDb(pool);
const token = generateToken();

const [existing] = await db.select().from(tenants).where(eq(tenants.name, cfg.name)).limit(1);
const values_ = {
  name: cfg.name,
  forwardingNumber: cfg.forward,
  smsTemplateA: cfg.template,
  smsTemplateB: cfg.templateB ?? null,
  activeAbTest: Boolean(cfg.ab && cfg.templateB),
  alertWebhookUrl: cfg.alert ?? null,
  dashboardTokenHash: hashToken(token),
  ...(cfg.tz ? { timezone: cfg.tz } : {}),
};
const [tenant] = existing
  ? await db.update(tenants).set(values_).where(eq(tenants.id, existing.id)).returning()
  : await db.insert(tenants).values(values_).returning();

for (const n of numbers) {
  await db
    .insert(trackingNumbers)
    .values({ tenantId: tenant!.id, e164Number: n.e164, channelLabel: n.label })
    .onConflictDoUpdate({ target: trackingNumbers.e164Number, set: { tenantId: tenant!.id, channelLabel: n.label, active: true } });
}
await pool.end();

console.log(`\n✓ Tenant "${tenant!.name}" ${existing ? 'updated' : 'created'}  id=${tenant!.id}`);
for (const n of numbers) console.log(`  • ${n.e164}  →  ${n.label}`);
console.log(`\nDashboard token (shown once — store it in the password manager):\n  ${token}`);
console.log(`Open: http://localhost:${process.env.APP_PORT ?? 3100}/dashboard  (username: anything, password: the token)\n`);
