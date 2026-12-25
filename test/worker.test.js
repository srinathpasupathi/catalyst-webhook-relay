'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startFake } = require('./fake-catalyst');
const schema = require('./schema');
const { isPublicAddress, makeLookup } = require('../functions/webhook_worker/address');
const { makeDeliver, parseSecret, parseTarget } = require('../functions/webhook_worker/deliver');
const { backoff, LEASE_MS, parseMaxAttempts, run } = require('../functions/webhook_worker/worker');
const openStore = require('../functions/webhook_worker/store');
const openReceiverStore = require('../functions/webhook_receiver/store');
const job = require('../functions/webhook_worker');
const { verify } = require('../functions/webhook_receiver/verify');

const START = 1790000000000;
const SECRET = 'whsec_' + Buffer.alloc(32, 5).toString('base64');
let fake, target, respond, hits, clock, store;

before(async () => {
  fake = await startFake(schema);
  target = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    hits.push({ headers: req.headers, body: Buffer.concat(chunks), url: req.url });
    respond(req, res);
  });
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
});
after(() => { fake.stop(); target.closeAllConnections(); target.close(); });
beforeEach(async () => {
  fake.tables.WebhookEvents = [];
  fake.tables.WebhookAttempts = [];
  fake.before = fake.after = fake.duringUpdate = null;
  hits = [];
  clock = START;
  respond = (req, res) => res.end('ok');
  store = await openStore({ catalystHeaders: fake.catalystHeaders });
});

let rowId = 100;
function addEvent(fields = {}) {
  const id = String(rowId++);
  const row = {
    ROWID: id, event_key: id, webhook_id: `msg_${id}`, content_type: 'application/json',
    body: Buffer.from('{"n": 1}').toString('base64'), status: 'pending', attempts: '0', round_start: '0',
    next_attempt_at: String(START), received_at: String(START), ...fields
  };
  fake.tables.WebhookEvents.push(row);
  return row;
}

// Real HTTP to the local target. Only the https and public-address checks are swapped out.
const localDeliver = (options = {}) => makeDeliver({
  target: new URL(`http://localhost:${target.address().port}/hook?x=1`), secret: parseSecret(SECRET),
  request: http.request, isAllowed: () => true, ...options
});
let runs = 0;
const start = (options = {}) => run({
  store, deliver: localDeliver(), maxAttempts: 3, runId: `run-${runs++}`, now: () => clock,
  remainingMs: () => 600000, random: () => 1, log: () => {}, ...options
});

test('delivers the same bytes with the same id, and a signature the receiver accepts', async () => {
  const row = addEvent();
  assert.equal((await start()).delivered, 1);
  assert.equal(row.status, 'delivered');
  assert.equal(hits[0].body.toString(), '{"n": 1}');
  assert.equal(hits[0].url, '/hook?x=1');
  assert.equal(hits[0].headers['webhook-id'], row.webhook_id);
  assert.equal(verify({ headers: hits[0].headers, body: hits[0].body, secrets: [parseSecret(SECRET)], nowMs: START }).ok, true);
  await start();
  assert.equal(hits.length, 1);
});

test('waits longer after each failure, then puts the event on the dead list', async () => {
  const row = addEvent();
  respond = (req, res) => { res.statusCode = 503; res.end(); };
  for (const minutes of [1, 2]) {
    await start();
    assert.equal(row.status, 'pending');
    assert.equal(Number(row.next_attempt_at), clock + minutes * 60000);
    clock = Number(row.next_attempt_at) - 1;
    assert.equal((await start()).failed, 0); // not due yet
    clock += 1;
  }
  assert.equal((await start()).dead, 1);
  assert.equal(row.status, 'dead');
  assert.equal(row.last_status, '503');
  assert.equal(hits.length, 3);
  // What the replay route does:
  row.status = 'pending';
  assert.equal((await start()).failed, 1); // a new set of tries, so one more failure is not the end
  clock = Number(row.next_attempt_at);
  respond = (req, res) => res.end();
  assert.equal((await start()).delivered, 1);
  assert.equal(row.attempts, '5');
});

test('410 Gone goes straight to the dead list', async () => {
  const row = addEvent();
  respond = (req, res) => { res.statusCode = 410; res.end(); };
  await start();
  assert.equal(row.status, 'dead');
});

