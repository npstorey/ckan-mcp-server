// The hosted server's limits for each caller, over HTTP. Run after `npm ci` and
// `npm run build`: node --test scripts/hosted-limits.test.mjs
//
// Each case starts the service's own start command, `node scripts/start-hosted.mjs`, on
// the built server, in a child process, on port 0 at 127.0.0.1. No request leaves the
// machine: a tool call names a host the allowlist does not hold, which the server
// refuses before any request, or data.boston.gov, which a stand-in for axios's
// adapter answers. A small file loaded with `--import` sends the test the port and
// holds that stand-in; the start command and the server are the committed ones.
//
// Each caller is its own address, in the header CLIENT_ADDRESS_HEADER names. Each case has
// a server of its own, so the cases run four at a time.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const START = join(ROOT, 'scripts', 'start-hosted.mjs');
const STATEMENT = 'https://github.com/npstorey/ckan-mcp-server/blob/pin/HOSTED.md';
const HOST = 'hosted.example';
const PLACEHOLDER = 'placeholder-value-used-only-by-this-test';

assert.ok(existsSync(join(ROOT, 'dist', 'index.js')), 'dist/index.js is missing: run `npm ci && npm run build` first');

const dir = mkdtempSync(join(tmpdir(), 'hosted-limits-'));
const preload = join(dir, 'preload.mjs');
writeFileSync(
  preload,
  `import net from 'node:net';
import axios from ${JSON.stringify(import.meta.resolve('axios'))};
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  this.once('listening', () => process.send({ port: this.address().port, address: this.address().address }));
  return listen.apply(this, args);
};
axios.defaults.adapter = async (config) => {
  if (!String(config.url).startsWith('https://data.boston.gov/')) throw new Error('no network in this test');
  process.send({ held: true });
  await new Promise((resolve) => process.once('message', resolve));
  const data = Buffer.from(JSON.stringify({ success: true, result: { ckan_version: '2.10.0', extensions: [] } }));
  return { data, status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, config };
};
process.on('disconnect', () => process.exit(0));
`
);
const running = new Set();
after(() => {
  for (const child of running) child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

/** Start the service with `env`, run `use`, stop it. */
async function withServer(env, use) {
  const child = fork(START, [], {
    execArgv: ['--import', pathToFileURL(preload).href],
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'production',
      TRANSPORT: 'http',
      PORT: '0',
      CKAN_HTTP_ALLOWED_HOSTS: HOST,
      CLIENT_ADDRESS_HEADER: 'x-test-caller',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  running.add(child);
  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    const started = await Promise.race([
      new Promise((resolve) => child.once('message', resolve)),
      exited.then((code) => assert.fail(`the server exited with ${code} before it listened: ${log}`)),
    ]);
    assert.equal(started.address, '127.0.0.1');
    const held = () => new Promise((resolve) => child.once('message', resolve));
    await use({ port: started.port, log: () => log, held, answerPortal: () => child.send('answer') });
  } finally {
    child.kill('SIGKILL');
    await exited;
    running.delete(child);
  }
}

const BASE_HEADERS = {
  host: HOST,
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': '2025-06-18',
};

function send(port, { method = 'POST', path = '/mcp', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, agent: false, headers: { ...BASE_HEADERS, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

let nextId = 1;
const message = (method, params, id = nextId++) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const LIST = () => message('tools/list');
/** A tool call the server answers itself: the host is not in the allowlist, so no request is made. */
const CALL = () => message('tools/call', { name: 'ckan_status_show', arguments: { server_url: 'https://not-listed.example' } });
/** A tool call the stand-in portal holds until the test answers it. */
const HELD_CALL = () => message('tools/call', { name: 'ckan_status_show', arguments: { server_url: 'https://data.boston.gov' } });

/** One caller at `address`. */
function caller(port, address, extra = {}) {
  const headers = { 'x-test-caller': address, 'x-forwarded-for': address, ...extra };
  return {
    post: (payload, more = {}) =>
      send(port, {
        headers: { ...headers, ...more },
        body: typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload),
      }),
    send: (options) => send(port, { ...options, headers: { ...headers, ...options.headers } }),
  };
}

/** A refusal is HTTP 429, `Retry-After`, and a JSON-RPC error that states the limit and links the statement. */
function assertRefused(reply, limit, words, id) {
  assert.equal(reply.status, 429, reply.text.slice(0, 200));
  const wait = Number(reply.headers['retry-after']);
  assert.ok(Number.isInteger(wait) && wait >= 1, `Retry-After was ${reply.headers['retry-after']}`);
  const body = reply.json();
  assert.equal(body.jsonrpc, '2.0');
  assert.equal(body.error.code, -32000);
  assert.match(body.error.message, words);
  assert.ok(body.error.message.includes(STATEMENT), body.error.message);
  assert.deepEqual(body.error.data, { limit, retryAfterSeconds: wait });
  if (id !== undefined) assert.equal(body.id, id);
  return wait;
}

describe('the limits for each caller, over HTTP', { concurrency: 4 }, () => {
  test('the limits are off unless CALLER_LIMITS=on', async () => {
    await withServer({ CALLER_LIMIT_PER_MINUTE: '2' }, async ({ port }) => {
      const c = caller(port, '198.51.100.1');
      for (let i = 0; i < 5; i++) assert.equal((await c.post(LIST())).status, 200);
    });
  });

  test('the request past the per-minute limit is refused; another caller is not', async () => {
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_MINUTE: '3' }, async ({ port }) => {
      const c = caller(port, '198.51.100.2');
      for (let i = 0; i < 3; i++) assert.equal((await c.post(LIST())).status, 200);
      const wait = assertRefused(await c.post(message('tools/list', undefined, 777)), 'requests_per_minute', /at most 3 MCP requests a minute/, 777);
      assert.ok(wait <= 60);
      assert.equal((await caller(port, '198.51.100.3').post(LIST())).status, 200);
    });
  });

  test('the published numbers hold when no number is set: 30 tool calls and 60 requests a minute', async () => {
    await withServer({ CALLER_LIMITS: 'on' }, async ({ port }) => {
      const c = caller(port, '198.51.100.4');
      for (let i = 0; i < 30; i++) assert.equal((await c.post(CALL())).status, 200);
      assertRefused(await c.post(CALL()), 'tool_calls_per_minute', /at most 30 tool calls a minute/);
      for (let i = 0; i < 30; i++) assert.equal((await c.post(message('ping'))).status, 200);
      assertRefused(await c.post(message('ping')), 'requests_per_minute', /at most 60 MCP requests a minute/);
    });
  });

  test('the request past the day limit is refused, with the time left in the day', async () => {
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_DAY: '2' }, async ({ port }) => {
      const c = caller(port, '198.51.100.5');
      for (let i = 0; i < 2; i++) assert.equal((await c.post(LIST())).status, 200);
      const wait = assertRefused(await c.post(LIST()), 'requests_per_day', /at most 2 MCP requests a day/);
      assert.ok(wait > 60);
    });
  });

  test('a request past the in-flight limit is refused, and the next is admitted once one ends', async () => {
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_IN_FLIGHT: '1' }, async ({ port, held, answerPortal }) => {
      const c = caller(port, '198.51.100.6');
      const reached = held();
      const pending = c.post(HELD_CALL());
      await reached;
      assertRefused(await c.post(LIST()), 'in_flight', /at most 1 request at once/);
      answerPortal();
      assert.equal((await pending).status, 200);
      assert.equal((await c.post(LIST())).status, 200);
    });
  });

  test('a caller that disconnects gives its in-flight place back', async () => {
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_IN_FLIGHT: '1' }, async ({ port, held }) => {
      const address = '198.51.100.7';
      const head = (length) =>
        `POST /mcp HTTP/1.1\r\nHost: ${HOST}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n` +
        `X-Test-Caller: ${address}\r\nContent-Length: ${length}\r\n\r\n`;
      const admitted = async () => {
        let reply;
        for (let i = 0; i < 40; i++) {
          reply = await caller(port, address).post(LIST());
          if (reply.status === 200) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.fail(`still refused after the caller left: ${reply.text}`);
      };

      // While a tool call runs.
      const body = JSON.stringify(HELD_CALL());
      const reached = held();
      const running_ = connect(port, '127.0.0.1');
      running_.write(head(Buffer.byteLength(body)) + body);
      await reached;
      running_.destroy();
      await admitted();

      // Before the body it announced has arrived.
      const partial = connect(port, '127.0.0.1');
      await new Promise((resolve) => partial.write(`${head(500)}{"jsonrpc"`, resolve));
      await new Promise((resolve) => setTimeout(resolve, 100));
      partial.destroy();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await admitted();
    });
  });

  test('a caller whose connection closed before it was counted holds no in-flight place', async () => {
    // In this process, so that the order is fixed: the front sees the first request only once
    // its connection has closed, as it can while a compressed body is still being read.
    const { limitsFront } = await import('./limits-front.mjs');
    // The server behind it does not answer on a closed connection.
    const answer = (_req, res) => void (res.destroyed || res.end('admitted'));
    const front = limitsFront(answer, {
      CALLER_LIMITS: 'on',
      CALLER_LIMIT_IN_FLIGHT: '1',
      CLIENT_ADDRESS_HEADER: 'x-test-caller',
    });
    let first = true;
    let counted;
    const firstCounted = new Promise((resolve) => (counted = resolve));
    const server = createServer((req, res) => {
      if (!first) return front(req, res);
      first = false;
      res.once('close', () => setImmediate(() => counted(front(req, res))));
      socket.destroy();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const socket = connect(port, '127.0.0.1');
    try {
      socket.write(`DELETE /mcp HTTP/1.1\r\nHost: ${HOST}\r\nX-Test-Caller: 198.51.100.18\r\n\r\n`);
      await firstCounted;
      const reply = await caller(port, '198.51.100.18').send({ method: 'DELETE' });
      assert.equal(reply.status, 200, reply.text);
    } finally {
      server.close();
    }
  });

  test('each message of a batch counts, and a refused batch is not counted', async () => {
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_MINUTE: '5', CALLER_LIMIT_TOOL_CALLS_PER_MINUTE: '2' }, async ({ port }) => {
      const c = caller(port, '198.51.100.8');
      const batch = await c.post([LIST(), LIST(), LIST()]);
      assert.equal(batch.status, 200);
      assert.equal(batch.json().length, 3);
      assertRefused(await c.post([message('ping', undefined, 41), LIST(), LIST()]), 'requests_per_minute', /at most 5 MCP requests a minute/, 41);
      for (let i = 0; i < 2; i++) assert.equal((await c.post(LIST())).status, 200);
      assertRefused(await c.post(LIST()), 'requests_per_minute', /at most 5 MCP requests a minute/);

      const d = caller(port, '198.51.100.9');
      const tooMany = await d.post([CALL(), CALL(), CALL()]);
      assertRefused(tooMany, 'tool_calls_per_minute', /at most 2 tool calls a minute.*send fewer at once/);
      assert.equal((await d.post([CALL(), CALL()])).status, 200);
      assertRefused(await d.post(CALL()), 'tool_calls_per_minute', /at most 2 tool calls a minute/);
    });
  });

  test('a compressed batch counts as the messages the server reads from it', async () => {
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_MINUTE: '3' }, async ({ port }) => {
      const c = caller(port, '198.51.100.10');
      const reply = await c.post(gzipSync(JSON.stringify([LIST(), LIST(), LIST()])), { 'content-encoding': 'gzip' });
      assert.equal(reply.status, 200);
      assert.equal(reply.json().length, 3);
      assertRefused(await c.post(LIST()), 'requests_per_minute', /at most 3 MCP requests a minute/);
    });
  });

  test('a body the server cannot read counts as one request, and gets the answer it gets with the limits off', async () => {
    const unreadable = [
      ['malformed JSON', '{"jsonrpc":"2.0","id":1,"method":"tools/list"', {}],
      ['a bare string', '"tools/list"', {}],
      ['another content type', JSON.stringify([LIST(), LIST()]), { 'content-type': 'text/plain' }],
      ['a body over the size limit', JSON.stringify([message('ping', { pad: 'x'.repeat(200_000) })]), {}],
    ];
    const off = {};
    await withServer({}, async ({ port }) => {
      for (const [name, body, headers] of unreadable) off[name] = await caller(port, '198.51.100.11').post(body, headers);
    });
    for (const [name, body, headers] of unreadable) {
      await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_MINUTE: '2' }, async ({ port }) => {
        const c = caller(port, '198.51.100.12');
        const on = await c.post(body, headers);
        assert.ok(on.status >= 400 && on.status < 500 && on.status !== 429, `${name}: ${on.status}`);
        assert.deepEqual([on.status, on.headers['content-type'], on.text], [off[name].status, off[name].headers['content-type'], off[name].text], name);
        assert.equal((await c.post(LIST())).status, 200, name);
        assertRefused(await c.post(body, headers), 'requests_per_minute', /at most 2 MCP requests a minute/);
      });
    }
  });

  test('under the limits every answer is the one the server gives with the limits off', async () => {
    const requests = [
      ['initialize', { body: JSON.stringify(message('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }, 1)) }],
      ['a notification', { body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }],
      ['tools/list', { body: JSON.stringify(message('tools/list', undefined, 2)) }],
      ['resources/templates/list', { body: JSON.stringify(message('resources/templates/list', undefined, 3)) }],
      ['prompts/list', { body: JSON.stringify(message('prompts/list', undefined, 4)) }],
      ['a refused portal', { body: JSON.stringify({ ...CALL(), id: 5 }) }],
      ['a foreign Host', { body: JSON.stringify(message('tools/list', undefined, 6)), headers: { host: 'other.example' } }],
      ['GET /mcp', { method: 'GET' }],
      ['DELETE /mcp', { method: 'DELETE' }],
      ['OPTIONS /mcp', { method: 'OPTIONS' }],
      ['POST /mcp/', { path: '/mcp/', body: JSON.stringify(message('ping', undefined, 7)) }],
      ['GET /', { method: 'GET', path: '/' }],
      ['the OAuth discovery path', { method: 'GET', path: '/.well-known/oauth-authorization-server' }],
    ];
    const answers = async (env) => {
      const seen = {};
      await withServer(env, async ({ port }) => {
        for (const [name, options] of requests) {
          const { status, headers, text } = await caller(port, '198.51.100.13').send(options);
          delete headers.date;
          seen[name] = { status, headers, text };
        }
      });
      return seen;
    };
    const off = await answers({});
    const on = await answers({ CALLER_LIMITS: 'on' });
    assert.equal(off['tools/list'].status, 200);
    assert.equal(off['a foreign Host'].status, 403);
    assert.deepEqual(on, off);
  });

  test('every spelling of the endpoint the server answers is counted', async () => {
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_MINUTE: '4' }, async ({ port }) => {
      const c = caller(port, '198.51.100.14');
      for (const path of ['/mcp', '/mcp/', '/MCP', '/mcp?x=1']) {
        assert.equal((await c.send({ path, body: JSON.stringify(LIST()) })).status, 200, path);
      }
      for (const path of ['/mcp', '/mcp/', '/MCP', '/mcp?x=1']) {
        assertRefused(await c.send({ path, body: JSON.stringify(LIST()) }), 'requests_per_minute', /at most 4 MCP requests a minute/);
      }
    });
  });

  test('a request with the trusted key is outside the limits; with a wrong key, or no key set, none is', async () => {
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_MINUTE: '1', TRUSTED_CLIENT_KEY: PLACEHOLDER }, async ({ port }) => {
      const site = caller(port, '198.51.100.15', { 'x-trusted-client-key': PLACEHOLDER });
      for (let i = 0; i < 4; i++) assert.equal((await site.post(LIST())).status, 200);
      const other = caller(port, '198.51.100.16', { 'x-trusted-client-key': `${PLACEHOLDER}x` });
      assert.equal((await other.post(LIST())).status, 200);
      assertRefused(await other.post(LIST()), 'requests_per_minute', /at most 1 MCP request a minute/);
    });
    for (const env of [{}, { TRUSTED_CLIENT_KEY: '' }]) {
      await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_MINUTE: '1', ...env }, async ({ port }) => {
        const c = caller(port, '198.51.100.17', { 'x-trusted-client-key': PLACEHOLDER });
        assert.equal((await c.post(LIST())).status, 200);
        assertRefused(await c.post(LIST()), 'requests_per_minute', /at most 1 MCP request a minute/);
      });
    }
  });

  test('a request whose arrays hold more than 1,000 items is refused with 400, with the key too, and counts', async () => {
    const LONG = (items, id = nextId++) =>
      message('tools/call', { name: 'ckan_package_search', arguments: { server_url: 'https://not-listed.example', facet_field: Array(items).fill('a') } }, id);
    const assertTooLong = (reply, id) => {
      assert.equal(reply.status, 400, reply.text.slice(0, 200));
      const { message: words, ...error } = reply.json().error;
      assert.deepEqual({ ...reply.json(), error }, { jsonrpc: '2.0', id, error: { code: -32602, data: { limit: 'array_items', max: 1000 } } });
      assert.match(words, /at most 1,000 array items in one request/);
      assert.ok(words.includes(STATEMENT), words);
    };
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_MINUTE: '5', CALLER_LIMIT_IN_FLIGHT: '1', TRUSTED_CLIENT_KEY: PLACEHOLDER }, async ({ port }) => {
      const c = caller(port, '198.51.100.19');
      const most = await c.post(LONG(1000));
      assert.equal(most.status, 200);
      assert.match(most.text, /CKAN_ALLOWED_DOMAINS/); // The server's own answer: the call reached it.
      // One in-flight place: each refusal gives it back.
      assertTooLong(await c.post(LONG(1001, 88)), 88);
      assertTooLong(await c.post(gzipSync(JSON.stringify(LONG(1001, 89))), { 'content-encoding': 'gzip' }), 89);
      // Two messages and 500 items in each.
      assertTooLong(await c.post([LONG(500, 90), LONG(500, 91)]), 90);
      assertRefused(await c.post(LONG(1001)), 'requests_per_minute', /at most 5 MCP requests a minute/);

      const site = caller(port, '198.51.100.20', { 'x-trusted-client-key': PLACEHOLDER });
      for (let i = 0; i < 7; i++) assertTooLong(await site.post(LONG(1001, 92)), 92);
      assert.equal((await site.post(LONG(1000))).status, 200);
    });
  });

  test('an IPv6 caller is counted by its /64', async () => {
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_MINUTE: '1' }, async ({ port }) => {
      assert.equal((await caller(port, '2001:db8:1:2::1').post(LIST())).status, 200);
      assertRefused(await caller(port, '2001:db8:1:2:ffff::9').post(LIST()), 'requests_per_minute', /at most 1 MCP request a minute/);
      assert.equal((await caller(port, '2001:db8:1:3::1').post(LIST())).status, 200);
    });
  });

  test('the log holds no address, no key and nothing of a request', async () => {
    await withServer({ CALLER_LIMITS: 'on', CALLER_LIMIT_PER_MINUTE: '3', TRUSTED_CLIENT_KEY: PLACEHOLDER }, async ({ port, log, held, answerPortal }) => {
      const site = caller(port, '203.0.113.77', { 'x-trusted-client-key': PLACEHOLDER });
      const reached = held();
      const pending = site.post(HELD_CALL());
      await reached;
      answerPortal();
      assert.equal((await pending).status, 200);
      const c = caller(port, '203.0.113.78');
      await c.post(CALL());
      await c.post('{"broken-body-marker"');
      await c.post(LIST());
      assertRefused(await c.post(LIST()), 'requests_per_minute', /at most 3 MCP requests a minute/);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const text = log();
      for (const hidden of ['203.0.113.', PLACEHOLDER, 'data.boston.gov', 'not-listed.example', 'broken-body-marker', 'tools/list']) {
        assert.equal(text.includes(hidden), false, `the log holds ${hidden}: ${text}`);
      }
      const known = ['[start-hosted] allowlist: ', 'CKAN MCP server running on ', '[start-hosted] 1 log write withheld'];
      for (const line of text.split('\n').filter(Boolean)) {
        assert.ok(known.some((prefix) => line.startsWith(prefix)), `an unexpected line: ${line}`);
      }
    });
  });

  test('with the limits on, a server that does not listen through them is not left running', async () => {
    const copy = mkdtempSync(join(tmpdir(), 'hosted-limits-start-'));
    try {
      for (const name of ['scripts', 'dist']) mkdirSync(join(copy, name));
      writeFileSync(join(copy, 'package.json'), '{ "type": "module" }\n');
      symlinkSync(join(ROOT, 'node_modules'), join(copy, 'node_modules'));
      for (const name of ['start-hosted.mjs', 'allowed-domains.mjs', 'caller-limits.mjs', 'limits-front.mjs']) {
        const from = join(ROOT, 'scripts', name);
        if (existsSync(from)) copyFileSync(from, join(copy, 'scripts', name));
      }
      writeFileSync(join(copy, 'scripts', 'allowed-domains.txt'), 'a.example\n');
      writeFileSync(join(copy, 'dist', 'index.js'), `import { createServer } from 'node:http';\ncreateServer().listen(0, '127.0.0.1');\n`);
      const run = (env, timeout) =>
        new Promise((resolve) => {
          const options = { timeout, env: { PATH: process.env.PATH ?? '', TRANSPORT: 'http', ...env } };
          execFile(process.execPath, [join(copy, 'scripts', 'start-hosted.mjs')], options, (error, _stdout, stderr) =>
            resolve({ code: error?.code, killed: error?.killed ?? false, stderr })
          );
        });
      const on = await run({ CALLER_LIMITS: 'on' }, 10_000);
      assert.equal(on.code, 1, `stderr ${on.stderr}`);
      assert.match(on.stderr, /^Server error: the limits for each caller are on, but .*refusing to start$/m);
      // The same server with the limits off keeps running, until the time limit stops it.
      const off = await run({}, 2_000);
      assert.equal(off.killed, true, `stderr ${off.stderr}`);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
