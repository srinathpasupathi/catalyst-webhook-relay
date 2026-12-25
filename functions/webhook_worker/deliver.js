'use strict';

const { createHmac } = require('crypto');
const https = require('https');
const net = require('net');
const { blockedError, isPublicAddress, makeLookup } = require('./address');

const TIMEOUT_MS = 10 * 1000;

function parseTarget(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('TARGET_URL is not a valid URL'); }
  if (url.protocol !== 'https:') throw new Error('TARGET_URL must start with https://');
  if (url.username || url.password) throw new Error('TARGET_URL must not contain a user name or password');
  return url;
}

function parseSecret(value) {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(String(value || '').trim());
  const key = match && Buffer.from(match[1], 'base64');
  if (!key || key.length < 24) throw new Error('TARGET_SECRET must be whsec_ plus at least 24 random bytes in base64');
  return key;
}

// Same scheme as the receiver checks: https://www.standardwebhooks.com/
function sign({ id, timestamp, body, secret }) {
  return 'v1,' + createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(body).digest('base64');
}

// Resolves to { status, error }. A failed delivery is a normal result here, not an exception.
function makeDeliver({ target, secret, request = https.request, isAllowed = isPublicAddress, timeoutMs = TIMEOUT_MS }) {
  const hostname = target.hostname.replace(/^\[|\]$/g, '');
  const lookup = makeLookup(isAllowed);

  return ({ id, contentType, body, nowMs }) => new Promise((resolve) => {
    const fail = (err) => resolve({
      status: 0,
      error: err.code === 'BLOCKED_ADDRESS' ? 'blocked_address'
        : err.name === 'AbortError' || err.name === 'TimeoutError' ? 'timeout' : 'network_error'
    });
    // Node skips lookup when the host is already an IP address, so check that case here.
    if (net.isIP(hostname) && !isAllowed(hostname)) return fail(blockedError());

    const timestamp = String(Math.floor(nowMs / 1000));
    const req = request({
      method: 'POST',
      hostname,
      port: target.port || undefined,
      path: target.pathname + target.search,
      lookup,
      agent: false,
      signal: AbortSignal.timeout(timeoutMs), // covers DNS, connect and response together
      headers: {
        'content-type': contentType,
        'content-length': body.length,
        'user-agent': 'catalyst-webhook-relay',
        'webhook-id': id,
        'webhook-timestamp': timestamp,
        'webhook-signature': sign({ id, timestamp, body, secret })
      }
    }, (res) => {
      // Only the status matters. Redirects are not followed: they count as a failure like any other non-2xx.
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      resolve({ status: res.statusCode, error: ok ? null : 'http_error' });
      res.destroy();
    });
    req.on('error', fail);
    req.end(body);
  });
}

module.exports = { makeDeliver, parseSecret, parseTarget, sign, TIMEOUT_MS };