test('does not follow redirects', async () => {
  addEvent();
  respond = (req, res) => { res.writeHead(302, { location: '/other' }); res.end(); };
  assert.equal((await start()).failed, 1);
  assert.equal(hits.length, 1);
});

test('overlapping workers deliver each event once', async () => {
  const all = Array.from({ length: 20 }, () => addEvent());
  respond = (req, res) => setTimeout(() => res.end(), 20);
  const results = await Promise.all([start(), start(), start(), start()]);
  assert.equal(hits.length, 20);
  assert.equal(results.reduce((sum, r) => sum + r.delivered, 0), 20);
  assert.equal(results.reduce((sum, r) => sum + r.errors, 0), 0);
  assert.ok(all.every((row) => row.status === 'delivered' && row.attempts === '1'));
});

test('a worker that dies after claiming is replaced once its lease is over', async () => {
  const row = addEvent();
  // It claimed attempt 1 and stopped before writing anything else.
  await store.claimAttempt({ id: row.ROWID, n: 1, runId: 'dead-worker', now: START, leaseMs: LEASE_MS });
  assert.equal((await start()).skipped, 1);
  assert.equal(hits.length, 0);
  clock = START + LEASE_MS;
  assert.equal((await start()).delivered, 1);
  assert.equal(row.attempts, '2');
});

test('a result that cannot be saved leads to a second delivery with the same id', async () => {
  const row = addEvent();
  fake.before = (call) => (call.raw.includes('"delivered"') ? 'drop' : undefined);
  assert.equal((await start()).errors, 1);
  fake.before = null;
  assert.equal((await start()).delivered, 0); // still leased
  clock += LEASE_MS;
  assert.equal((await start()).delivered, 1);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].headers['webhook-id'], hits[1].headers['webhook-id']);
  assert.equal(row.status, 'delivered');
});

test('attempts that were cut off count, so an event cannot loop for ever', async () => {
  const row = addEvent();
  const cutOff = () => { throw new Error('killed'); };
  for (let i = 0; i < 3; i++) { await start({ deliver: cutOff }); clock += LEASE_MS; }
  assert.equal((await start()).dead, 1);
  assert.equal(row.last_error, 'worker_stopped');
  assert.equal(hits.length, 0);
});

test('a frozen worker does not overwrite the result of the one that replaced it', async () => {
  const row = addEvent();
  const deliver = async () => {
    clock += LEASE_MS; // frozen here for the whole lease
    assert.equal((await start()).delivered, 1);
    return { status: 500, error: 'http_error' };
  };
  assert.equal((await start({ deliver })).skipped, 1);
  assert.equal(row.status, 'delivered');
});

test('a frozen worker leaves a newer failed attempt alone too', async () => {
  const row = addEvent();
  respond = (req, res) => { res.statusCode = 500; res.end(); };
  const deliver = async () => {
    clock += LEASE_MS;
    await start();
    return { status: 410, error: 'http_error' };
  };
  await start({ deliver });
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts, '2');
});

test('a worker that read the event too early gives its claim back', async () => {
  const row = addEvent();
  const stale = await store.getEvent(row.ROWID);
  await start();
  clock += LEASE_MS;
  let reads = 0;
  const late = { ...store, dueEvents: async () => [row.ROWID], getEvent: (id) => (reads++ ? store.getEvent(id) : stale) };
  assert.equal((await start({ store: late })).skipped, 1);
  assert.equal(hits.length, 1);
  assert.deepEqual(fake.tables.WebhookAttempts.map((a) => a.attempt_key), [`${row.ROWID}-1`]);
});

test('a claim that fails as a duplicate of itself is recognised as our own', async () => {
  addEvent();
  let lost = 0;
  fake.after = (call) => (call.method === 'POST' && call.path.includes('WebhookAttempts') && !lost++ ? 'drop' : undefined);
  assert.equal((await start()).delivered, 1);
  assert.equal(lost, 2); // the SDK sent it twice
  assert.equal(hits.length, 1);
});

test('one broken event does not stop the others', async () => {
  const bad = addEvent();
  addEvent();
  fake.before = (call) => (call.method === 'POST' && call.raw.includes(`${bad.ROWID}-1`) ? 'drop' : undefined);
  const counts = await start();
  assert.equal(counts.errors, 1);
  assert.equal(counts.delivered, 1);
});

test('stops starting deliveries when the function is nearly out of time', async () => {
  addEvent();
  await start({ remainingMs: () => 29000 });
  assert.equal(hits.length, 0);
});

