import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';

let app, base, tmp;
const mockFeeds = { feeds: [] };
let mockServer, mockPort;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astropulse-'));
  mockServer = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(mockFeeds));
  });
  await new Promise((r) => mockServer.listen(0, r));
  mockPort = mockServer.address().port;
  app = createApp({ port: 0, dbFile: path.join(tmp, 't.db'), thingspeakBase: `http://127.0.0.1:${mockPort}`, thingspeakPollMs: 3600000, staleSeconds: 60 });
  base = `http://127.0.0.1:${await app.start()}`;
});
after(async () => {
  await app.stop();
  mockServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function client() {
  let cookie = '';
  return async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data, headers: res.headers };
  };
}

test('serves the site with security headers', async () => {
  const r = await client()('GET', '/');
  assert.equal(r.status, 200);
  assert.match(r.data, /AstroPulse/);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await client()('GET', '/../src/server.js')).status, 404);
  assert.equal((await client()('GET', '/healthz')).status, 200);
});

test('signup, session cookie, me, logout, login', async () => {
  const c = client();
  assert.equal((await c('GET', '/api/auth/me')).status, 401);
  const bad = await c('POST', '/api/auth/signup', { name: 'A', email: 'nope', password: 'longenough1' });
  assert.equal(bad.status, 400);
  const short = await c('POST', '/api/auth/signup', { name: 'A', email: 'a@b.co', password: 'short' });
  assert.equal(short.status, 400);

  const up = await c('POST', '/api/auth/signup', { name: 'Ada', email: 'Ada@Example.com', password: 'correct horse' });
  assert.equal(up.status, 201);
  assert.match(up.headers.get('set-cookie'), /HttpOnly/);
  assert.match(up.headers.get('set-cookie'), /SameSite=Lax/);
  assert.equal(up.data.user.email, 'ada@example.com');
  assert.equal((await c('GET', '/api/auth/me')).data.user.name, 'Ada');

  assert.equal((await c('POST', '/api/auth/signup', { name: 'Ada', email: 'ada@example.com', password: 'correct horse' })).status, 409);

  await c('POST', '/api/auth/logout', {});
  assert.equal((await c('GET', '/api/auth/me')).status, 401);
  assert.equal((await c('POST', '/api/auth/login', { email: 'ada@example.com', password: 'wrong password' })).status, 401);
  const ok = await c('POST', '/api/auth/login', { email: 'ada@example.com', password: 'correct horse' });
  assert.equal(ok.status, 200);
  assert.equal((await c('GET', '/api/auth/me')).status, 200);
});

test('login is rate limited after repeated failures', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'Rate', email: 'rate@example.com', password: 'password123' });
  const c2 = client();
  let last;
  for (let i = 0; i < 9; i++) last = await c2('POST', '/api/auth/login', { email: 'rate@example.com', password: 'bad-password' });
  assert.equal(last.status, 429);
  const good = await c2('POST', '/api/auth/login', { email: 'rate@example.com', password: 'password123' });
  assert.equal(good.status, 429);
});

test('blocks cross-site mutating requests', async () => {
  const c = client();
  const r = await c('POST', '/api/auth/login', { email: 'x@y.co', password: 'password123' }, { Origin: 'https://evil.example' });
  assert.equal(r.status, 403);
});

