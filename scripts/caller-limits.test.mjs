// Tests for scripts/caller-limits.mjs. Run: node --test scripts/caller-limits.test.mjs
// Needs no build, no server, no port and no network: the settings, the caller's address,
// the trusted client's exemption, the messages of a body and the counting are pure
// functions, and the limiter takes its clock as an argument. The HTTP layer is driven
// in scripts/hosted-limits.test.mjs. The rules are the hosted Socrata server's
// (npstorey/socrata-mcp-server, src/utils/caller-limits.ts).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CallerLimiter,
  DEFAULT_LIMITS,
  MAX_ARRAY_ITEMS,
  STATEMENT_URL,
  TRUSTED_CLIENT_HEADER,
  callerAddress,
  holdsTooManyItems,
  isTrustedClient,
  limitSettings,
  workOf,
} from './caller-limits.mjs';

const ON = { enabled: true, perMinute: 60, toolCallsPerMinute: 30, perDay: 1500, inFlight: 4 };
const REQUEST = { requests: 1, toolCalls: 0, countInFlight: false };
const TOOL_CALL = { requests: 1, toolCalls: 1, countInFlight: false };

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms) => (now += ms) };
}

describe('holdsTooManyItems', () => {
  const items = (n) => Array(n).fill('a');

  test('admits exactly the most items, and not one more', () => {
    assert.equal(MAX_ARRAY_ITEMS, 1000);
    assert.equal(holdsTooManyItems({ params: { list: items(1000) } }), false);
    assert.equal(holdsTooManyItems({ params: { list: items(1001) } }), true);
  });

  test('adds up every array of the body, nested ones and a batch included', () => {
    assert.equal(holdsTooManyItems({ a: items(3), b: { c: items(3) } }, 6), false);
    assert.equal(holdsTooManyItems({ a: items(3), b: { c: items(4) } }, 6), true);
    // Two messages, and three items in each.
    assert.equal(holdsTooManyItems([{ a: items(3) }, { a: items(3) }], 8), false);
    assert.equal(holdsTooManyItems([{ a: items(3) }, { a: items(3) }], 7), true);
    // Two inner arrays, and two items in each.
    assert.equal(holdsTooManyItems([items(2), items(2)], 6), false);
    assert.equal(holdsTooManyItems([items(2), items(2)], 5), true);
  });

  test('counts no object key, and takes a body that is not an object', () => {
    const keys = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, i]));
    for (const body of [keys, {}, [], null, undefined, 'text', 7, true]) assert.equal(holdsTooManyItems(body), false);
  });

  test('reads a body of any depth', () => {
    const depth = 50_000;
    assert.equal(holdsTooManyItems(JSON.parse('['.repeat(depth) + ']'.repeat(depth))), true);
    assert.equal(holdsTooManyItems(JSON.parse('{"a":'.repeat(depth) + '1' + '}'.repeat(depth))), false);
  });
});

describe('limitSettings', () => {
  test('is off by default, with the published numbers', () => {
    assert.deepEqual(limitSettings({}), {
      enabled: false,
      perMinute: 60,
      toolCallsPerMinute: 30,
      perDay: 1500,
      inFlight: 4,
    });
  });

  test('is on only for CALLER_LIMITS=on', () => {
    assert.equal(limitSettings({ CALLER_LIMITS: 'on' }).enabled, true);
    assert.equal(limitSettings({ CALLER_LIMITS: 'ON ' }).enabled, true);
    assert.equal(limitSettings({ CALLER_LIMITS: 'true' }).enabled, false);
    assert.equal(limitSettings({ CALLER_LIMITS: 'off' }).enabled, false);
  });

  test('takes each number from the environment, and the default for a value that is not a positive whole number', () => {
    const settings = limitSettings({
      CALLER_LIMIT_PER_MINUTE: '5',
      CALLER_LIMIT_TOOL_CALLS_PER_MINUTE: '2',
      CALLER_LIMIT_PER_DAY: '100',
      CALLER_LIMIT_IN_FLIGHT: '1',
    });
    assert.deepEqual(settings, { enabled: false, perMinute: 5, toolCallsPerMinute: 2, perDay: 100, inFlight: 1 });
    for (const bad of ['0', '-3', '2.5', 'many', '']) {
      assert.equal(limitSettings({ CALLER_LIMIT_PER_MINUTE: bad }).perMinute, 60, JSON.stringify(bad));
    }
  });
});

