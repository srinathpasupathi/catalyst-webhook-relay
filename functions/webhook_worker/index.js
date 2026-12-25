'use strict';

const { randomUUID } = require('crypto');
const { makeDeliver, parseSecret, parseTarget } = require('./deliver');
const { parseMaxAttempts, run } = require('./worker');
const openStore = require('./store');

function remainingMs(context) {
  const ms = Number(context.getRemainingExecutionTimeMs());
  // Without this check a missing value would become NaN, and every run would quietly do nothing.
  if (!Number.isFinite(ms)) throw new Error('Could not read the remaining execution time');
  return ms;
}

module.exports = async (jobRequest, context) => {
  try {
    // Read the settings first. If one is wrong, the job fails before it uses up any attempts.
    const deliver = makeDeliver({
      target: parseTarget(process.env.TARGET_URL),
      secret: parseSecret(process.env.TARGET_SECRET)
    });
    const counts = await run({
      store: await openStore(context),
      deliver,
      maxAttempts: parseMaxAttempts(process.env.MAX_ATTEMPTS),
      runId: randomUUID(),
      now: Date.now,
      remainingMs: () => remainingMs(context),
      log: console.error
    });
    console.log('Relay run finished', JSON.stringify(counts));
    if (counts.errors) context.closeWithFailure(); else context.closeWithSuccess();
  } catch (err) {
    console.error('Relay run failed', err && err.code, err && err.message);
    context.closeWithFailure();
  }
};
