'use strict';

// Sends one signed test event: npm run send -- https://YOUR_FUNCTION_URL/
const { readFileSync } = require('fs');
const { randomUUID } = require('crypto');
const { join } = require('path');
const { parseSecrets } = require('../functions/webhook_receiver/verify');
const { sign } = require('../functions/webhook_worker/deliver');

async function main() {
  const url = process.argv[2];
  if (!url) throw new Error('Usage: npm run send -- YOUR_FUNCTION_URL');
  const config = JSON.parse(readFileSync(join(__dirname, '../functions/webhook_receiver/catalyst-config.json'), 'utf8'));
  const [secret] = parseSecrets(config.deployment.env_variables.WEBHOOK_SECRETS);
  const id = `test_${randomUUID()}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = Buffer.from(JSON.stringify({ type: 'test', sent_at: new Date().toISOString() }));
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp,
      'webhook-signature': sign({ id, timestamp, body, secret })
    },
    body
  });
  console.log(res.status, await res.text());
  if (!res.ok) process.exitCode = 1;
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
