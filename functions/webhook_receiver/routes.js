'use strict';

const { parseSecrets, sameText, sha256, verify } = require('./verify');

// The body is stored as base64 in a Text column, which holds 10,000 characters. 7,500 bytes fill it exactly.
const MAX_BODY_BYTES = 7500;
const PAGE = 50;
const ROWID = /^[1-9]\d{0,18}$/;

const answer = (status, body) => ({ status, body });

async function receive({ headers, body, env, store, nowMs }) {
  const check = verify({ headers, body, secrets: parseSecrets(env.WEBHOOK_SECRETS), nowMs });
  if (!check.ok) return answer(401, { error: 'invalid_signature' });

  // The key is hex, so it is safe in a query and does not depend on how a unique column treats upper and lower case.
  const eventKey = sha256(check.id).toString('hex');
  const contentType = headers['content-type'];
  const db = await store();
  try {
    await db.insertEvent({
      event_key: eventKey,
      webhook_id: check.id,
      content_type: typeof contentType === 'string' && /^[\x20-\x7e]{1,255}$/.test(contentType) ? contentType : 'application/octet-stream',
      body: body.toString('base64'),
      status: 'pending',
      attempts: 0,
      round_start: 0,
      next_attempt_at: nowMs,
      received_at: nowMs
    });
  } catch (err) {
    // The insert fails for a duplicate, but also for an outage. Only call it a duplicate if the row is really there.
    // If it is not, the error goes up, the sender gets a 500, and it sends the event again.
    if (!(await db.eventExists(eventKey))) throw err;
    return answer(200, { status: 'duplicate' });
  }
  return answer(202, { status: 'accepted' });
}

async function listDead({ query, store }) {
  const after = query.get('after') || '0';
  if (after !== '0' && !ROWID.test(after)) return answer(400, { error: 'bad_after' });
  const events = await (await store()).deadEvents(after, PAGE);
  return answer(200, { events, next: events.length === PAGE ? events[PAGE - 1].id : null });
}

async function replay({ body, store }) {
  let id;
  try { id = JSON.parse(body.toString('utf8')).id; } catch { /* handled below */ }
  if (typeof id !== 'string' || !ROWID.test(id)) return answer(400, { error: 'bad_id' });
  const db = await store();
  if (await db.revive(id)) return answer(202, { status: 'queued' });
  const status = await db.eventStatus(id);
  if (!status) return answer(404, { error: 'not_found' });
  // Pending means someone else just replayed it, or this UPDATE worked but its reply got lost and the SDK sent it again.
  // Either way it is queued.
  if (status === 'pending') return answer(202, { status: 'queued' });
  return answer(409, { error: 'not_dead', status });
}

function isAdmin(headers, env) {
  const token = env.ADMIN_TOKEN;
  if (typeof token !== 'string' || token.length < 32) throw new Error('ADMIN_TOKEN must be at least 32 characters');
  return typeof headers['x-admin-token'] === 'string' && sameText(headers['x-admin-token'], token);
}

// store is a function, so the database is only opened after the caller has proved who it is.
async function handle({ method, url, headers, body, env, store, nowMs }) {
  const { pathname, searchParams } = new URL(url, 'http://localhost');
  const input = { headers, body, env, store, nowMs, query: searchParams };
  const route = {
    '/': ['POST', receive],
    '/dead': ['GET', listDead, true],
    '/replay': ['POST', replay, true]
  }[pathname];
  if (!route) return answer(404, { error: 'not_found' });
  const [allowed, run, admin] = route;
  if (method !== allowed) return answer(405, { error: 'method_not_allowed' });
  if (admin && !isAdmin(headers, env)) return answer(401, { error: 'unauthorized' });
  return run(input);
}

module.exports = { handle, MAX_BODY_BYTES };
