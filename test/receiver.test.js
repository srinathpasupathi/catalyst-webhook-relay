'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createHmac } = require('crypto');
const { startFake } = require('./fake-catalyst');
const schema = require('./schema');
const { parseSecrets, verify } = require('../functions/webhook_receiver/verify');
const { sign } = require('../functions/webhook_worker/deliver');
const receiver = require('../functions/webhook_receiver');

const key = Buffer.alloc(32, 7);
const oldKey = Buffer.alloc(32, 8);
const whsec = (k) => 'whsec_' + k.toString('base64');
const ADMIN = 'a'.repeat(40);
let fake, server, base;

before(async () => {
  fake = await startFake(schema);
  server = http.createServer((req, res) => {
    Object.assign(req.headers, fake.catalystHeaders);
    receiver(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { fake.stop(); server.closeAllConnections(); server.close(); });
beforeEach((t) => {
  fake.tables.WebhookEvents = [];
  fake.calls.length = 0;
  fake.before = fake.after = null;
  process.env.WEBHOOK_SECRETS = `${whsec(key)},${whsec(oldKey)}`;
  process.env.ADMIN_TOKEN = ADMIN;
  t.mock.method(console, 'error', () => {});
});

function send({ id = 'msg_1', body = '{"a": 1}', secret = key, age = 0, headers = {}, signedBody = body } = {}) {
  const timestamp = String(Math.floor(Date.now() / 1000) - age);
  return fetch(base + '/', {
    method: 'POST', body,
    headers: {
      'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp,
      'webhook-signature': sign({ id, timestamp, body: Buffer.from(signedBody), secret }), ...headers
    }
  });
}
const admin = (path, options = {}) => fetch(base + path, { ...options, headers: { 'x-admin-token': ADMIN, ...options.headers } });
const rows = () => fake.tables.WebhookEvents;

test('matches the signature example from the Standard Webhooks libraries', () => {
  const [secret] = parseSecrets('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw');
  const body = Buffer.from('{"test": 2432232314}');
  const headers = {
    'webhook-id': 'msg_p5jXN8AQM9LWM0D4loKWxJek', 'webhook-timestamp': '1614265330',
    'webhook-signature': 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='
  };
  assert.equal(verify({ headers, body, secrets: [secret], nowMs: 1614265330000 }).ok, true);
});

test('stores a signed event byte for byte and answers 202', async () => {
  const body = '{"name": "Zoë 😀",  "a":1}\n';
  const res = await send({ body });
  assert.equal(res.status, 202);
  assert.equal(rows().length, 1);
  assert.equal(Buffer.from(rows()[0].body, 'base64').toString(), body);
  assert.equal(rows()[0].status, 'pending');
  assert.equal(fake.calls[0].headers.authorization, 'Zoho-oauthtoken fake-admin-token');
});

test('refuses a changed body, a wrong secret, and missing headers without touching the database', async () => {
  assert.equal((await send({ signedBody: '{"a":1}' })).status, 401); // same JSON, different bytes
  assert.equal((await send({ secret: Buffer.alloc(32, 9) })).status, 401);
  assert.equal((await fetch(base + '/', { method: 'POST', body: '{}' })).status, 401);
  assert.equal(fake.calls.length, 0);
});

test('refuses old and future timestamps even with a valid signature', async () => {
  assert.equal((await send({ age: 301 })).status, 401);
  assert.equal((await send({ age: -310 })).status, 401);
  assert.equal((await send({ id: 'ok', age: 290 })).status, 202);
});

test('accepts the old secret during rotation, and any one of several signatures', async () => {
  assert.equal((await send({ id: 'm1', secret: oldKey })).status, 202);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const good = 'v1,' + createHmac('sha256', key).update(`m2.${timestamp}.x`).digest('base64');
  const res = await send({ id: 'm2', body: 'x', headers: { 'webhook-timestamp': timestamp, 'webhook-signature': `v1a,zzz v1,bad ${good}` } });
  assert.equal(res.status, 202);
});

test('refuses ids with dots or quotes, because a dot makes the signed text ambiguous', async () => {
  assert.equal((await send({ id: 'a.b' })).status, 401);
  assert.equal((await send({ id: "a'b" })).status, 401);
});

test('drops duplicates, also when they arrive together', async () => {
  const statuses = (await Promise.all(Array.from({ length: 8 }, () => send()))).map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 202]);
  assert.equal(rows().length, 1);
});

test('answers 500 when the insert fails for another reason, so the sender tries again', async () => {
  fake.before = (call) => (call.path.endsWith('/row') ? 'drop' : undefined);
  assert.equal((await send()).status, 500);
  fake.before = null;
  assert.equal((await send()).status, 202);
});

test('treats a lost insert reply as stored', async () => {
  fake.after = (call) => (call.path.endsWith('/row') ? 'drop' : undefined);
  assert.equal((await send()).status, 200);
  assert.equal(rows().length, 1);
});

test('takes 7,500 bytes and refuses 7,501', async () => {
  assert.equal((await send({ id: 'big', body: 'x'.repeat(7500) })).status, 202);
  assert.equal((await send({ id: 'bigger', body: 'x'.repeat(7501) })).status, 413);
});

test('refuses everything when the secrets are missing or still the placeholder', async () => {
  for (const value of ['', 'replace-me', 'whsec_c2hvcnQ=']) {
    process.env.WEBHOOK_SECRETS = value;
    assert.equal((await send()).status, 500);
  }
  process.env.ADMIN_TOKEN = 'replace-me';
  assert.equal((await fetch(base + '/dead', { headers: { 'x-admin-token': 'replace-me' } })).status, 500);
  assert.equal(fake.calls.length, 0);
});

test('admin routes need the token', async () => {
  assert.equal((await fetch(base + '/dead')).status, 401);
  assert.equal((await fetch(base + '/dead', { headers: { 'x-admin-token': 'b'.repeat(40) } })).status, 401);
  assert.equal((await fetch(base + '/replay', { method: 'POST', body: '{"id":"1"}' })).status, 401);
  assert.equal(fake.calls.length, 0);
});

test('lists dead events in pages, without their bodies', async () => {
  for (let i = 0; i < 60; i++) await send({ id: `m${i}` });
  rows().slice(5).forEach((row) => Object.assign(row, { status: 'dead', attempts: '8', last_error: 'http_error', last_status: '500' }));
  const first = await (await admin('/dead')).json();
  const second = await (await admin('/dead?after=' + first.next)).json();
  assert.equal(first.events.length, 50);
  assert.equal(second.events.length, 5);
  assert.equal(second.next, null);
  assert.equal(new Set([...first.events, ...second.events].map((e) => e.id)).size, 55);
  assert.equal(first.events[0].body, undefined);
  assert.equal((await admin('/dead?after=1%20OR%201=1')).status, 400);
});

test('replays only dead events, also when people click at the same time or a reply gets lost', async () => {
  await send();
  const row = rows()[0];
  const replay = (id) => admin('/replay', { method: 'POST', body: JSON.stringify({ id }) });
  row.status = 'delivered';
  assert.equal((await replay(row.ROWID)).status, 409);
  assert.equal(row.status, 'delivered');
  row.status = 'dead';
  const statuses = (await Promise.all([replay(row.ROWID), replay(row.ROWID), replay(row.ROWID)])).map((r) => r.status);
  assert.deepEqual(statuses.sort(), [202, 202, 202]);
  assert.equal(row.status, 'pending');
  row.status = 'dead';
  let lost = 0;
  fake.after = (call) => (call.raw.includes('UPDATE') && !lost++ ? 'drop' : undefined);
  assert.equal((await replay(row.ROWID)).status, 202);
  assert.equal(lost, 2); // the SDK sent it twice
  fake.after = null;
  assert.equal((await replay('999')).status, 404);
  assert.equal((await replay('1 OR 1=1')).status, 400);
  assert.equal((await admin('/replay', { method: 'POST', body: 'not json' })).status, 400);
});

test('answers 404 and 405', async () => {
  assert.equal((await fetch(base + '/nope')).status, 404);
  assert.equal((await fetch(base + '/')).status, 405);
});
