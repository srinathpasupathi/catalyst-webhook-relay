'use strict';

// A small local HTTP server that answers the Data Store calls this repo makes, so the tests run the real
// @zcatalyst packages without a Catalyst project. It follows the documented rules that the code relies on:
// unique and mandatory columns, column lengths, and 300 rows per SELECT. A conditional UPDATE is not a
// lock, so this fake does not treat it as one. It is not a full Data Store.
const http = require('http');

const MAX_SELECT = 300;

function matches(row, where) {
  return where.every(([column, op, value]) => {
    const [a, b] = typeof value === 'string' ? [String(row[column] ?? ''), value] : [BigInt(row[column] ?? 0), value];
    return { '=': a === b, '>': a > b, '<': a < b, '>=': a >= b, '<=': a <= b }[op];
  });
}

function conditions(text) {
  return text.split(' AND ').map((part) => {
    const c = /^(\w+) (=|>=|<=|>|<) (?:'([^']*)'|(\d+))$/.exec(part);
    if (!c) throw new Error('The fake does not understand: ' + part);
    return [c[1], c[2], c[3] === undefined ? BigInt(c[4]) : c[3]];
  });
}

function parse(sql) {
  const m = /^SELECT (.+?) FROM (\w+) WHERE (.+?)(?: ORDER BY (\w+) ASC)?(?: LIMIT (\d+), (\d+))?$/.exec(sql);
  if (!m) throw new Error('The fake does not understand: ' + sql);
  return { columns: m[1].split(', '), table: m[2], where: conditions(m[3]), order: m[4], offset: Math.max(0, Number(m[5] || 1) - 1), // LIMIT counts from 1
     limit: Number(m[6] || MAX_SELECT) };
}

async function startFake(schema) {
  const tables = Object.fromEntries(Object.keys(schema).map((name) => [name, []]));
  const calls = [];
  let nextId = 17000000000001n;
  const fake = { tables, calls, before: null, after: null, reply: null, duringUpdate: null };

  function check(table, row, existing) {
    for (const [column, value] of Object.entries(row)) {
      if (column === 'ROWID') continue;
      const rule = schema[table][column];
      if (!rule) return `No column ${column}`;
      if (rule.type === 'int' && !Number.isSafeInteger(value)) return `${column} must be a number`;
      if (rule.max && String(value).length > rule.max) return `${column} is too long`;
      if (rule.unique && tables[table].some((other) => other !== existing && other[column] === String(value))) {
        return `Duplicate value for ${column}`;
      }
    }
    if (!existing) for (const [column, rule] of Object.entries(schema[table])) {
      if (rule.mandatory && (row[column] === undefined || row[column] === '')) return `${column} is mandatory`;
    }
    return null;
  }

  // Values come back as text, the way large numbers do.
  const store = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, String(v)]));

  async function answer(method, path, body) {
    if (path === '/query') {
      const update = /^UPDATE (\w+) SET (\w+) = '([^']*)' WHERE (.+)$/.exec(body.query);
      if (update) {
        const [, table, column, value, where] = update;
        const changed = tables[table].filter((row) => matches(row, conditions(where)));
        // Other calls run here. A test can use duringUpdate to hold one UPDATE for longer.
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (fake.duringUpdate) await fake.duringUpdate();
        for (const row of changed) row[column] = value;
        return [200, changed.map((row) => ({ [table]: { ROWID: row.ROWID, [column]: value } }))];
      }
      const q = parse(body.query);
      let rows = tables[q.table].filter((row) => matches(row, q.where));
      if (q.order) rows = rows.sort((a, b) => (BigInt(a[q.order]) < BigInt(b[q.order]) ? -1 : 1));
      if (q.limit > MAX_SELECT) return [400, 'Too many rows asked for'];
      return [200, rows.slice(q.offset, q.offset + q.limit).map((row) => ({
        [q.table]: Object.fromEntries(q.columns.map((c) => [c, row[c] ?? null]))
      }))];
    }
    const [, table, id] = /^\/table\/(\w+)\/row(?:\/(\d+))?$/.exec(path);
    if (method === 'DELETE') {
      tables[table] = tables[table].filter((row) => row.ROWID !== id);
      return [200, null];
    }
    const [input] = body;
    const existing = method === 'PATCH' ? tables[table].find((row) => row.ROWID === String(input.ROWID)) : undefined;
    if (method === 'PATCH' && !existing) return [404, 'No such row'];
    const problem = check(table, input, existing);
    if (problem) return problem.startsWith('Duplicate') ? [409, problem, 'DUPLICATE_VALUE'] : [400, problem];
    if (existing) return [200, [Object.assign(existing, store(input))]];
    const row = { ...store(input), ROWID: String(nextId++) };
    tables[table].push(row);
    return [201, [row]];
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const path = req.url.replace('/baas/v1/project/1', '');
    const call = { method: req.method, path, headers: req.headers, raw };
    calls.push(call);
    // Tests use these to break a call before it is applied, or lose the reply after it is.
    if (fake.before && await fake.before(call) === 'drop') return req.socket.destroy();
    const json = /json/.test(req.headers['content-type'] || '') && raw ? JSON.parse(raw) : undefined;
    const [status, data, code = 'FAKE_ERROR'] = fake.reply?.(call) || await answer(req.method, path, json);
    if (fake.after && await fake.after(call) === 'drop') return req.socket.destroy();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status < 300 ? { status: 'success', data }
      : { status: 'failure', data: { error_code: code, message: data } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // The SDK reads this variable for its API address when the request does not carry one.
  process.env.X_ZOHO_CATALYST_CONSOLE_URL = `http://127.0.0.1:${server.address().port}`;
  fake.stop = () => { server.closeAllConnections(); server.close(); };
  // The credential headers the SDK reads. A real job says 'admin' in x-zc-user-type. 'user' here makes sure the code
  // asks for the admin scope itself.
  fake.catalystHeaders = {
    'x-zc-projectid': '1', 'x-zc-project-key': 'k', 'x-zc-environment': 'Development',
    'x-zc-admin-cred-type': 'token', 'x-zc-admin-cred-token': 'fake-admin-token', 'x-zc-user-type': 'user'
  };
  return fake;
}

module.exports = { startFake };
