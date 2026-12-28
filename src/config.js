import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const production = env.NODE_ENV === 'production';

export const config = {
  port: num(env.PORT, 3000),
  dataDir: path.resolve(env.DATA_DIR || './data'),
  publicDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public'),
  production,
  trustProxy: env.TRUST_PROXY ? env.TRUST_PROXY === 'true' : production,
  allowSignup: env.ALLOW_SIGNUP !== 'false',
  sessionDays: num(env.SESSION_DAYS, 30),
  retentionDays: num(env.RETENTION_DAYS, 90),
  staleSeconds: num(env.STALE_SECONDS, 60),
  maxDevicesPerUser: num(env.MAX_DEVICES, 10),
  thingspeakBase: env.THINGSPEAK_BASE || 'https://api.thingspeak.com',
  thingspeakPollMs: num(env.THINGSPEAK_POLL_MS, 15000),
  demoTickMs: num(env.DEMO_TICK_MS, 3000),
  // Alert thresholds
  thresholds: {
    spo2Warn: 94, spo2Crit: 90,
    hrWarnLow: 50, hrWarnHigh: 120,
    hrCritLow: 40, hrCritHigh: 140,
    gWarn: 3, gCrit: 5, gMax: 6,
  },
};
