# Setup prompt

Open this folder in a coding agent on a machine with Node 24 and the Catalyst CLI, and paste this:

```text
Set up this webhook relay in my own Catalyst by Zoho project. Read README.md and AGENTS.md first.

1. Check that Node is version 22 or later, that the Catalyst CLI is installed and that I am logged in. If not, tell me what to run.
2. Ask me which service sends the webhooks and which https address should get them. If the sender does not use the Standard Webhooks format, tell me, and propose a change to functions/webhook_receiver/verify.js with tests, based on that sender's current documentation.
3. Run npm ci and npm test. Stop if a test fails.
4. Show me my Catalyst projects and ask which one to use. Do not pick one yourself.
5. Run catalyst init for that project. Keep the existing catalyst.json.
6. Create the tables WebhookEvents and WebhookAttempts exactly as in README.md. If you cannot create tables, give me the steps for the console and wait. Check with me that event_key and attempt_key are unique columns, and that the App User role has no permissions on the tables.
7. Copy both catalyst-config.example.json files to catalyst-config.json in the same folders. Ask me to make the secrets with the two commands in README.md in my own terminal and to put them into the files myself. Do not ask me to paste them here, and do not commit the files.
8. Run npm ci in both function folders. Tell me what will be deployed and where, and ask me before you run: catalyst deploy --only functions:webhook_receiver,functions:webhook_worker
9. Guide me through the job pool and the cron in the console, as in README.md.
10. Run npm run send with the URL of webhook_receiver, and help me check that my server got the event.
11. Remind me that my server must ignore a webhook-id that it has already handled, and offer to add that.
```
