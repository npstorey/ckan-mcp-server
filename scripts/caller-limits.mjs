/**
 * The limits for each caller of the hosted server: the settings, who a caller is, what a
 * request counts as, and the counting. Pure: it imports only `node:` modules, opens
 * nothing and writes nothing. scripts/limits-front.mjs puts it in front of the server.
 *
 * The rules and numbers are the hosted Socrata server's (npstorey/socrata-mcp-server,
 * src/utils/caller-limits.ts at 5992e01), with the same variable names. HOSTED.md
 * publishes them:
 *
 *   MCP requests a minute          60   CALLER_LIMIT_PER_MINUTE
 *   of which tool calls a minute   30   CALLER_LIMIT_TOOL_CALLS_PER_MINUTE
 *   MCP requests a day          1,500   CALLER_LIMIT_PER_DAY
 *   requests in flight at once      4   CALLER_LIMIT_IN_FLIGHT
 *
 * They apply only when CALLER_LIMITS=on. A caller is a network address (an IPv6 address by
 * its /64), read from the header CLIENT_ADDRESS_HEADER names, else from the socket. A
 * request carrying TRUSTED_CLIENT_KEY in the `x-trusted-client-key` header is outside the
 * limits; with no key configured, none is.
 *
 * One rule is this server's own: the arrays of one request hold at most MAX_ARRAY_ITEMS
 * items in total (holdsTooManyItems). It is no count of a caller's, and a request with the
 * key is held to it too.
 *
 * Windows are fixed: a caller's minute starts at its first request in that minute, and its
 * day at its first request that day. A refused request is not counted. Counts are held in
 * memory only; an address is never written to the log.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

/** The operator's statement, on the branch the service deploys. Every refusal links it. */
export const STATEMENT_URL = 'https://github.com/npstorey/ckan-mcp-server/blob/pin/HOSTED.md';
export const TRUSTED_CLIENT_HEADER = 'x-trusted-client-key';

export const DEFAULT_LIMITS = Object.freeze({ perMinute: 60, toolCallsPerMinute: 30, perDay: 1500, inFlight: 4 });

