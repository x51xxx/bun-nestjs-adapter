import { Logger } from '@nestjs/common';
import { BunRequest, BunResponse } from './types';

/** Every non-function shape `origin` accepts, in options or from a callback. */
export type CorsStaticOrigin = string | boolean | RegExp | Array<string | RegExp>;

/** The `cors` package's node-style callback: `callback(null, true)`. */
export type CorsOriginCallback = (err: Error | null, origin?: CorsStaticOrigin) => void;

/**
 * CORS options accepted by `BunHttpAdapter.enableCors()`. Semantics match
 * @nestjs/platform-express + the `cors` package.
 *
 * `origin` accepts **two** function shapes, told apart by arity:
 *
 *   * `(requestOrigin, callback) => void` — the `cors` package contract, which
 *     is what Nest's own documentation shows. Must invoke `callback`
 *     *synchronously*; an async lookup can't be awaited here (the header has to
 *     be on the response before dispatch) and is warned about, not silently
 *     dropped.
 *   * `(req) => origin` — this adapter's original one-argument form, handed the
 *     whole request shim and returning the value directly.
 *
 * TypeScript cannot pick a contextual signature out of a union of function
 * types with different arities, so the one-argument form needs its parameter
 * annotated — `origin: (req: BunRequest) => …` — under `noImplicitAny`. The
 * two-argument form infers normally (its arity rules the other signature out).
 */
export interface CorsOptions {
  origin?:
    | CorsStaticOrigin
    | ((requestOrigin: string, callback: CorsOriginCallback) => void)
    | ((req: BunRequest) => CorsStaticOrigin | null | undefined);
  methods?: string | string[];
  credentials?: boolean;
  allowedHeaders?: string | string[];
  exposedHeaders?: string | string[];
  maxAge?: number;
  /**
   * Hand the preflight on to normal routing instead of ending it here. The
   * preflight headers are still applied, so an `@Options()` handler owns the
   * status and the body. Mirrors `cors` / `@fastify/cors`; default `false`.
   */
  preflightContinue?: boolean;
  /**
   * Status for a preflight this middleware ends itself. `cors`'s default is
   * `204`; `200` is the usual workaround for legacy browsers that choke on a
   * bodyless 204.
   */
  optionsSuccessStatus?: number;
}

/**
 * Nest's `CorsOptionsDelegate`: `enableCors((req, callback) => …)` decides the
 * options per request. Nest passes it to the adapter as-is.
 */
export type CorsOptionsDelegate = (
  req: BunRequest,
  callback: (err: Error | null, options?: CorsOptions) => void,
) => void;