describe('workOf: what one HTTP request counts as', () => {
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} };
  const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };

  test('one message counts as one, and a tool call as one tool call too', () => {
    assert.deepEqual(workOf('POST', list), { requests: 1, toolCalls: 0, countInFlight: true });
    assert.deepEqual(workOf('POST', call), { requests: 1, toolCalls: 1, countInFlight: true });
  });

  test('each message of a batch counts, whatever it holds', () => {
    assert.deepEqual(workOf('POST', [call, list, call]), { requests: 3, toolCalls: 2, countInFlight: true });
    assert.deepEqual(workOf('POST', [null, 7, 'x']), { requests: 3, toolCalls: 0, countInFlight: true });
  });

  test('a request with no message counts as one: no body, an empty batch, a body that did not parse', () => {
    for (const body of [undefined, null, {}, []]) {
      assert.deepEqual(workOf('POST', body), { requests: 1, toolCalls: 0, countInFlight: true });
    }
  });

  test('POST and DELETE hold an in-flight place, other methods do not', () => {
    assert.equal(workOf('DELETE', {}).countInFlight, true);
    assert.equal(workOf('GET', {}).countInFlight, false);
  });
});

describe('CallerLimiter', () => {
  test('admits 60 requests in a minute and refuses the 61st, with the seconds left in the minute', () => {
    const c = clock();
    const limiter = new CallerLimiter(c.now);
    for (let i = 0; i < 60; i++) {
      assert.equal(limiter.admit('a', REQUEST, ON).refusal, undefined);
      c.advance(500);
    }
    const { refusal } = limiter.admit('a', REQUEST, ON);
    assert.equal(refusal?.limit, 'requests_per_minute');
    assert.equal(refusal.retryAfterSeconds, 30);
    assert.match(refusal.message, /60 MCP requests a minute/);
    c.advance(30_000);
    assert.equal(limiter.admit('a', REQUEST, ON).refusal, undefined);
  });

  test('admits 30 tool calls in a minute and refuses the 31st, while other requests still pass', () => {
    const limiter = new CallerLimiter(clock().now);
    for (let i = 0; i < 30; i++) assert.equal(limiter.admit('a', TOOL_CALL, ON).refusal, undefined);
    const { refusal } = limiter.admit('a', TOOL_CALL, ON);
    assert.equal(refusal?.limit, 'tool_calls_per_minute');
    assert.match(refusal.message, /30 tool calls a minute/);
    assert.equal(refusal.retryAfterSeconds, 60);
    assert.equal(limiter.admit('a', REQUEST, ON).refusal, undefined);
  });

  test('refuses the request past the day limit, with the seconds left in the day', () => {
    const c = clock();
    const limiter = new CallerLimiter(c.now);
    const settings = { ...ON, perMinute: 10_000 };
    for (let i = 0; i < 1500; i++) assert.equal(limiter.admit('a', REQUEST, settings).refusal, undefined);
    c.advance(60 * 60 * 1000);
    const { refusal } = limiter.admit('a', REQUEST, settings);
    assert.equal(refusal?.limit, 'requests_per_day');
    assert.match(refusal.message, /1,500 MCP requests a day/);
    assert.equal(refusal.retryAfterSeconds, 23 * 60 * 60);
  });

  test('refuses a fifth request in flight, and admits one when another ends; a second release frees nothing more', () => {
    const limiter = new CallerLimiter(clock().now);
    const work = { requests: 1, toolCalls: 0, countInFlight: true };
    const releases = [1, 2, 3, 4].map(() => {
      const admitted = limiter.admit('a', work, ON);
      assert.equal(admitted.refusal, undefined);
      return admitted.release;
    });
    const { refusal } = limiter.admit('a', work, ON);
    assert.equal(refusal?.limit, 'in_flight');
    assert.equal(refusal.retryAfterSeconds, 1);
    assert.match(refusal.message, /4 requests at once/);
    assert.equal(limiter.admit('a', REQUEST, ON).refusal, undefined);
    releases[0]();
    releases[0]();
    assert.equal(limiter.admit('a', work, ON).refusal, undefined);
    assert.equal(limiter.admit('a', work, ON).refusal?.limit, 'in_flight');
  });

  test('says so when one request alone holds more messages than a limit allows, rather than to wait', () => {
    const limiter = new CallerLimiter(clock().now);
    const batch = limiter.admit('a', { requests: 61, toolCalls: 0, countInFlight: false }, ON).refusal;
    assert.equal(batch?.limit, 'requests_per_minute');
    assert.match(batch.message, /send fewer at once/);
    assert.doesNotMatch(batch.message, /Try again/);
    const calls = limiter.admit('a', { requests: 31, toolCalls: 31, countInFlight: false }, ON).refusal;
    assert.equal(calls?.limit, 'tool_calls_per_minute');
    assert.match(calls.message, /send fewer at once/);
  });

  test('does not count a refused request', () => {
    const c = clock();
    const limiter = new CallerLimiter(c.now);
    const settings = { ...ON, perMinute: 2, perDay: 3 };
    limiter.admit('a', REQUEST, settings);
    limiter.admit('a', REQUEST, settings);
    for (let i = 0; i < 5; i++) {
      assert.equal(limiter.admit('a', REQUEST, settings).refusal?.limit, 'requests_per_minute');
    }
    c.advance(60_000);
    assert.equal(limiter.admit('a', REQUEST, settings).refusal, undefined);
  });

  test('counts each caller apart', () => {
    const limiter = new CallerLimiter(clock().now);
    const settings = { ...ON, perMinute: 1 };
    assert.equal(limiter.admit('a', REQUEST, settings).refusal, undefined);
    assert.notEqual(limiter.admit('a', REQUEST, settings).refusal, undefined);
    assert.equal(limiter.admit('b', REQUEST, settings).refusal, undefined);
  });

  test('forgets a caller whose day has ended', () => {
    const c = clock();
    const limiter = new CallerLimiter(c.now);
    limiter.admit('a', REQUEST, ON);
    c.advance(24 * 60 * 60 * 1000 + 61_000);
    limiter.admit('b', REQUEST, ON);
    assert.equal(limiter.size(), 1);
  });
});

