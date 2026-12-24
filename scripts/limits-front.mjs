/**
 * Puts the limits for each caller (scripts/caller-limits.mjs) in front of the pinned
 * server, without editing the server. Loaded by scripts/start-hosted.mjs only when
 * CALLER_LIMITS=on, before it loads the server; with the limits off this file is not
 * loaded and nothing here runs.
 *
 * HOW. The server builds an Express app and calls `app.listen(port, host)`
 * (src/transport/http.ts). An Express app takes `listen` from the prototype Express
 * exports as `express.application`, and `listen` is `http.createServer(this).listen(...)`.
 * installCallerLimits replaces that one method, so that the port is given to a small app
 * of this file's, which applies the limits at `/mcp` and hands every admitted request to
 * the server's own app.
 *
 * WHAT IS COUNTED IS WHAT THE SERVER RUNS. The server reads a body with `express.json()`.
 * This file runs the same parser, from the same package, on the same request, and counts
 * the object it leaves in `req.body`. body-parser marks a request it has read and does not
 * read it again, so the server's own `express.json()` passes that same object on. A body
 * the parser refuses (malformed, too large) counts as one request and gets the answer the
 * server's app gives it, because an Express app with no error handler of its own, as both
 * are, answers a parser's error the same way.
 *
 * A refused request is answered here and never reaches the server. Nothing is logged.
 */
import express from 'express';
import {
  CallerLimiter,
  callerAddress,
  isTrustedClient,
  limitSettings,
  messagesOf,
  workOf,
} from './caller-limits.mjs';

/** The id of a refused request's first message that has one, for the JSON-RPC error. */
function requestIdOf(body) {
  const id = messagesOf(body).find((message) => message?.id !== undefined)?.id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/** The app that applies the limits at `/mcp` and hands what it admits to `server`. */
export function limitsFront(server, env = process.env) {
  const settings = limitSettings(env);
  const limiter = new CallerLimiter();
  const parse = express.json();
  const front = express();

  front.use('/mcp', (req, res, next) => {
    if (req.method === 'OPTIONS' || isTrustedClient(req.headers, env)) return next();
    parse(req, res, (parseError) => {
      const body = parseError ? undefined : req.body;
      const { refusal, release } = limiter.admit(callerAddress(req, env), workOf(req.method, body), settings);
      if (refusal) {
        const { limit, retryAfterSeconds, message } = refusal;
        res.setHeader('Retry-After', String(retryAfterSeconds));
        res.status(429).json({ jsonrpc: '2.0', error: { code: -32000, message, data: { limit, retryAfterSeconds } }, id: requestIdOf(body) });
        return;
      }
      res.once('finish', release);
      res.once('close', release);
      // The caller can have left while its body was being read: 'close' has then been emitted already.
      if (res.destroyed) release();
      next(parseError);
    });
  });
  front.use((req, res) => server(req, res));
  return front;
}

/**
 * From here on, an Express app that listens is put behind the limits. Returns
 * `{ inFront }`, which says whether one has been.
 */
export function installCallerLimits(env = process.env) {
  const listen = express.application.listen;
  let installed = false;
  express.application.listen = function listenBehindLimits(...args) {
    installed = true;
    return listen.apply(limitsFront(this, env), args);
  };
  return { inFront: () => installed };
}