/** Run a delegate for one request. A missing options object means the defaults. */
export function resolveCorsDelegate(
  delegate: CorsOptionsDelegate,
  req: BunRequest,
): Promise<CorsOptions> {
  return new Promise<CorsOptions>((resolve, reject) => {
    try {
      const ret: unknown = delegate(req, (err, options) =>
        err ? reject(err) : resolve(options ?? {}),
      );
      // An `async` delegate whose lookup rejects before it calls back: the
      // rejection lives on the returned promise, out of the `try`'s reach —
      // the request would hang and the process see an unhandled rejection.
      if (ret && typeof (ret as PromiseLike<unknown>).then === 'function') {
        (ret as PromiseLike<unknown>).then(undefined, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

/** Append a token to `Vary`, once. */
export function appendVary(res: BunResponse, token: string): void {
  const h = res.headers;
  const existing = h['vary'];
  if (existing === undefined) {
    h['vary'] = token;
    return;
  }
  const values = Array.isArray(existing) ? existing : [existing];
  const lower = token.toLowerCase();
  const present = values.some(v =>
    v.split(',').some(part => {
      const p = part.trim().toLowerCase();
      return p === lower || p === '*';
    }),
  );
  if (present) return;
  h['vary'] = Array.isArray(existing) ? [...existing, token] : `${existing}, ${token}`;
}

/**
 * Whether the answer for this `origin` value depends on the request's Origin —
 * and so needs `Vary: Origin` whether or not the origin was allowed. The `cors`
 * package sends it for everything but a literal `'*'`; a cache that stored a
 * *refused* response without it would hand that header-less response to an
 * allowed origin later.
 */
function variesByOrigin(value: CorsStaticOrigin | null | undefined): boolean {
  if (value === false || value === null || value === undefined) return false;
  return value !== '*';
}

const logger = new Logger('BunHttpAdapter');
/** Warn once per process — this is a config mistake, not a per-request event. */
let warnedAsyncOrigin = false;

/**
 * Reduce any static `origin` value to the header to emit, or `undefined` to
 * emit none. Shared by the plain-option path and both function shapes, so a
 * callback that answers `[/\.example\.com$/]` behaves exactly like the same
 * value passed inline.
 *
 *   * `true`             → echo the request's Origin (or `*` when absent)
 *   * `string`           → verbatim — `'*'` included, with or without
 *                          `credentials`. The browser refuses `*` on a
 *                          credentialed request, which is the point: this used
 *                          to echo the Origin instead, so the *default* origin
 *                          plus `credentials: true` let every site read
 *                          credentialed responses. `cors` sends the literal `*`
 *                          too; to allow credentials, name the origins (or
 *                          pass `origin: true` to reflect them deliberately).
 *   * `RegExp` / array   → echo the request's Origin when it matches
 *   * `false` / nullish  → no header
 */
function resolveStaticOrigin(
  value: CorsStaticOrigin | null | undefined,
  reqOrigin: string | undefined,
): string | undefined {
  if (value === true) return reqOrigin ?? '*';
  if (value === false || value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (value instanceof RegExp) {
    return reqOrigin && value.test(reqOrigin) ? reqOrigin : undefined;
  }
  if (Array.isArray(value)) {
    if (!reqOrigin) return undefined;
    return value.some(o => (o instanceof RegExp ? o.test(reqOrigin) : o === reqOrigin))
      ? reqOrigin
      : undefined;
  }
  return undefined;
}

/**
 * Write the CORS headers for one request.
 *
 * `isPreflight` decides *which* headers, exactly as the `cors` package splits
 * them: `Allow-Methods`, `Allow-Headers` and `Max-Age` describe a future
 * request and belong on the preflight only, while `Allow-Origin`,
 * `Allow-Credentials` and `Expose-Headers` describe this one and go on both.
 * Emitting the preflight set on every response — which this used to do — is
 * bytes on the wire that no browser reads.
 */
/**
 * `origin: false` (or `null`) turns CORS off for the request: `cors` then calls
 * `next()` without writing a header, so an `OPTIONS` reaches routing like any
 * other request instead of being answered as a preflight.
 */
export function corsDisabled(options: CorsOptions | true): boolean {
  return options !== true && (options.origin === false || options.origin === null);
}

export function applyCorsHeaders(
  req: BunRequest,
  res: BunResponse,
  options: CorsOptions | true,
  isPreflight = false,
): void {
  const opts: CorsOptions = options === true ? {} : options;
  const h = res.headers;
  const reqOrigin = req.headers['origin'];

  const rawOrigin = opts.origin ?? '*';
  const credentials = !!opts.credentials;

  let originHeader: string | undefined;
  let vary = false;
  if (typeof rawOrigin === 'function') {
    // A function decides per request, so the answer depends on Origin — even
    // when this one answered a literal `'*'`. `cors` drops `Vary` for that,
    // but a function that allows `*` for some origins and refuses others would
    // then let a shared cache hand the `*` reply to an origin it refuses.
    vary = true;
    // Arity tells the two contracts apart. A `cors`-style function declares
    // `(requestOrigin, callback)`; ours declares `(req)`. Getting this wrong
    // used to mean the `cors` shape — the one Nest's docs show — was called
    // with the request object and returned `undefined`, so no
    // `Access-Control-Allow-Origin` was emitted at all and CORS was silently
    // off while every *other* CORS header still went out.
    if (rawOrigin.length >= 2) {
      const fn = rawOrigin as (origin: string, cb: CorsOriginCallback) => void;
      let called = false;
      try {
        // `cors` hands the raw header through, which is `undefined` when the
        // request carries no Origin; mirror that rather than inventing ''.
        fn(reqOrigin as string, (err, allow) => {
          called = true;
          if (err) return;
          originHeader = resolveStaticOrigin(allow, reqOrigin);
        });
      } catch {
        // swallow — caller's CORS function shouldn't break the response.
      }
      if (!called && !warnedAsyncOrigin) {
        warnedAsyncOrigin = true;
        logger.warn(
          'enableCors({ origin }) did not invoke its callback synchronously. ' +
            'Async origin resolution is not supported — the ' +
            'Access-Control-Allow-Origin header is omitted for such requests.',
        );
      }
    } else {
      const fn = rawOrigin as (req: BunRequest) => CorsStaticOrigin | null | undefined;
      try {
        const allow = fn(req);
        originHeader = resolveStaticOrigin(allow, reqOrigin);
      } catch {
        // swallow — caller's CORS function shouldn't break the response.
      }
    }
  } else {
    originHeader = resolveStaticOrigin(rawOrigin, reqOrigin);
    vary = variesByOrigin(rawOrigin);
  }

  if (originHeader !== undefined) {
    h['access-control-allow-origin'] = originHeader;
  }
  // Tell intermediaries the response varies by Origin whenever the answer is
  // request-dependent — refused origins included — so caches don't poison
  // cross-origin clients. Decided from the configured value, not the emitted
  // header: `origin: true` falls back to `*` for a request without Origin, and
  // a cache that kept that response without `Vary` would hand the `*` to a
  // credentialed request from a real origin.
  if (vary) appendVary(res, 'Origin');

  if (credentials) h['access-control-allow-credentials'] = 'true';
  // `cors` emits Expose-Headers on both the preflight and the actual response.
  if (opts.exposedHeaders) {
    h['access-control-expose-headers'] = Array.isArray(opts.exposedHeaders)
      ? opts.exposedHeaders.join(',')
      : opts.exposedHeaders;
  }

  if (!isPreflight) return;

  h['access-control-allow-methods'] = Array.isArray(opts.methods)
    ? opts.methods.join(',')
    : (opts.methods ?? 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS');
  if (opts.allowedHeaders) {
    h['access-control-allow-headers'] = Array.isArray(opts.allowedHeaders)
      ? opts.allowedHeaders.join(',')
      : opts.allowedHeaders;
  } else {
    // No allowlist configured — reflect what the preflight asked for.
    const reqHeaders = req.headers['access-control-request-headers'];
    if (reqHeaders) h['access-control-allow-headers'] = reqHeaders;
    // Reflected, so the preflight answer depends on that header too (`cors`).
    appendVary(res, 'Access-Control-Request-Headers');
  }
  if (opts.maxAge !== undefined) {
    h['access-control-max-age'] = String(opts.maxAge);
  }
}