/** A positive whole number from the environment, or the default. */
function positiveInt(value, fallback) {
  if (value === undefined || !/^\s*\d+\s*$/.test(value)) return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function limitSettings(env = process.env) {
  return {
    enabled: (env.CALLER_LIMITS ?? '').trim().toLowerCase() === 'on',
    perMinute: positiveInt(env.CALLER_LIMIT_PER_MINUTE, DEFAULT_LIMITS.perMinute),
    toolCallsPerMinute: positiveInt(env.CALLER_LIMIT_TOOL_CALLS_PER_MINUTE, DEFAULT_LIMITS.toolCallsPerMinute),
    perDay: positiveInt(env.CALLER_LIMIT_PER_DAY, DEFAULT_LIMITS.perDay),
    inFlight: positiveInt(env.CALLER_LIMIT_IN_FLIGHT, DEFAULT_LIMITS.inFlight),
  };
}

function headerValue(headers, name) {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

/** An address as the caller's key: IPv4 as it is, IPv4-mapped IPv6 as IPv4, IPv6 by its /64. */
function addressKey(raw) {
  const address = raw.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return mapped[1];
  if (isIP(address) !== 6) return address.slice(0, 64);
  const [head, tail = ''] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = address.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return `${groups
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/** The caller's address: the header CLIENT_ADDRESS_HEADER names, when set and present, else the socket's. */
export function callerAddress(req, env = process.env) {
  const name = (env.CLIENT_ADDRESS_HEADER ?? '').trim();
  const fromHeader = name ? headerValue(req.headers, name)?.trim() : undefined;
  return addressKey(fromHeader || req.socket?.remoteAddress || 'unknown');
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

/** True when TRUSTED_CLIENT_KEY is set and the request's header carries exactly it. */
export function isTrustedClient(headers, env = process.env) {
  const key = env.TRUSTED_CLIENT_KEY ?? '';
  const sent = headerValue(headers, TRUSTED_CLIENT_HEADER) ?? '';
  if (key === '' || sent === '') return false;
  return timingSafeEqual(digest(key), digest(sent));
}

/** The JSON-RPC messages of a parsed body: a batch's members, or the one it is. */
export function messagesOf(body) {
  return Array.isArray(body) ? body : [body];
}

/**
 * What one HTTP request counts as. `body` is the parsed body, undefined when there is none
 * or it did not parse. Each message of a batch counts; a request with no message counts as
 * one. A POST or DELETE holds an in-flight place until its response ends.
 */
export function workOf(method, body) {
  const messages = messagesOf(body);
  return {
    requests: Math.max(1, messages.length),
    toolCalls: messages.filter((message) => message?.method === 'tools/call').length,
    countInFlight: method === 'POST' || method === 'DELETE',
  };
}

/** The most items the arrays of one request may hold in total. HOSTED.md publishes it. */
export const MAX_ARRAY_ITEMS = 1000;

/**
 * True when the arrays anywhere in a parsed body hold more than `max` items in total, a
 * batch's messages among them. It stops once past `max`, and it keeps its own list of what
 * is left to read, so the depth of a body does not matter.
 */
export function holdsTooManyItems(body, max = MAX_ARRAY_ITEMS) {
  let items = 0;
  const left = [body];
  while (left.length > 0) {
    const value = left.pop();
    if (value === null || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      items += value.length;
      if (items > max) return true;
    }
    for (const inner of Object.values(value)) left.push(inner);
  }
  return false;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SWEEP_EVERY = MINUTE;
const MAX_CALLERS = 100_000;

function plural(n, one, many) {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

function refusal(limit, retryAfterSeconds, settings, tooBig = false) {
  const rule = {
    requests_per_minute: `at most ${plural(settings.perMinute, 'MCP request', 'MCP requests')} a minute`,
    tool_calls_per_minute: `at most ${plural(settings.toolCallsPerMinute, 'tool call', 'tool calls')} a minute`,
    requests_per_day: `at most ${plural(settings.perDay, 'MCP request', 'MCP requests')} a day`,
    in_flight: `at most ${plural(settings.inFlight, 'request', 'requests')} at once`,
  }[limit];
  const next = tooBig
    ? 'This one request holds more messages than that; send fewer at once.'
    : `Try again in ${plural(retryAfterSeconds, 'second', 'seconds')}.`;
  return {
    limit,
    retryAfterSeconds,
    message: `Rate limit: this server answers ${rule} from one address. ${next} Limits: ${STATEMENT_URL}`,
  };
}

export class CallerLimiter {
  #callers = new Map();
  #now;
  #lastSweep;

  constructor(now = Date.now) {
    this.#now = now;
    this.#lastSweep = now();
  }

  /**
   * Count one HTTP request (`work`, from workOf). Refused: nothing is counted. Admitted with
   * `countInFlight`: the caller holds one of its in-flight places until `release` (safe to
   * call more than once).
   */
  admit(caller, work, settings) {
    const now = this.#now();
    this.#sweep(now);
    let counts = this.#callers.get(caller);
    if (!counts) {
      counts = { minuteStart: now, minute: 0, tools: 0, dayStart: now, day: 0, inFlight: 0 };
      this.#callers.set(caller, counts);
    }
    if (now - counts.dayStart >= DAY) Object.assign(counts, { dayStart: now, day: 0 });
    if (now - counts.minuteStart >= MINUTE) Object.assign(counts, { minuteStart: now, minute: 0, tools: 0 });

    const secondsLeft = (start, span) => Math.max(1, Math.ceil((start + span - now) / 1000));
    const refuse = (limit, seconds, tooBig) => ({ refusal: refusal(limit, seconds, settings, tooBig), release() {} });
    if (counts.day + work.requests > settings.perDay) {
      return refuse('requests_per_day', secondsLeft(counts.dayStart, DAY), work.requests > settings.perDay);
    }
    if (counts.minute + work.requests > settings.perMinute) {
      return refuse('requests_per_minute', secondsLeft(counts.minuteStart, MINUTE), work.requests > settings.perMinute);
    }
    if (work.toolCalls > 0 && counts.tools + work.toolCalls > settings.toolCallsPerMinute) {
      return refuse('tool_calls_per_minute', secondsLeft(counts.minuteStart, MINUTE), work.toolCalls > settings.toolCallsPerMinute);
    }
    if (work.countInFlight && counts.inFlight >= settings.inFlight) return refuse('in_flight', 1);

    counts.day += work.requests;
    counts.minute += work.requests;
    counts.tools += work.toolCalls;
    if (!work.countInFlight) return { release() {} };
    counts.inFlight += 1;
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        counts.inFlight -= 1;
      },
    };
  }

  /** Callers being tracked. */
  size() {
    return this.#callers.size;
  }

  /**
   * Forget callers whose day has ended and who hold nothing in flight, at most once a minute.
   * At MAX_CALLERS, forget the oldest days first, down to 90% of it, so a full table is not
   * sorted again on every new caller.
   */
  #sweep(now) {
    if (now - this.#lastSweep < SWEEP_EVERY && this.#callers.size < MAX_CALLERS) return;
    this.#lastSweep = now;
    for (const [caller, counts] of this.#callers) {
      if (counts.inFlight === 0 && now - counts.dayStart >= DAY) this.#callers.delete(caller);
    }
    if (this.#callers.size < MAX_CALLERS) return;
    const idle = [...this.#callers].filter(([, c]) => c.inFlight === 0).sort(([, a], [, b]) => a.dayStart - b.dayStart);
    for (const [caller] of idle.slice(0, this.#callers.size - Math.floor(MAX_CALLERS * 0.9))) this.#callers.delete(caller);
  }
}
