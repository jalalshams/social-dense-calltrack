/**
 * Local-dev bootstrap: creates .env from .env.example (if missing) and fills in
 *   - a fresh Ed25519 keypair: TELNYX_PUBLIC_KEY (the app verifies with it) and
 *     SIMULATOR_PRIVATE_KEY (scripts/simulate-webhooks.ts signs with it)
 *   - random ADMIN_TOKEN and METRICS_TOKEN (+ observability/prometheus/metrics_token)
 * NEVER use these keys in production: there TELNYX_PUBLIC_KEY comes from the Telnyx portal.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const force = process.argv.includes('--force');
if (!existsSync('.env')) copyFileSync('.env.example', '.env');
let env = readFileSync('.env', 'utf8');

const set = (key: string, value: string, overwrite: boolean) => {
  const re = new RegExp(`^${key}=.*$`, 'm');
  const current = re.exec(env)?.[0]?.split('=').slice(1).join('=') ?? '';
  if (current && !overwrite) return false;
  env = re.test(env) ? env.replace(re, `${key}=${value}`) : `${env.trimEnd()}\n${key}=${value}\n`;
  return true;
};

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');

const hasKey = /^TELNYX_PUBLIC_KEY=.+$/m.test(env) && /^SIMULATOR_PRIVATE_KEY=.+$/m.test(env);
if (!hasKey || force) {
  set('TELNYX_PUBLIC_KEY', pub, true);
  set('SIMULATOR_PRIVATE_KEY', priv, true);
  console.log('✓ generated dev Ed25519 keypair');
} else {
  console.log('• keypair already present (use --force to rotate)');
}
if (set('ADMIN_TOKEN', `adm_${randomBytes(18).toString('base64url')}`, force)) console.log('✓ ADMIN_TOKEN');
if (set('METRICS_TOKEN', `met_${randomBytes(18).toString('base64url')}`, force)) console.log('✓ METRICS_TOKEN');
writeFileSync('.env', env);

const metricsToken = /^METRICS_TOKEN=(.+)$/m.exec(env)?.[1] ?? '';
writeFileSync('observability/prometheus/metrics_token', metricsToken);
console.log('✓ .env and observability/prometheus/metrics_token written');
