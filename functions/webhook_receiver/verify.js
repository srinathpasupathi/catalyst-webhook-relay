'use strict';

const { createHash, createHmac, timingSafeEqual } = require('crypto');

const TOLERANCE_SECONDS = 5 * 60;
// No dots: the signed text is "id.timestamp.body", so a dot in the id would make it ambiguous.
const ID = /^[A-Za-z0-9_:-]{1,200}$/;

// "whsec_<base64>,whsec_<base64>" -> [Buffer, Buffer]. More than one lets you rotate the secret.
function parseSecrets(value) {
  const secrets = String(value || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(s);
    const key = match && Buffer.from(match[1], 'base64');
    if (!key || key.length < 24) throw new Error('A webhook secret must be whsec_ plus at least 24 random bytes in base64');
    return key;
  });
  if (!secrets.length) throw new Error('No webhook secret is set');
  return secrets;
}

const sha256 = (value) => createHash('sha256').update(value).digest();

// Hash both sides first so the comparison takes the same time whatever the lengths are.
const sameText = (a, b) => timingSafeEqual(sha256(String(a)), sha256(String(b)));

// Checks the Standard Webhooks headers against the exact bytes that arrived.
function verify({ headers, body, secrets, nowMs }) {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (typeof id !== 'string' || !ID.test(id)) return { ok: false, reason: 'bad_id' };
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'bad_timestamp' };
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return { ok: false, reason: 'outside_tolerance' };
  if (typeof signatures !== 'string') return { ok: false, reason: 'bad_signature' };

  const expected = secrets.map((key) =>
    'v1,' + createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest('base64'));
  const ok = signatures.split(' ').some((given) => expected.some((want) => sameText(given, want)));
  return ok ? { ok: true, id } : { ok: false, reason: 'bad_signature' };
}

module.exports = { parseSecrets, sameText, sha256, verify, TOLERANCE_SECONDS };