test('devices, ingest, alerts, history, csv, isolation', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'Dev', email: 'dev@example.com', password: 'password123' });
  const created = await c('POST', '/api/devices', { name: 'EVA-1' });
  assert.equal(created.status, 201);
  const { device, apiKey } = created.data;
  assert.match(apiKey, /^ap_/);
  assert.ok(!JSON.stringify((await c('GET', '/api/devices')).data).includes(apiKey), 'key must not be listed again');

  // ingest auth
  const anon = client();
  assert.equal((await anon('POST', '/api/ingest', { heartRate: 70, spo2: 98 })).status, 401);
  assert.equal((await anon('POST', '/api/ingest', { heartRate: 70, spo2: 98 }, { 'X-Device-Key': 'ap_wrong' })).status, 401);
  assert.equal((await anon('POST', '/api/ingest', { heartRate: 5, spo2: 98 }, { 'X-Device-Key': apiKey })).status, 422);
  assert.equal((await anon('POST', '/api/ingest', { heartRate: 72, spo2: 98, gravity: 1.02 }, { 'X-Device-Key': apiKey })).status, 201);
  assert.equal((await anon('POST', '/api/ingest', { heartRate: 72, spo2: 98 }, { 'X-Device-Key': apiKey })).status, 429, 'too fast');

  // critical reading raises alerts
  await new Promise((r) => setTimeout(r, 950));
  assert.equal((await anon('POST', '/api/ingest', { heartRate: 150, spo2: 85, gravity: 5.5 }, { Authorization: `Bearer ${apiKey}` })).status, 201);

  const ov = (await c('GET', `/api/devices/${device.id}/overview`)).data;
  assert.equal(ov.readings.length, 2);
  assert.equal(ov.readings[1].status.hr, 'critical');
  assert.equal(ov.summary.hr.max, 150);
  assert.equal(ov.summary.gravity.peak, 5.5);
  assert.deepEqual(ov.alerts.active.map((a) => a.key).sort(), ['g', 'hr', 'spo2']);
  assert.ok(ov.alerts.active.every((a) => a.severity === 'critical' && !a.acked));

  // ack
  const ack = await c('POST', `/api/devices/${device.id}/alerts/hr/ack`, {});
  assert.equal(ack.data.active.find((a) => a.key === 'hr').acked, true);

  // recovery resolves alerts
  await new Promise((r) => setTimeout(r, 950));
  await anon('POST', '/api/ingest', { heartRate: 70, spo2: 98, gravity: 1 }, { 'X-Device-Key': apiKey });
  const after = (await c('GET', `/api/devices/${device.id}/alerts`)).data;
  assert.equal(after.active.length, 0);
  assert.ok(after.events.some((e) => e.event === 'resolved'));

  // csv
  const csv = await c('GET', `/api/devices/${device.id}/export.csv?hours=24`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-disposition'), /attachment/);
  const lines = csv.data.trim().split('\n');
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^timestamp,heart_rate_bpm/);
  const acsv = await c('GET', `/api/devices/${device.id}/alerts.csv`);
  assert.ok(acsv.data.split('\n').length > 3);

  // another user cannot see it
  const other = client();
  await other('POST', '/api/auth/signup', { name: 'Eve', email: 'eve@example.com', password: 'password123' });
  assert.equal((await other('GET', `/api/devices/${device.id}/overview`)).status, 404);
  assert.equal((await other('DELETE', `/api/devices/${device.id}`, {})).status, 404);
  assert.equal((await other('GET', `/api/devices/${device.id}/export.csv`)).status, 404);

  // rotating the key kills the old one
  const rot = await c('POST', `/api/devices/${device.id}/rotate-key`, {});
  assert.notEqual(rot.data.apiKey, apiKey);
  await new Promise((r) => setTimeout(r, 950));
  assert.equal((await anon('POST', '/api/ingest', { heartRate: 70, spo2: 98 }, { 'X-Device-Key': apiKey })).status, 401);
  assert.equal((await anon('POST', '/api/ingest', { heartRate: 70, spo2: 98 }, { 'X-Device-Key': rot.data.apiKey })).status, 201);
});

