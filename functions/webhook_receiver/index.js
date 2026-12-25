'use strict';

const { handle, MAX_BODY_BYTES } = require('./routes');
const openStore = require('./store');

// Collects the raw bytes. The signature covers these, so nothing may parse the body first.
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks);
}

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

module.exports = async (req, res) => {
  try {
    const body = await readBody(req);
    if (!body) return reply(res, 413, { error: 'body_too_large' });
    const result = await handle({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
      env: process.env,
      store: () => openStore(req),
      nowMs: Date.now()
    });
    reply(res, result.status, result.body);
  } catch (err) {
    // SDK errors can be plain objects, so take the fields by name. Never log the headers: they carry credentials.
    console.error('Request failed', err && err.code, err && err.message);
    reply(res, 500, { error: 'internal_error' });
  }
};
