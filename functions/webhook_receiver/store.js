'use strict';

const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');

const EVENTS = 'WebhookEvents';

module.exports = async function openStore(req) {
  // Admin scope, because the sender is another system and not a signed-in Catalyst user.
  // Always pass the app to the service class, so calls run with the scope you chose.
  const app = await zcAuth.init(req, { scope: 'admin' });
  const db = new Datastore(app);
  const events = db.table(EVENTS);
  const select = async (sql) => (await db.executeZCQLQuery(sql)).map((row) => row[EVENTS]);

  return {
    insertEvent: (row) => events.insertRow(row),

    // eventKey is a sha256 in hex. id and after are checked as digits in routes.js.
    async eventExists(eventKey) {
      return (await select(`SELECT ROWID FROM ${EVENTS} WHERE event_key = '${eventKey}'`)).length > 0;
    },
    async eventStatus(id) {
      const [row] = await select(`SELECT status FROM ${EVENTS} WHERE ROWID = ${id}`);
      return row && row.status;
    },
    // Returns whether the UPDATE gave a row back. A conditional UPDATE is not a lock, and nothing here
    // relies on it as one: the worker checks delivered_at and claims the attempt before it sends anything.
    // The worker already reset the other columns when it gave up, so status is the only one to change.
    async revive(id) {
      return (await select(`UPDATE ${EVENTS} SET status = 'pending' WHERE ROWID = ${id} AND status = 'dead'`)).length === 1;
    },
    async deadEvents(after, limit) {
      const rows = await select(
        `SELECT ROWID, webhook_id, attempts, last_status, last_error, received_at FROM ${EVENTS} ` +
        `WHERE status = 'dead' AND ROWID > ${after} ORDER BY ROWID ASC LIMIT 1, ${limit}`);
      return rows.map((row) => ({
        id: String(row.ROWID),
        webhook_id: row.webhook_id,
        attempts: Number(row.attempts),
        last_status: Number(row.last_status) || null,
        last_error: row.last_error || null,
        received_at: new Date(Number(row.received_at)).toISOString()
      }));
    }
  };
};