test('server-sent events deliver live readings', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'Sse', email: 'sse@example.com', password: 'password123' });
  const { device, apiKey } = (await c('POST', '/api/devices', { name: 'SSE suit' })).data;
  const cookie = (await (async () => { const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'sse@example.com', password: 'password123' }) }); return r.headers.get('set-cookie').split(';')[0]; })());

  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/devices/${device.id}/stream`, { headers: { Cookie: cookie }, signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  await fetch(base + '/api/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Key': apiKey }, body: JSON.stringify({ heartRate: 88, spo2: 96, gravity: 1.1 }) });
  let buf = '';
  const dec = new TextDecoder();
  while (!buf.includes('event: reading')) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); }
  ctrl.abort();
  assert.match(buf, /"heartRate":88/);

  const unauth = await fetch(`${base}/api/devices/${device.id}/stream`);
  assert.equal(unauth.status, 401);
});

test('demo suit streams simulated readings', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'Demo', email: 'demo@example.com', password: 'password123' });
  const { device } = (await c('POST', '/api/devices', { name: 'Demo suit', demo: true })).data;
  assert.equal(device.demo, true);
  assert.equal((await c('GET', `/api/devices/${device.id}/overview`)).status, 200);
});

test('thingspeak bridge imports entries and reports errors', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'TS', email: 'ts@example.com', password: 'password123' });
  assert.equal((await c('POST', '/api/devices', { name: 'x', thingspeak: { channelId: 'abc' } })).status, 400);
  assert.equal((await c('POST', '/api/devices', { name: 'x', thingspeak: { channelId: '123', pulseField: 2, spo2Field: 2 } })).status, 400);
  const { device } = (await c('POST', '/api/devices', { name: 'TS suit', thingspeak: { channelId: '123456', readKey: 'ABCDEF' } })).data;
  assert.equal(device.thingspeak.channelId, '123456');

  const now = Date.now();
  mockFeeds.feeds = [
    { created_at: new Date(now - 30000).toISOString(), entry_id: 1, field1: '70', field2: '97', field3: '1.0' },
    { created_at: new Date(now - 15000).toISOString(), entry_id: 2, field1: '71', field2: '88', field3: '1.0' },
  ];
  await app.bridge.syncAll();
  const ov = (await c('GET', `/api/devices/${device.id}/overview`)).data;
  assert.equal(ov.readings.length, 2);
  assert.equal(ov.device.thingspeak.status, 'OK');
  assert.ok(ov.alerts.active.some((a) => a.key === 'spo2'));

  await app.bridge.syncAll();   // same entries again: no duplicates
  assert.equal((await c('GET', `/api/devices/${device.id}/overview`)).data.readings.length, 2);
});

test('stale alert is raised for a silent suit and cleared on the next reading', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'Stale', email: 'stale@example.com', password: 'password123' });
  const { device, apiKey } = (await c('POST', '/api/devices', { name: 'Quiet' })).data;
  await fetch(base + '/api/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Key': apiKey }, body: JSON.stringify({ heartRate: 70, spo2: 98 }) });
  app.pipeline.checkStale(Date.now() + 120000);
  let a = (await c('GET', `/api/devices/${device.id}/alerts`)).data;
  assert.deepEqual(a.active.map((x) => x.key), ['stale']);
  await new Promise((r) => setTimeout(r, 950));
  await fetch(base + '/api/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Key': apiKey }, body: JSON.stringify({ heartRate: 70, spo2: 98 }) });
  a = (await c('GET', `/api/devices/${device.id}/alerts`)).data;
  assert.equal(a.active.length, 0);
});

test('change password and delete account', async () => {
  const c = client();
  await c('POST', '/api/auth/signup', { name: 'Pw', email: 'pw@example.com', password: 'password123' });
  assert.equal((await c('POST', '/api/auth/password', { currentPassword: 'nope-nope', newPassword: 'newpassword1' })).status, 403);
  assert.equal((await c('POST', '/api/auth/password', { currentPassword: 'password123', newPassword: 'newpassword1' })).status, 200);
  const c2 = client();
  assert.equal((await c2('POST', '/api/auth/login', { email: 'pw@example.com', password: 'newpassword1' })).status, 200);
  assert.equal((await c('DELETE', '/api/auth/account', { password: 'wrong-wrong' })).status, 403);
  assert.equal((await c('DELETE', '/api/auth/account', { password: 'newpassword1' })).status, 200);
  assert.equal((await c2('GET', '/api/auth/me')).status, 401);
});