test('a late replay does not send a delivered event again', async () => {
  const row = addEvent({ status: 'dead', attempts: '3', round_start: '3' });
  const { revive } = await openReceiverStore({ headers: fake.catalystHeaders });
  // The first replay finds the dead event, then stalls before it writes.
  let release, stalled;
  const isStalled = new Promise((resolve) => { stalled = resolve; });
  fake.duringUpdate = () => { fake.duringUpdate = null; stalled(); return new Promise((resolve) => { release = resolve; }); };
  const late = revive(row.ROWID);
  await isStalled;
  assert.equal(await revive(row.ROWID), true);
  assert.equal((await start()).delivered, 1);
  release();
  assert.equal(await late, true); // both replays were told that they changed the row
  assert.equal(row.status, 'pending');
  clock += LEASE_MS; // when a worker would pick it up again
  await start();
  assert.equal(hits.length, 1);
  assert.equal(row.status, 'delivered');
});

test('20 replays at once start one round', async () => {
  const row = addEvent({ status: 'dead', attempts: '3', round_start: '3' });
  const { revive } = await openReceiverStore({ headers: fake.catalystHeaders });
  const won = await Promise.all(Array.from({ length: 20 }, () => revive(row.ROWID)));
  assert.ok(won.filter(Boolean).length > 1); // the UPDATE does not pick one winner
  await Promise.all(Array.from({ length: 5 }, () => start()));
  assert.equal(hits.length, 1);
  assert.equal(row.attempts, '4');
});

test('times out a target that never answers', async () => {
  const row = addEvent();
  respond = () => {};
  await start({ deliver: localDeliver({ timeoutMs: 50 }) });
  assert.equal(row.last_error, 'timeout');
});

test('blocks private and special addresses', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'nonsense']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '172.32.0.1', '2606:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test('refuses a host name if any of its addresses is private', async () => {
  const dns = (host, options, callback) => callback(null, [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }]);
  for (const all of [true, false]) {
    const err = await new Promise((resolve) => makeLookup(undefined, dns)('evil.example', { all }, resolve));
    assert.equal(err.code, 'BLOCKED_ADDRESS');
  }
});

test('nothing is sent to a private target, by name or by address', async () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]', '0x7f.1', '2130706433']) {
    const url = new URL(`http://${host}:${target.address().port}/`);
    const result = await localDeliver({ target: url, isAllowed: isPublicAddress })({ id: 'm', contentType: 'a/b', body: Buffer.from('x'), nowMs: START });
    assert.deepEqual(result, { status: 0, error: 'blocked_address' }, host);
  }
  assert.equal(hits.length, 0);
});

test('checks its settings', () => {
  for (const url of ['http://example.com', 'https://user:pass@example.com', 'file:///etc/passwd', '', undefined]) {
    assert.throws(() => parseTarget(url));
  }
  assert.throws(() => parseSecret('replace-me'));
  for (const n of ['0', '1.5', 'x', '21']) assert.throws(() => parseMaxAttempts(n));
  assert.equal(parseMaxAttempts(undefined), 8);
});

test('backoff stays between half and all of the delay, with a cap', () => {
  assert.equal(backoff(1, () => 0), 30000);
  assert.equal(backoff(4, () => 1), 8 * 60000);
  assert.equal(backoff(20, () => 1), 6 * 3600000);
});

test('the job function runs with a job context and reports how it ended', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const runJob = async (env, time = '600000') => {
    Object.assign(process.env, { TARGET_URL: 'https://localhost/', TARGET_SECRET: SECRET, MAX_ATTEMPTS: '', ...env });
    const ended = [];
    await job({}, {
      catalystHeaders: fake.catalystHeaders, getRemainingExecutionTimeMs: () => time,
      closeWithSuccess: () => ended.push('success'), closeWithFailure: () => ended.push('failure')
    });
    return ended;
  };
  const row = addEvent();
  assert.deepEqual(await runJob({ TARGET_URL: 'http://localhost/' }), ['failure']);
  assert.deepEqual(await runJob({ TARGET_SECRET: 'replace-me' }), ['failure']);
  assert.deepEqual(await runJob({}, 'unknown'), ['failure']);
  assert.equal(row.attempts, '0');
  assert.deepEqual(await runJob({}), ['success']);
  assert.equal(row.attempts, '1');
  assert.equal(row.last_error, 'blocked_address');
});
