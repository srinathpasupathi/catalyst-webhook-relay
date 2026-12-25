'use strict';

const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');

const EVENTS = 'WebhookEvents';
const ATTEMPTS = 'WebhookAttempts';

module.exports = async function openStore(context) {
  // Admin scope, because a job has no signed-in user.
  const app = await zcAuth.init(context, { scope: 'admin' });
  const db = new Datastore(app);
  const events = db.table(EVENTS);
  const attempts = db.table(ATTEMPTS);
  const select = async (table, sql) => (await db.executeZCQLQuery(sql)).map((row) => row[table]);

  // Everything put into a query below is a number, or a ROWID that came from the Data Store and is checked here.
  const rowId = (value) => {
    if (!/^[1-9]\d{0,18}$/.test(String(value))) throw new Error('Unexpected ROWID');
    return String(value);
  };

  return {
    async dueEvents(now, limit) {
      const rows = await select(EVENTS,
        `SELECT ROWID FROM ${EVENTS} WHERE status = 'pending' AND next_attempt_at <= ${Number(now)} ` +
        `ORDER BY next_attempt_at ASC LIMIT 1, ${Number(limit)}`);
      return rows.map((row) => rowId(row.ROWID));
    },

    async getEvent(id) {
      const [row] = await select(EVENTS,
        'SELECT ROWID, webhook_id, content_type, body, status, attempts, round_start, next_attempt_at, delivered_at ' +
        `FROM ${EVENTS} WHERE ROWID = ${rowId(id)}`);
      return row && {
        ...row,
        attempts: Number(row.attempts),
        round_start: Number(row.round_start),
        next_attempt_at: Number(row.next_attempt_at),
        delivered_at: Number(row.delivered_at) || 0
      };
    },

    updateEvent: (row) => events.updateRow(row),

    async claimAttempt({ id, n, runId, now, leaseMs }) {
      const attemptKey = `${rowId(id)}-${Number(n)}`;
      try {
        const row = await attempts.insertRow({ attempt_key: attemptKey, run_id: runId, claimed_at: now });
        return { state: 'won', claimId: String(row.ROWID) };
      } catch (err) {
        // Taken, or a real failure? Look at the row to find out.
        const [row] = await select(ATTEMPTS,
          `SELECT ROWID, run_id, claimed_at FROM ${ATTEMPTS} WHERE attempt_key = '${attemptKey}'`);
        if (!row) throw err;
        // The insert went through but its reply got lost on the way back.
        if (row.run_id === runId) return { state: 'won', claimId: String(row.ROWID) };
        return { state: Number(row.claimed_at) + leaseMs > now ? 'held' : 'expired' };
      }
    },

    releaseAttempt: (claimId) => attempts.deleteRow(rowId(claimId))
  };
};
