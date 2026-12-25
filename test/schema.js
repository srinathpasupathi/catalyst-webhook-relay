'use strict';

// The two tables from the README.
const int = { type: 'int' };
module.exports = {
  WebhookEvents: {
    event_key: { max: 64, unique: true, mandatory: true },
    webhook_id: { max: 255, mandatory: true },
    content_type: { max: 255 },
    body: { max: 10000 },
    status: { max: 20, mandatory: true },
    last_error: { max: 50 },
    attempts: int, round_start: int, last_status: int, next_attempt_at: int, received_at: int, delivered_at: int
  },
  WebhookAttempts: {
    attempt_key: { max: 100, unique: true, mandatory: true },
    run_id: { max: 50, mandatory: true },
    claimed_at: int
  }
};
