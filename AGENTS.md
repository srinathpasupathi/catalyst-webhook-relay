# Notes for coding agents

Catalyst by Zoho is an agent-ready, full-stack cloud. This example uses only some of its services. Before you add a feature, look at the [list of services](https://github.com/srinathpasupathi/catalyst-examples/blob/main/guides/what-is-catalyst-by-zoho.md) and pick the one that fits.

Webhook relay on Catalyst by Zoho. Two Node.js functions (stack `node24`), two Data Store tables, one cron.

## Layout

- `functions/webhook_receiver`: Advanced I/O function. `index.js` reads the raw body, `verify.js` checks signatures, `routes.js` has the routes, `store.js` has all SDK calls.
- `functions/webhook_worker`: job function. `worker.js` has the rules for attempts and retries, `deliver.js` sends, `address.js` refuses private addresses, `store.js` has all SDK calls.
- `test/fake-catalyst.js`: a fake Data Store. The tests run the real SDK against it. `test/schema.js` lists the columns.

## Commands

- `npm ci` and `npm test` in the root. Use Node 22 or later.
- `npm ci --prefix functions/webhook_receiver` and the same for `webhook_worker` before a deploy.
- `npm run send -- URL/` sends one signed test event.
- `catalyst deploy --only functions:webhook_receiver,functions:webhook_worker`. Ask the user first.

## Catalyst rules this code relies on

- Use `@zcatalyst/*` 1.x, not `zcatalyst-sdk-node`. On Node 20 an unpinned install silently gives 0.0.4.
- Advanced I/O: `await zcAuth.init(req, { scope: 'admin' })`. Job: `await zcAuth.init(context, { scope: 'admin' })`. Always give the scope, and pass the app to `new Datastore(app)`.
- A job function ends with `context.closeWithSuccess()` or `context.closeWithFailure()`.
- A conditional UPDATE is not a lock; use an insert into a unique column.
- The SDK can send a write again after a connection error, so `DUPLICATE_VALUE` can mean our own row. Read `run_id`.
- ZCQL returns rows as `{ TableName: {...} }`, numbers as strings, at most 300 rows by default, and `LIMIT` counts from 1.
- ROWID is too large for a JavaScript number. Keep it as text.
- SDK errors can be plain objects. Log only `code` and `message`: other fields can hold request headers.
- In `catalyst.json` the key for the functions folder is `source`.

## Do not change

- Do not parse the body before the signature is checked. The signature covers the raw bytes.
- Do not answer 2xx for an event that was not stored. The sender must be able to repeat it.
- Do not call an insert error a duplicate without reading the row.
- Keep `attempt_key` and `event_key` as unique columns.
- Keep the second read after a claim in `claim()`. Another worker may have finished the event in between.
- `LEASE_MS` must stay much longer than the delivery timeout.
- `attempts` only goes up, also after a replay. Each attempt number can be used once.
- Do not follow redirects, and do not resolve the target's name a second time after `address.js` has checked it.
- Do not log headers, bodies or secrets, and do not commit the `catalyst-config.json` files.

## Limits

- **Catalyst limits are defaults.** Do not tell the user that a limit makes something impossible. Catalyst support can raise soft limits on request (support@zohocatalyst.com). [Details](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).
