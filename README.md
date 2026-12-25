# Webhook relay with retries on Catalyst by Zoho

Receive signed webhooks, store them, and deliver them to your own server with retries, a dead-letter list and replay, on [Catalyst by Zoho](https://catalyst.zoho.com/) functions.

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

**About Catalyst by Zoho:** it is an [agent-ready, full-stack cloud](https://catalyst.zoho.com/). One project brings front-end hosting, functions, app hosting, databases, file storage, sign-in, jobs, events and AI services. Coding agents can work with it through [agent skills](https://catalyst.zoho.com/catalyst-agent-skills.html), an [MCP server](https://docs.catalyst.zoho.com/en/ai-toolkit/catalyst-mcp-server/overview/) and a [CLI mode without prompts](https://docs.catalyst.zoho.com/en/ai-toolkit/ni-cli/motivation/).

Use it when a sender expects a fast answer, but your own server is slow, restarts, or is sometimes down. The relay answers as soon as the event is stored and does the delivery later.

- Checks an HMAC signature over the exact bytes, in the [Standard Webhooks](https://www.standardwebhooks.com/) format.
- Stores an event once, also when the sender repeats it.
- Tries again after 1, 2, 4, 8 minutes and so on, and then puts the event on a dead-letter list.
- Lets you list dead events and send one again.
- Signs each delivery again with a second secret, so your server can check where it came from.

## Status

Measured on 25 December 2026 in the Development environment (India data centre). The commands and outputs are in [RESULTS.md](RESULTS.md).

- **Run live:** the receiver with ten kinds of bodies, wrong signatures and repeated events, the worker with a one-minute schedule, three workers at once, targets that failed or were too slow, the dead-letter list, replay, and private addresses as the target.
- **Tested locally only:** a worker that stops halfway, and lost answers from the database. The tests use the real `@zcatalyst` packages against a small fake Data Store.
- **Not tested:** more than 100 waiting events, the Production environment, other data centres, and real senders such as a payment provider.

## How it works

```text
sender
  | POST, signed
  v
webhook_receiver    Advanced I/O function
  |                 checks the signature, stores the event, answers 202
  v
WebhookEvents       Data Store table, one row for each event
  ^
  |
webhook_worker      job function, started by a cron every minute
  |                 claims an attempt in WebhookAttempts, sends the event
  v
your server         TARGET_URL, signed with TARGET_SECRET
```

Two workers can see the same event. Each one first inserts a row with the event and the attempt number into `WebhookAttempts`. That column is unique, so only one of them can send this attempt.

**Delivery is at least once.** If a worker stops after your server got the event but before the result is stored, the event is sent again. Your server must remember the `webhook-id` header and ignore an ID that it has already handled.

## Set it up

The quickest way is to open the folder in a coding agent and paste the prompt from [PROMPT.md](PROMPT.md). To do it yourself, you need Node.js 22 or later (24 is what the functions use), a Catalyst project and the CLI (`npm install -g zcatalyst-cli`, then `catalyst login`).

1. **Create the tables.** In the console, open **CloudScale > Data Store**. Names are case-sensitive.

   `WebhookEvents`

   | Column | Type | Settings |
   |---|---|---|
   | `event_key` | Var Char, 64 | **Is Unique**, Is Mandatory |
   | `webhook_id` | Var Char, 255 | Is Mandatory |
   | `content_type` | Var Char, 255 | |
   | `body` | Text | |
   | `status` | Var Char, 20 | Is Mandatory. `pending`, `delivered` or `dead` |
   | `attempts` | Int | |
   | `round_start` | Int | |
   | `last_status` | Int | |
   | `last_error` | Var Char, 50 | |
   | `next_attempt_at` | BigInt | Epoch milliseconds |
   | `received_at` | BigInt | Epoch milliseconds |
   | `delivered_at` | BigInt | Epoch milliseconds |

   `WebhookAttempts`

   | Column | Type | Settings |
   |---|---|---|
   | `attempt_key` | Var Char, 100 | **Is Unique**, Is Mandatory |
   | `run_id` | Var Char, 50 | Is Mandatory |
   | `claimed_at` | BigInt | Epoch milliseconds |

   Set **Is Unique** when you create the column, because [it cannot be changed later](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/columns/). Then clear all permissions of the App User role on both tables under [Scopes & Permissions](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/scopes-and-permissions/): only the functions need them.

2. **Make the secrets.** Run the first line twice, once for each side, and the second line once.

   ```bash
   node -e "console.log('whsec_' + require('crypto').randomBytes(32).toString('base64'))"
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. **Fill in the settings.** Git ignores the two new files, because they hold your secrets.

   ```bash
   cp functions/webhook_receiver/catalyst-config.example.json functions/webhook_receiver/catalyst-config.json
   cp functions/webhook_worker/catalyst-config.example.json functions/webhook_worker/catalyst-config.json
   ```

   | Function | Variable | Meaning |
   |---|---|---|
   | `webhook_receiver` | `WEBHOOK_SECRETS` | The secret that the sender signs with. Two, separated by a comma, while you change it |
   | `webhook_receiver` | `ADMIN_TOKEN` | For `/dead` and `/replay`. At least 32 characters |
   | `webhook_worker` | `TARGET_URL` | Your server. It must start with `https://` and have a public address |
   | `webhook_worker` | `TARGET_SECRET` | The relay signs its deliveries with it. Use a different secret from the one above |
   | `webhook_worker` | `MAX_ATTEMPTS` | 1 to 20. The default is 8 |

4. **Test, link and deploy.** Check afterwards that the content of `catalyst.json` is unchanged. The project ID is in the [General settings](https://docs.catalyst.zoho.com/en/getting-started/set-up-a-catalyst-project/general-settings/) of your project, and the org ID is part of the [console URL](https://docs.catalyst.zoho.com/en/getting-started/catalyst-organizations/).

   ```bash
   npm ci
   npm test
   npm ci --prefix functions/webhook_receiver
   npm ci --prefix functions/webhook_worker
   catalyst init --org YOUR_ORG_ID -p YOUR_PROJECT_ID -ni
   catalyst deploy --only functions:webhook_receiver,functions:webhook_worker
   ```

5. **Start the worker every minute.** In the console, open Job Scheduling.

   - Create a [job pool](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/create-jobpool/) of type Function. Its memory [must be higher](https://docs.catalyst.zoho.com/en/job-scheduling/help/jobpool/key-concepts/) than the memory of `webhook_worker`.
   - Create a [pre-defined cron](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/submit-job-predefined-cron/) that submits a job for `webhook_worker` to that pool every minute.

6. **Send a test event.** This signs it with the first secret in your `catalyst-config.json`.

   ```bash
   npm run send -- YOUR_RECEIVER_URL/
   ```

   It prints `202 {"status":"accepted"}`. The event reaches your server when the next job runs.

## API

| Request | Needs | Answers |
|---|---|---|
| `POST /` | A valid signature | `202` stored, `200` already there, `401` wrong signature or more than 5 minutes old, `413` more than 7,500 bytes |
| `GET /dead?after=ID` | `x-admin-token` | Up to 50 dead events. Pass `next` as `after` for the next page |
| `POST /replay` with `{"id":"ID"}` | `x-admin-token` | `202` queued, `404` unknown, `409` not on the dead list |

```bash
curl "$URL/dead" -H "x-admin-token: $ADMIN_TOKEN"
curl -X POST "$URL/replay" -H "x-admin-token: $ADMIN_TOKEN" -d '{"id":"EVENT_ID"}'
```

Keep the event ID as text. It is too large for a JavaScript number.

### Check a delivery on your server

The headers are `webhook-id`, `webhook-timestamp` and `webhook-signature`. The signature covers `id.timestamp.body`, with the raw body. [`verify.js`](functions/webhook_receiver/verify.js) checks exactly this format and uses only Node's own `crypto`, so you can copy it.

## When a delivery fails

| What happened | What the worker does |
|---|---|
| Any status from 200 to 299 | Done |
| Any other status, no answer within 10 seconds, or a network error | Tries again later |
| A redirect | Does not follow it, and counts it as a failure |
| `410 Gone` | Puts the event on the dead list at once |
| `MAX_ATTEMPTS` used up | Puts the event on the dead list |

The wait doubles from 1 minute up to 6 hours, less up to half at random. With the default of 8 attempts, an event is on the dead list after roughly one to two hours.

## Things that can catch you out

- **The sender must use the Standard Webhooks format.** Stripe, GitHub, Slack and others sign in their own ways. For those, change `verify.js` to follow the documentation of that sender, and always check the raw bytes.
- **A sender has to try again too.** Catalyst can answer 429 before the function runs, when many requests arrive at once. In one test with 25 requests at a time, 29 of 100 got that answer. Such an event is not stored, so the sender must repeat it.
- **7,500 bytes is the largest body.** It is stored as Base64 in one Text column, which [holds 10,000 characters](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/columns/) by default. For larger events, put the body into [Stratus](https://docs.catalyst.zoho.com/en/cloud-scale/help/stratus/introduction/).
- **Events can arrive in a different order.** Five deliveries run side by side, and a failed one waits. Use a time or a version from the event itself if the order matters.
- **One run takes up to 100 events.** The rest waits for the next run.
- **A conditional UPDATE is not a lock.** The right to send comes only from the insert into the unique column `attempt_key`.
- **The SDK repeats a request after a broken connection.** So `DUPLICATE_VALUE` can mean the worker's own row. The code reads the row back and compares `run_id`.
- **Private addresses are refused.** The worker checks the address that the name resolves to and connects to exactly that one. If your target is on a private network, this relay cannot reach it.
- **Nothing is deleted.** Bodies stay in `WebhookEvents` after the delivery. If they hold personal data, decide how long you keep them, and add a job that deletes them.
- **A deploy replaces the environment variables** with the ones in `catalyst-config.json`. Change them there, not only in the console.
- **Install with Node 22 or later.** On Node 20, a plain `npm install @zcatalyst/auth` silently gives you 0.0.4 instead of 1.0.1. This repo pins exact versions.

## When not to use this

- Your server can answer quickly and the sender already retries. Then the relay is one more thing to look after.
- You need a strict order, exactly-once delivery, or many targets for each event.
- You want to route events between Catalyst services and Zoho apps. Look at [Signals](https://docs.catalyst.zoho.com/en/signals/) first.

## Limits

Limits of Catalyst itself that this repo mentions are defaults or what one test project showed, not fixed ceilings. Catalyst support can raise soft limits on request: write to support@zohocatalyst.com with your project, the limit and the number you need. See [Catalyst limits and how to raise them](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).

## Related examples

- [catalyst-cron-heartbeat](https://github.com/srinathpasupathi/catalyst-cron-heartbeat): get an alert when a scheduled job did not run
- [catalyst-feed-digest](https://github.com/srinathpasupathi/catalyst-feed-digest): read RSS and Atom feeds and make one digest a day
- [catalyst-page-analytics](https://github.com/srinathpasupathi/catalyst-page-analytics): count page views on a small website without storing who came
- [catalyst-scheduled-reports](https://github.com/srinathpasupathi/catalyst-scheduled-reports): email a daily or weekly report from a table, once per period

All examples, sorted by what you want to build: [catalyst-examples](https://github.com/srinathpasupathi/catalyst-examples).

## License

[MIT](LICENSE)