describe('callerAddress', () => {
  const req = (headers, remoteAddress = '10.0.0.9') => ({ headers, socket: { remoteAddress } });

  test('is the socket address when no header is named', () => {
    assert.equal(callerAddress(req({ 'cf-connecting-ip': '203.0.113.5' }), {}), '10.0.0.9');
  });

  test('is the named header when it is set, and the socket address when the request lacks it', () => {
    const env = { CLIENT_ADDRESS_HEADER: 'CF-Connecting-IP' };
    assert.equal(callerAddress(req({ 'cf-connecting-ip': ' 203.0.113.5 ' }), env), '203.0.113.5');
    assert.equal(callerAddress(req({}), env), '10.0.0.9');
  });

  test('counts an IPv6 address by its /64, and an IPv4-mapped address as IPv4', () => {
    assert.equal(callerAddress(req({}, '2001:db8:1:2:3:4:5:6'), {}), '2001:db8:1:2::/64');
    assert.equal(callerAddress(req({}, '2001:db8:1:2:ffff::1'), {}), '2001:db8:1:2::/64');
    assert.equal(callerAddress(req({}, '2001:db8::1'), {}), '2001:db8:0:0::/64');
    assert.equal(callerAddress(req({}, '::ffff:203.0.113.5'), {}), '203.0.113.5');
  });
});

describe('isTrustedClient', () => {
  const key = 'k'.repeat(40);

  test('trusts no request when no key is configured', () => {
    assert.equal(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: '' }, {}), false);
    assert.equal(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: key }, {}), false);
    assert.equal(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: key }, { TRUSTED_CLIENT_KEY: '' }), false);
  });

  test('trusts a request whose header matches the configured key, and no other', () => {
    const env = { TRUSTED_CLIENT_KEY: key };
    assert.equal(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: key }, env), true);
    assert.equal(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: `${key}x` }, env), false);
    assert.equal(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: '' }, env), false);
    assert.equal(isTrustedClient({}, env), false);
  });
});

describe('the statement (HOSTED.md)', () => {
  test('publishes the numbers the code enforces', () => {
    const statement = readFileSync(new URL('../HOSTED.md', import.meta.url), 'utf8');
    const row = (label, value) => new RegExp(`\\|\\s*${label}\\s*\\|\\s*${value}\\s*\\|`);
    assert.match(statement, row('MCP requests a minute', String(DEFAULT_LIMITS.perMinute)));
    assert.match(statement, row('of which `tools/call` a minute', String(DEFAULT_LIMITS.toolCallsPerMinute)));
    assert.match(statement, row('MCP requests a day', DEFAULT_LIMITS.perDay.toLocaleString('en-US')));
    assert.match(statement, row('Requests in flight at once', String(DEFAULT_LIMITS.inFlight)));
    assert.ok(statement.includes(`at most ${MAX_ARRAY_ITEMS.toLocaleString('en-US')} items in total`));
  });

  test('is the file a refusal links, on the branch the service deploys', () => {
    assert.equal(STATEMENT_URL, 'https://github.com/npstorey/ckan-mcp-server/blob/pin/HOSTED.md');
  });
});
