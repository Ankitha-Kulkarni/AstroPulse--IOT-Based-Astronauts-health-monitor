import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { config as baseConfig } from './config.js';
import { openDb } from './db.js';
import { ApiError, send, readJson, parseCookies, clientIp, serveStatic } from './http.js';
import { hashPassword, verifyPassword, randomToken, sha256, createLimiter } from './security.js';
import { classify, ALERT_KEYS } from './alerts.js';
import { createBus } from './bus.js';
import { createPipeline } from './pipeline.js';
import { createDemo } from './demo.js';
import { createThingSpeakBridge } from './thingspeak.js';

const COOKIE = 'ap_session';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const HOUR = 3600000;

export function createApp(overrides = {}) {
  const config = { ...baseConfig, ...overrides };
  const repo = openDb(overrides.dbFile || path.join(config.dataDir, 'astropulse.db'));
  const bus = createBus();
  const pipeline = createPipeline({ repo, bus, config });
  const demo = createDemo({ repo, bus, pipeline, config });
  const bridge = createThingSpeakBridge({ repo, pipeline, config, fetchImpl: overrides.fetchImpl || fetch });

  const loginLimiter = createLimiter({ windowMs: 15 * 60000, max: 8 });     // per ip+email, failures only
  const loginIpLimiter = createLimiter({ windowMs: 15 * 60000, max: 40 });  // per ip, failures only
  const signupLimiter = createLimiter({ windowMs: HOUR, max: 10 });
  const lastIngest = new Map();
  let dummyHash = null;

  /* ------------------------------ helpers ------------------------------ */
  const userJson = (u) => ({ id: u.id, name: u.name, email: u.email });
  const deviceJson = (d) => ({
    id: d.id, name: d.name, demo: !!d.demo, keyPrefix: d.key_prefix,
    createdAt: d.created_at, lastSeen: d.last_seen,
    thingspeak: d.ts_channel ? {
      channelId: d.ts_channel, hasReadKey: !!d.ts_read_key,
      pulseField: d.ts_pulse, spo2Field: d.ts_spo2, gravityField: d.ts_gravity, status: d.ts_status,
    } : null,
  });

  const isHttps = (req) => config.production || (config.trustProxy && req.headers['x-forwarded-proto'] === 'https');
  function sessionCookie(req, token, maxAgeSec) {
    return `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${isHttps(req) ? '; Secure' : ''}`;
  }

  function text(v, name, { min = 1, max = 100 } = {}) {
    if (typeof v !== 'string') throw new ApiError(400, `${name} is required.`);
    const s = v.trim();
    if (s.length < min) throw new ApiError(400, `${name} is required.`);
    if (s.length > max) throw new ApiError(400, `${name} must be at most ${max} characters.`);
    return s;
  }
  function password(v, name = 'Password') {
    if (typeof v !== 'string' || v.length < 8) throw new ApiError(400, `${name} must be at least 8 characters.`);
    if (v.length > 200) throw new ApiError(400, `${name} is too long.`);
    return v;
  }

  async function startSession(req, res, userId) {
    const token = randomToken();
    const now = Date.now();
    const maxAge = config.sessionDays * 86400;
    repo.createSession(sha256(token), userId, now, now + maxAge * 1000);
    return sessionCookie(req, token, maxAge);
  }

  function currentSession(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return null;
    const hash = sha256(token);
    const s = repo.sessionByHash(hash);
    if (!s) return null;
    if (s.expires_at < Date.now()) { repo.deleteSession(hash); return null; }
    return { hash, user: { id: s.uid, email: s.email, name: s.name } };
  }

  function newDeviceKey() {
    const key = 'ap_' + randomToken(24);
    return { key, hash: sha256(key), prefix: key.slice(0, 9) };
  }

  function parseThingspeak(ts, existing) {
    if (ts === undefined) return null;                      // untouched
    if (ts === null) return { clear: true };
    if (typeof ts !== 'object') throw new ApiError(400, 'Invalid ThingSpeak settings.');
    const channelId = String(ts.channelId ?? '').trim();
    if (!/^\d{1,12}$/.test(channelId)) throw new ApiError(400, 'The ThingSpeak channel ID must be a number.');
    const int = (v, def, lo, hi, label) => {
      const n = v === undefined ? def : Number(v);
      if (!Number.isInteger(n) || n < lo || n > hi) throw new ApiError(400, `${label} must be a field number from ${lo} to ${hi}.`);
      return n;
    };
    const pulse = int(ts.pulseField, 1, 1, 8, 'Pulse field');
    const spo2 = int(ts.spo2Field, 2, 1, 8, 'SpO2 field');
    const grav = int(ts.gravityField, 3, 0, 8, 'Gravity field');
    if (pulse === spo2) throw new ApiError(400, 'Pulse and SpO2 must use different fields.');
    if (grav && (grav === pulse || grav === spo2)) throw new ApiError(400, 'Gravity must use a different field from pulse and SpO2.');
    let readKey = existing?.ts_read_key ?? null;
    if (ts.readKey !== undefined) {
      const k = String(ts.readKey).trim();
      if (!/^[A-Za-z0-9]{0,64}$/.test(k)) throw new ApiError(400, 'The read API key looks wrong.');
      readKey = k || null;
    }
    return { channelId, readKey, pulseField: pulse, spo2Field: spo2, gravityField: grav };
  }

  function ownedDevice(ctx) {
    const id = Number(ctx.params.id);
    const d = Number.isInteger(id) ? repo.deviceOf(id, ctx.user.id) : null;
    if (!d) throw new ApiError(404, 'Suit not found.');
    return d;
  }

  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'suit';
  const csvCell = (v) => {
    const s = String(v ?? '');
    return /^[=+\-@\t\r]/.test(s) || /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };

  function rangeFromQuery(q) {
    const to = Date.now();
    const h = q.get('hours');
    if (!h || h === 'all') return h === 'all' ? { from: 0, to } : { from: to - 24 * HOUR, to };
    const n = Number(h);
    if (!Number.isFinite(n) || n <= 0 || n > 24 * 365) throw new ApiError(400, 'Invalid time range.');
    return { from: to - n * HOUR, to };
  }

  async function csvResponse(res, filename, header, nextRows) {
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    });
    res.write(header + '\n');
    for (;;) {
      const chunk = nextRows();
      if (!chunk) break;
      if (!res.write(chunk)) await once(res, 'drain');
    }
    res.end();
  }

  /* ------------------------------ routes ------------------------------ */
  const routes = [];
  const add = (method, pattern, auth, handler) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:([a-z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, auth, handler });
  };

  add('GET', '/healthz', 'none', () => ({ ok: true }));
  add('GET', '/api/config', 'none', () => ({ thresholds: config.thresholds, staleSeconds: config.staleSeconds, allowSignup: config.allowSignup }));

  // ---- auth
  add('POST', '/api/auth/signup', 'none', async (ctx) => {
    if (!config.allowSignup) throw new ApiError(403, 'Sign up is closed on this site.');
    if (signupLimiter.limited(ctx.ip)) throw new ApiError(429, 'Too many accounts created from this address. Try again later.');
    const name = text(ctx.body.name, 'Name', { max: 80 });
    const email = text(ctx.body.email, 'Email', { max: 254 }).toLowerCase();
    if (!EMAIL_RE.test(email)) throw new ApiError(400, 'Enter a valid email address.');
    const pw = password(ctx.body.password);
    if (repo.userByEmail(email)) throw new ApiError(409, 'An account with this email already exists. Log in instead.');
    signupLimiter.record(ctx.ip);
    const id = repo.createUser(email, name, await hashPassword(pw), Date.now());
    const cookie = await startSession(ctx.req, ctx.res, id);
    ctx.send(201, { user: { id, name, email } }, { 'Set-Cookie': cookie });
  });

  add('POST', '/api/auth/login', 'none', async (ctx) => {
    const email = String(ctx.body.email || '').trim().toLowerCase().slice(0, 254);
    const pw = typeof ctx.body.password === 'string' ? ctx.body.password.slice(0, 200) : '';
    const k1 = `${ctx.ip}|${email}`;
    if (loginLimiter.limited(k1) || loginIpLimiter.limited(ctx.ip)) {
      throw new ApiError(429, 'Too many failed attempts. Wait a few minutes and try again.');
    }
    const user = repo.userByEmail(email);
    dummyHash ??= await hashPassword('astropulse-dummy-password');
    const ok = await verifyPassword(pw, user ? user.pw : dummyHash);
    if (!user || !ok) {
      loginLimiter.record(k1); loginIpLimiter.record(ctx.ip);
      throw new ApiError(401, 'Email or password is incorrect.');
    }
    loginLimiter.clear(k1);
    const cookie = await startSession(ctx.req, ctx.res, user.id);
    ctx.send(200, { user: userJson(user) }, { 'Set-Cookie': cookie });
  });

  add('POST', '/api/auth/logout', 'none', (ctx) => {
    const s = currentSession(ctx.req);
    if (s) repo.deleteSession(s.hash);
    ctx.send(200, { ok: true }, { 'Set-Cookie': sessionCookie(ctx.req, '', 0) });
  });

  add('GET', '/api/auth/me', 'user', (ctx) => ({ user: userJson(ctx.user) }));

  add('POST', '/api/auth/password', 'user', async (ctx) => {
    const full = repo.userById(ctx.user.id);
    if (!(await verifyPassword(String(ctx.body.currentPassword || ''), full.pw))) throw new ApiError(403, 'Your current password is incorrect.');
    const next = password(ctx.body.newPassword, 'New password');
    repo.setPassword(full.id, await hashPassword(next));
    repo.deleteOtherSessions(full.id, ctx.sessionHash);
    return { ok: true };
  });

  add('DELETE', '/api/auth/account', 'user', async (ctx) => {
    const full = repo.userById(ctx.user.id);
    if (!(await verifyPassword(String(ctx.body.password || ''), full.pw))) throw new ApiError(403, 'Your password is incorrect.');
    repo.deleteUser(full.id);
    ctx.send(200, { ok: true }, { 'Set-Cookie': sessionCookie(ctx.req, '', 0) });
  });

  // ---- devices
  add('GET', '/api/devices', 'user', (ctx) => ({ devices: repo.devicesOf(ctx.user.id).map(deviceJson) }));

  add('POST', '/api/devices', 'user', (ctx) => {
    if (repo.deviceCount(ctx.user.id) >= config.maxDevicesPerUser) throw new ApiError(400, `You can add up to ${config.maxDevicesPerUser} suits.`);
    const name = text(ctx.body.name, 'Suit name', { max: 60 });
    const demoFlag = ctx.body.demo === true;
    const ts = demoFlag ? null : parseThingspeak(ctx.body.thingspeak);
    const k = newDeviceKey();
    const id = repo.createDevice(ctx.user.id, name, k.hash, k.prefix, demoFlag, Date.now(), ts && !ts.clear ? ts : null);
    ctx.send(201, { device: deviceJson(repo.deviceOf(id, ctx.user.id)), apiKey: demoFlag ? null : k.key });
  });

  add('PATCH', '/api/devices/:id', 'user', (ctx) => {
    const d = ownedDevice(ctx);
    if (ctx.body.name !== undefined) d.name = text(ctx.body.name, 'Suit name', { max: 60 });
    const ts = d.demo ? null : parseThingspeak(ctx.body.thingspeak, d);
    if (ts?.clear) { d.ts_channel = null; d.ts_read_key = null; d.ts_last_entry = null; }
    else if (ts) {
      if (d.ts_channel !== ts.channelId) d.ts_last_entry = null;
      d.ts_channel = ts.channelId; d.ts_read_key = ts.readKey;
      d.ts_pulse = ts.pulseField; d.ts_spo2 = ts.spo2Field; d.ts_gravity = ts.gravityField;
    }
    repo.updateDevice(d);
    if (ts && !ts.clear) bridge.syncDevice(repo.deviceOf(d.id, ctx.user.id)).catch(() => {});
    return { device: deviceJson(repo.deviceOf(d.id, ctx.user.id)) };
  });

  add('POST', '/api/devices/:id/rotate-key', 'user', (ctx) => {
    const d = ownedDevice(ctx);
    if (d.demo) throw new ApiError(400, 'Demo suits do not use a key.');
    const k = newDeviceKey();
    repo.setDeviceKey(d.id, k.hash, k.prefix);
    return { device: deviceJson(repo.deviceOf(d.id, ctx.user.id)), apiKey: k.key };
  });

  add('DELETE', '/api/devices/:id', 'user', (ctx) => {
    const d = ownedDevice(ctx);
    repo.deleteDevice(d.id);
    demo.forget(d.id);
    lastIngest.delete(d.id);
    return { ok: true };
  });

  // ---- dashboard data
  add('GET', '/api/devices/:id/overview', 'user', (ctx) => {
    const d = ownedDevice(ctx);
    const limit = Math.min(Math.max(parseInt(ctx.query.get('limit') || '60', 10) || 60, 1), 500);
    const readings = repo.recentReadings(d.id, 0, Date.now() + HOUR, limit).map(pipeline.readingJson);
    const s = repo.summary(d.id, Date.now() - 24 * HOUR);
    return {
      device: deviceJson(d),
      readings,
      summary: {
        count: s.n,
        hr: s.n ? { min: s.hrMin, avg: s.hrAvg, max: s.hrMax } : null,
        spo2: s.n ? { min: s.spMin, avg: s.spAvg, max: s.spMax } : null,
        gravity: s.gN ? { avg: s.gAvg, peak: s.gMax, count: s.gN } : null,
      },
      alerts: { active: repo.listActive(d.id).map(pipeline.alertJson), events: repo.events(d.id, 60) },
    };
  });

  add('GET', '/api/devices/:id/history', 'user', (ctx) => {
    const d = ownedDevice(ctx);
    const { from, to } = rangeFromQuery(ctx.query);
    const limit = Math.min(Math.max(parseInt(ctx.query.get('limit') || '500', 10) || 500, 1), 5000);
    return { readings: repo.recentReadings(d.id, from, to, limit).map(pipeline.readingJson) };
  });

  add('GET', '/api/devices/:id/alerts', 'user', (ctx) => {
    const d = ownedDevice(ctx);
    const limit = Math.min(Math.max(parseInt(ctx.query.get('limit') || '100', 10) || 100, 1), 500);
    return { active: repo.listActive(d.id).map(pipeline.alertJson), events: repo.events(d.id, limit) };
  });

  add('POST', '/api/devices/:id/alerts/:key/ack', 'user', (ctx) => {
    const d = ownedDevice(ctx);
    if (!ALERT_KEYS.includes(ctx.params.key)) throw new ApiError(404, 'Unknown alert.');
    repo.ackActive(d.id, ctx.params.key);
    pipeline.publishAlerts(d.id, []);
    return { active: repo.listActive(d.id).map(pipeline.alertJson) };
  });

  add('GET', '/api/devices/:id/stream', 'user', (ctx) => {
    const d = ownedDevice(ctx);
    ctx.res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    ctx.res.write('retry: 3000\n\n');
    bus.subscribe(d.id, ctx.res);
  });

  add('GET', '/api/devices/:id/export.csv', 'user', async (ctx) => {
    const d = ownedDevice(ctx);
    const { from, to } = rangeFromQuery(ctx.query);
    let after = 0;
    const name = `astropulse-${slug(d.name)}-readings-${new Date().toISOString().slice(0, 10)}.csv`;
    await csvResponse(ctx.res, name,
      'timestamp,heart_rate_bpm,spo2_percent,gravity_g,heart_rate_status,spo2_status,gravity_status',
      () => {
        const rows = repo.readingsPage(d.id, from, to, after, 5000);
        if (!rows.length) return null;
        after = rows[rows.length - 1].id;
        return rows.map((r) => {
          const c = classify(config.thresholds, { hr: r.hr, spo2: r.spo2, g: r.g });
          return [new Date(r.ts).toISOString(), r.hr, r.spo2, r.g ?? '', c.hr, c.spo2, c.g ?? ''].map(csvCell).join(',');
        }).join('\n') + '\n';
      });
  });

  add('GET', '/api/devices/:id/alerts.csv', 'user', async (ctx) => {
    const d = ownedDevice(ctx);
    let after = 0;
    const name = `astropulse-${slug(d.name)}-alerts-${new Date().toISOString().slice(0, 10)}.csv`;
    await csvResponse(ctx.res, name, 'timestamp,severity,event,type,message', () => {
      const rows = repo.eventsPage(d.id, after, 5000);
      if (!rows.length) return null;
      after = rows[rows.length - 1].id;
      return rows.map((r) => [new Date(r.ts).toISOString(), r.severity, r.event, r.key, r.message].map(csvCell).join(',')).join('\n') + '\n';
    });
  });

  // ---- device ingest (ESP32 and anything else that can POST JSON)
  add('POST', '/api/ingest', 'device', (ctx) => {
    const d = ctx.device;
    const now = Date.now();
    if (now - (lastIngest.get(d.id) || 0) < 900) throw new ApiError(429, 'Send at most one reading per second.');
    const b = ctx.body;
    const hr = Number(b.heartRate ?? b.hr);
    const spo2 = Number(b.spo2 ?? b.SpO2);
    const gRaw = b.gravity ?? b.g;
    const g = gRaw === undefined || gRaw === null || gRaw === '' ? null : Number(gRaw);
    if (!Number.isFinite(hr) || hr < 20 || hr > 300) throw new ApiError(422, 'heartRate must be a number from 20 to 300.');
    if (!Number.isFinite(spo2) || spo2 < 50 || spo2 > 100) throw new ApiError(422, 'spo2 must be a number from 50 to 100.');
    if (g !== null && (!Number.isFinite(g) || g < 0 || g > 30)) throw new ApiError(422, 'gravity must be a number from 0 to 30 (in g).');
    let ts = now;
    if (b.timestamp !== undefined) {
      const t = typeof b.timestamp === 'number' ? b.timestamp : Date.parse(b.timestamp);
      if (Number.isFinite(t) && t > now - 24 * HOUR && t < now + 5 * 60000) ts = t;
    }
    lastIngest.set(d.id, now);
    pipeline.ingest(d, { ts, hr: Math.round(hr), spo2: Math.round(spo2), g });
    ctx.send(201, { ok: true });
  });

  /* --------------------------- request handling --------------------------- */
  function securityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' https://cdnjs.cloudflare.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src https://fonts.gstatic.com",
      "img-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
    ].join('; '));
    if (config.production) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    const host = (config.trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
    try { return new URL(origin).host === host; } catch { return false; }
  }

  async function handleApi(req, res, url) {
    const matches = routes.filter((r) => r.re.test(url.pathname));
    if (!matches.length) throw new ApiError(404, 'Not found.');
    const route = matches.find((r) => r.method === req.method || (r.method === 'GET' && req.method === 'HEAD'));
    if (!route) { res.setHeader('Allow', matches.map((m) => m.method).join(', ')); throw new ApiError(405, 'Method not allowed.'); }

    const mutating = !['GET', 'HEAD'].includes(req.method);
    if (mutating && route.auth !== 'device' && !sameOrigin(req)) throw new ApiError(403, 'Cross-site request blocked.');

    const m = route.re.exec(url.pathname);
    const params = {};
    route.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });

    const ctx = {
      req, res, params, query: url.searchParams, ip: clientIp(req, config.trustProxy), body: {},
      send: (status, body, headers) => send(res, status, body, headers),
    };

    if (route.auth === 'user') {
      const s = currentSession(req);
      if (!s) throw new ApiError(401, 'Please log in.');
      ctx.user = s.user; ctx.sessionHash = s.hash;
    } else if (route.auth === 'device') {
      const header = String(req.headers['x-device-key'] || '').trim() ||
        String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const device = header ? repo.deviceByKeyHash(sha256(header)) : null;
      if (!device) throw new ApiError(401, 'Missing or invalid device key.');
      ctx.device = device;
    }

    if (mutating) ctx.body = await readJson(req);
    const result = await route.handler(ctx);
    if (result !== undefined && !res.headersSent) send(res, 200, result);
  }

  const server = http.createServer(async (req, res) => {
    securityHeaders(res);
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/healthz' || url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end(); }
      serveStatic(req, res, config.publicDir, url.pathname);
    } catch (e) {
      if (e instanceof ApiError) send(res, e.status, { error: e.message });
      else { console.error('Unhandled error:', e); send(res, 500, { error: 'Something went wrong on the server.' }); }
    }
  });
  server.keepAliveTimeout = 65000;

  let timers = [];
  return {
    server, repo, config, bridge, pipeline,
    start() {
      return new Promise((resolve) => {
        bus.start(); demo.start(); bridge.start();
        const stale = setInterval(() => pipeline.checkStale(), 10000);
        const maint = setInterval(() => { pipeline.prune(); loginLimiter.sweep(); loginIpLimiter.sweep(); signupLimiter.sweep(); }, 6 * HOUR);
        stale.unref(); maint.unref(); timers = [stale, maint];
        pipeline.prune();
        server.listen(config.port, () => resolve(server.address().port));
      });
    },
    async stop() {
      timers.forEach(clearInterval);
      demo.stop(); bridge.stop(); bus.stop();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      repo.close();
    },
  };
}

/* Run directly: node src/server.js */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createApp();
  const port = await app.start();
  console.log(`AstroPulse is running on http://localhost:${port}`);
  const shutdown = async () => { console.log('Shutting down…'); await app.stop(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
