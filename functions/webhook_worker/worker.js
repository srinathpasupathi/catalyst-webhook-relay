'use strict';

// An attempt older than this belongs to a worker that died. It must be much longer than the delivery timeout.
const LEASE_MS = 2 * 60 * 1000;
const BATCH = 100;
const PARALLEL = 5;
// Do not start a delivery with less time than this left in the function.
const RESERVE_MS = 30 * 1000;

const MINUTE = 60 * 1000;
const MAX_DELAY = 6 * 60 * MINUTE;

// 1, 2, 4, 8... minutes, up to 6 hours, less up to half at random so that retries spread out.
function backoff(tries, random = Math.random) {
  const delay = Math.min(MINUTE * 2 ** (tries - 1), MAX_DELAY);
  return Math.round(delay * (0.5 + random() / 2));
}

function parseMaxAttempts(value) {
  const n = Number(value === undefined || value === '' ? 8 : value);
  if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error('MAX_ATTEMPTS must be a whole number from 1 to 20');
  return n;
}

// A dead event is left ready for a replay, which then only has to change the status. attempts keeps counting up,
// because each attempt number can be used once. round_start is where the next set of tries begins.
const deadEvent = (id, n, now) => ({ ROWID: id, status: 'dead', attempts: n, round_start: n, next_attempt_at: now });

const isDue = (event, now) => event && event.status === 'pending' && !event.delivered_at && event.next_attempt_at <= now;

// Takes the next free attempt number for this event, or returns null if there is nothing to do.
// Two workers can both see the event, but the unique attempt_key lets only one of them insert a given number.
async function claim({ id, store, runId, now, maxAttempts }) {
  const seen = await store.getEvent(id);
  if (seen && seen.status === 'pending' && seen.delivered_at) {
    // A replay that overlapped with another one wrote its status late. delivered_at is only set by a delivery and never
    // cleared, so put the status right and send nothing.
    await store.updateEvent({ ROWID: id, status: 'delivered' });
    return null;
  }
  if (!isDue(seen, now())) return null;

  for (let n = seen.attempts + 1; ; n++) {
    if (n - seen.round_start > maxAttempts) {
      // Every try in this round is used up, and the last ones were cut off before they could record a result.
      await store.updateEvent({ ...deadEvent(id, n - 1, now()), last_error: 'worker_stopped' });
      return { dead: true };
    }
    const result = await store.claimAttempt({ id, n, runId, now: now(), leaseMs: LEASE_MS });
    if (result.state === 'held') return null;
    if (result.state === 'expired') continue;

    // Someone may have finished this event between the read above and the claim. Look again before sending.
    const event = await store.getEvent(id);
    if (!isDue(event, now()) || event.attempts >= n) {
      await store.releaseAttempt(result.claimId);
      return null;
    }
    await store.updateEvent({ ROWID: id, attempts: n, next_attempt_at: now() + LEASE_MS });
    return { event, n };
  }
}

async function processEvent(deps, id) {
  const { store, deliver, now, maxAttempts, random } = deps;
  const claimed = await claim({ ...deps, id });
  if (!claimed) return 'skipped';
  if (claimed.dead) return 'dead';

  const { event, n } = claimed;
  const { status, error } = await deliver({
    id: event.webhook_id, contentType: event.content_type, body: Buffer.from(event.body || '', 'base64'), nowMs: now()
  });

  if (!error) {
    await store.updateEvent({ ROWID: id, status: 'delivered', delivered_at: now(), last_status: status, last_error: 'none' });
    return 'delivered';
  }

  // If this worker was frozen for longer than the lease, another one has taken over. Leave its result alone.
  const latest = await store.getEvent(id);
  if (!latest || latest.status !== 'pending' || latest.attempts !== n) return 'skipped';

  const tries = n - event.round_start;
  // 410 Gone is the target saying it never wants this again.
  const dead = tries >= maxAttempts || status === 410;
  await store.updateEvent({
    ...(dead ? deadEvent(id, n, now()) : { ROWID: id, next_attempt_at: now() + backoff(tries, random) }),
    last_status: status,
    last_error: error
  });
  return dead ? 'dead' : 'failed';
}

async function run(deps) {
  const counts = { delivered: 0, failed: 0, dead: 0, skipped: 0, errors: 0 };
  const queue = await deps.store.dueEvents(deps.now(), BATCH);
  const loop = async () => {
    while (queue.length && deps.remainingMs() > RESERVE_MS) {
      const id = queue.shift();
      try {
        counts[await processEvent(deps, id)]++;
      } catch (err) {
        // One bad row must not stop the rest. The lease runs out and a later run picks it up again.
        counts.errors++;
        deps.log('Could not process event', id, err && err.code, err && err.message);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, loop));
  return counts;
}

module.exports = { run, backoff, parseMaxAttempts, LEASE_MS };
