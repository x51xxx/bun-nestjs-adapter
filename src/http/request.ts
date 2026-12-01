import { EventEmitter } from 'events';
import { Readable } from 'stream';
import { parseCookies } from './cookies';
import { BunRequest, EMPTY_PARAMS, EMPTY_QUERY } from './types';

/**
 * Eager headers map — Bun's `Headers.forEach()` is a tight native loop (5-15
 * entries for a normal request, ~200 ns total) and produces a Proxy-free
 * plain object that JIT can optimise inline-cache against. Replaces an
 * earlier `Proxy(Headers)` shim whose per-trap `.get()` overhead beat the
 * upfront copy as soon as any handler read more than one header.
 *
 * Keys are normalised to lowercase since Bun's `Headers` already iterates
 * in canonical lowercase form.
 */
export function buildHeaders(rawHeaders: Headers): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  rawHeaders.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export function parseQuery(search: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = Object.create(null);
  const params = new URLSearchParams(search);
  params.forEach((value, key) => {
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[key] = [existing, value];
  });
  return out;
}

/**
 * `req.socket` stand-in. There is no Node socket under Bun, but two bits of
 * Nest core reach for one: `SseStream.commitHeaders()` pokes
 * `setKeepAlive`/`setNoDelay`, and since Nest 12
 * `RouterResponseController.sse()` picks `request.socket ?? response` as its
 * disconnect source and subscribes with `.once('close', …)`. So the socket has
 * to share the request's emitter rather than be a frozen no-op singleton.
 */
export function makeNoopSocket(emitter: EventEmitter) {
  return {
    setKeepAlive: () => {},
    setNoDelay: () => {},
    setTimeout: () => {},
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
    removeListener: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
  };
}

/**
 * Strip the port from a `Host` header. An IPv6 literal is bracketed
 * (`[::1]:3000`), so splitting on the first `:` returned `'['`; Express keeps
 * the brackets and returns `[::1]`.
 */
function hostnameOf(host: string): string {
  if (host.charCodeAt(0) === 0x5b) {
    // 0x5b = '['
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(0, end + 1);
  }
  const colon = host.indexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
}

/**
 * The Node `Readable` a request body is exposed as, created on first use. Kept
 * under a symbol so the shim's own surface stays Express-shaped.
 */
const BODY_STREAM = Symbol('bun-nestjs-adapter.bodyStream');

type StreamableRequest = BunRequest & {
  [BODY_STREAM]?: Readable;
  emit(event: string | symbol, ...args: unknown[]): boolean;
  readableEnded?: boolean;
  complete?: boolean;
};

/**
 * The body as a Node stream, so code written against `http.IncomingMessage`
 * can `req.pipe()` it — Multer above all, which `FileInterceptor` from
 * `@nestjs/platform-express` runs as `req.pipe(busboy)`. A body that is gone
 * already (parsed by the adapter, or taken by a custom Multer `streamHandler`
 * that read `req.bunRequest.body` itself) reads as empty, the way an
 * `IncomingMessage` a body parser drained does.
 *
 * A stream error — the client went away mid-upload — is re-emitted on the
 * request for whoever listens there (Multer does), and dropped otherwise: the
 * abort reaches the request as `'close'` anyway, and an unheard `'error'`
 * would take the process down.
 */
function bodyStream(req: StreamableRequest): Readable {
  const existing = req[BODY_STREAM];
  if (existing) return existing;
  const body = req.bunRequest.body;
  const stream =
    body && !req.bunRequest.bodyUsed && !body.locked
      ? Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0])
      : Readable.from([]);
  stream.on('error', err => {
    try {
      req.emit('error', err);
    } catch {
      // Nobody listens for 'error' on the request.
    }
  });
  stream.once('end', () => {
    req.readableEnded = true;
    req.complete = true;
  });
  req[BODY_STREAM] = stream;
  return stream;
}

/*
 * The `IncomingMessage` stream methods Multer calls. Module-level and bound
 * through `this`, so a request that never streams pays a property write, not a
 * closure. There is deliberately no `read()`: `isNodeReadable()` (streaming.ts)
 * keys on `pipe` + `read`, and a request is not a response body.
 */
function requestPipe<T extends NodeJS.WritableStream>(
  this: StreamableRequest,
  destination: T,
  options?: { end?: boolean },
): T {
  return bodyStream(this).pipe(destination, options);
}

/**
 * Multer's `done()` runs `req.unpipe(busboy)` and `req.resume()` on every
 * request — success, limit or abort — so these must exist even when the body
 * was never piped (a custom `streamHandler` that fed busboy itself).
 */
function requestUnpipe(
  this: StreamableRequest,
  destination?: NodeJS.WritableStream,
): StreamableRequest {
  this[BODY_STREAM]?.unpipe(destination);
  return this;
}

/** Flowing with no `'data'` listener discards the rest of the body: a drain. */
function requestResume(this: StreamableRequest): StreamableRequest {
  this[BODY_STREAM]?.resume();
  return this;
}

function requestPause(this: StreamableRequest): StreamableRequest {
  this[BODY_STREAM]?.pause();
  return this;
}

/** Adapter state the request builders need — passed by value, no class coupling. */
export interface RequestShimContext {
  bodyParserEnabled: boolean;
  rawBodyEnabled: boolean;
  cookieSecret: string | null;
  /**
   * When true, `req.ip` prefers the left-most `X-Forwarded-For` entry over the
   * real peer address. Off by default: the header is client-controlled, so
   * trusting it unconditionally lets anyone forge the key that rate limiters
   * and audit logs are built on. Enable via `setTrustProxy(true)` when the app
   * genuinely sits behind a proxy that rewrites the header.
   */
  trustProxy: boolean;
  /**
   * Largest body the parser reads, in bytes; `null` (the default) reads any
   * size Bun accepts (`maxRequestBodySize`, 128 MB unless configured). Set via
   * `new BunHttpAdapter({ bodyLimit })`.
   */
  bodyLimit: number | null;
}

/**
 * The body was larger than `bodyLimit`. The dispatcher answers it with 413, as
 * `body-parser` does for its `limit`.
 */
export class BodyTooLargeError extends Error {
  override readonly name = 'PayloadTooLargeError';
  constructor(readonly limit: number) {
    super('request entity too large');
  }
}

const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
};

/** `1024`, `'100kb'`, `'1.5mb'` → bytes (1024-based, like `body-parser`'s `limit`). */
export function parseByteSize(value: number | string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError(`Invalid body limit: ${value}`);
    }
    return Math.floor(value);
  }
  const m = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?\s*$/i.exec(value);
  if (!m) throw new TypeError(`Invalid body limit: '${value}'`);
  return Math.floor(Number(m[1]) * SIZE_UNITS[(m[2] ?? 'b').toLowerCase()]);
}

/**
 * Read a body, giving up as soon as it passes `limit` bytes. Counting the
 * chunks rather than trusting `Content-Length` is what covers a chunked upload,
 * which declares no length at all. `null` = over the limit.
 */
async function readLimited(raw: Request, limit: number): Promise<Buffer | null> {
  const stream = raw.body;
  if (!stream) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/** Bun's peer-address lookup, available on both dispatch paths. */
export interface RequestIpSource {
  requestIP(req: Request): { address: string } | null;
}

/**
 * Resolve the client IP lazily — `server.requestIP()` is a native call we don't
 * want on the hot path for the (many) handlers that never read `req.ip`.
 *
 * IPv4-mapped IPv6 (`::ffff:127.0.0.1`) is unwrapped so the value matches what
 * the Express adapter reports.
 */
function makeIpGetter(
  raw: Request,
  headers: Record<string, string>,
  ctx: RequestShimContext,
  server: RequestIpSource | undefined,
): () => string {
  let cached: string | undefined;
  return () => {
    if (cached !== undefined) return cached;
    if (ctx.trustProxy) {
      const forwarded = headers['x-forwarded-for'];
      if (forwarded) {
        const first = forwarded.split(',', 1)[0].trim();
        if (first) return (cached = first);
      }
    }
    const address = server?.requestIP(raw)?.address;
    cached = address ? address.replace(/^::ffff:/, '') : '127.0.0.1';
    return cached;
  };
}

export interface ParsedBody {
  body: unknown;
  rawBody?: Buffer;
  /**
   * The `SyntaxError` a malformed JSON payload produced. Reported rather than
   * swallowed: `body-parser` answers 400 for this, and silently handing the
   * handler `undefined` turned a bad payload into a confusing DTO-validation
   * failure further down (or, on a route with no validation, into nothing at
   * all). The dispatcher maps it to the same `BadRequestException`
   * platform-express ends up with.
   */
  error?: Error;
}

const NO_BODY: ParsedBody = Object.freeze({ body: undefined });

function asSyntaxError(err: unknown): Error {
  return err instanceof Error ? err : new SyntaxError(String(err));
}

/** `body-parser`'s default `type: 'application/json'`, charset params included. */
function isJsonContentType(contentType: string): boolean {
  return contentType.includes('application/json');
}

/**
 * `body-parser` runs with `strict: true` by default: only an object or an array
 * is a valid top-level JSON body, so `null`, `123`, `true` and `"str"` are 400s
 * even though they parse. It decides on the payload's first non-whitespace
 * character; deciding on the parsed *value* instead accepts and rejects exactly
 * the same set, and works on the fast path where we never materialise the text.
 */
function violatesStrictJson(value: unknown): boolean {
  return typeof value !== 'object' || value === null;
}

function strictJsonError(): Error {
  return new SyntaxError('Expected an object or array at the top level of the JSON body');
}

/**
 * An empty payload on a JSON route is `{}`, not "no body" — `body-parser`
 * special-cases it because sending one is such a common client-side mistake.
 * Freshly built every time: a handler may write to `req.body`.
 */
function emptyJsonBody(): ParsedBody {
  return { body: {} };
}

interface BodySource {
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/**
 * Consume and parse a request body according to content-type. Shared by the
 * manual `fetch` dispatcher and the native-routes hot path so both behave
 * identically. Multipart is never consumed here — interceptors (e.g.
 * BunFileInterceptor) read `formData()` off the original Web Request.
 *
 * JSON fast path: hand the bytes straight to Bun's native JSON parser
 * (no Buffer materialisation, no JS string allocation). Skipped when the app
 * opts into `rawBody` — we'd need the raw bytes either way.
 */
export async function parseRequestBody(
  raw: BodySource,
  contentType: string,
  rawBodyEnabled: boolean,
  contentLength?: string,
): Promise<ParsedBody> {
  const isJson = isJsonContentType(contentType);
  // The fast path skips the Buffer and the JS string entirely, but it also
  // can't tell an empty payload from a malformed one once the stream is
  // consumed — and those two have different answers (`{}` vs 400). A declared,
  // non-zero `Content-Length` rules the empty case out; without one (a chunked
  // upload) we take the buffered path, which sees the bytes and can.
  if (!rawBodyEnabled && isJson && contentLength !== undefined && contentLength !== '0') {
    try {
      const body = await raw.json();
      if (violatesStrictJson(body)) {
        return { body: undefined, error: strictJsonError() };
      }
      return { body };
    } catch (err) {
      return { body: undefined, error: asSyntaxError(err) };
    }
  }
  return parseBodyBuffer(
    Buffer.from(await raw.arrayBuffer()),
    contentType,
    rawBodyEnabled,
  );
}

/**
 * UTF-8 text of `buf`, minus a leading byte-order mark. `Request.json()` (the
 * unbuffered path) skips one, and so does body-parser; `JSON.parse` doesn't,
 * so the same payload was a 400 whenever it took the buffered path — with
 * `bodyLimit` or `rawBody` on, or chunked.
 */
function utf8WithoutBom(buf: Buffer): string {
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  return buf.toString('utf8', bom ? 3 : 0);
}

/**
 * Parse bytes already read, by content-type. The bytes stay on the request as
 * `rawBody` only in raw-body mode, as with express: kept otherwise, a buffered
 * JSON body — any body under `bodyLimit`, or a chunked one — carried a second
 * full copy of the payload for the rest of the request.
 */
function parseBodyBuffer(
  buf: Buffer,
  contentType: string,
  rawBodyEnabled: boolean,
): ParsedBody {
  const parsed = parseBufferedBody(buf, contentType, rawBodyEnabled);
  if (rawBodyEnabled || parsed.rawBody === undefined) return parsed;
  const { rawBody: _dropped, ...rest } = parsed;
  return rest;
}

function parseBufferedBody(
  buf: Buffer,
  contentType: string,
  rawBodyEnabled: boolean,
): ParsedBody {
  const isJson = isJsonContentType(contentType);
  if (buf.length === 0) {
    // An empty-but-present body must still materialise `rawBody` in rawBody
    // mode — signature/webhook verification expects an empty Buffer over a
    // missing one.
    const empty = isJson ? emptyJsonBody() : NO_BODY;
    return rawBodyEnabled ? { body: empty.body, rawBody: buf } : empty;
  }
  if (isJson) {
    try {
      const body = JSON.parse(utf8WithoutBom(buf));
      if (violatesStrictJson(body)) {
        return { body: undefined, rawBody: buf, error: strictJsonError() };
      }
      return { body, rawBody: buf };
    } catch (err) {
      // `rawBody` still goes through — a webhook verifier wants the bytes even
      // when they don't parse.
      return { body: undefined, rawBody: buf, error: asSyntaxError(err) };
    }
  }
  if (contentType.includes('application/x-www-form-urlencoded')) {
    // `parseQuery` rather than `Object.fromEntries`: the latter keeps only the
    // last value, so `a=1&a=2` collapsed to `'2'` in the body while the query
    // string parser — right here in this file — correctly produced `['1','2']`.
    // Express (via qs) gives the array; the two parsers now agree.
    return { body: parseQuery(buf.toString('utf8')), rawBody: buf };
  }
  if (contentType.startsWith('text/')) {
    return { body: buf.toString('utf8'), rawBody: buf };
  }
  return { body: buf, rawBody: buf };
}

/**
 * Decide whether this request has a body worth parsing, and parse it. The one
 * gate both dispatch paths go through — they used to carry their own copies of
 * these conditions, which is precisely how the request shims drifted apart in
 * the first place (see H3 in AUDIT.md).
 *
 * Skipped for GET/HEAD, for multipart (left for interceptors to read via
 * `req.bunRequest.formData()`), and for an empty non-JSON payload. An empty
 * *JSON* payload is not skipped: it resolves to `{}`.
 */
export async function resolveRequestBody(
  raw: Request,
  method: string,
  headers: Record<string, string>,
  ctx: RequestShimContext,
): Promise<ParsedBody> {
  if (!ctx.bodyParserEnabled) return NO_BODY;
  if (method === 'GET' || method === 'HEAD') return NO_BODY;
  const ctype = headers['content-type'] ?? '';
  if (ctype.startsWith('multipart/')) return NO_BODY;
  const isJson = isJsonContentType(ctype);
  const len = headers['content-length'];
  // No body at all — but a JSON route still gets `{}`, the way body-parser
  // hands one back for a request that declared the type and sent nothing.
  if (!raw.body) return isJson ? emptyJsonBody() : NO_BODY;
  if (!ctx.rawBodyEnabled && !isJson && len === '0') return NO_BODY;
  const limit = ctx.bodyLimit;
  if (limit === null) return parseRequestBody(raw, ctype, ctx.rawBodyEnabled, len);
  // A declared length over the limit is refused unread; anything else is read
  // with a running count, so a chunked or lying upload stops at the limit too.
  if (len !== undefined && Number(len) > limit) {
    return { body: undefined, error: new BodyTooLargeError(limit) };
  }
  const buf = await readLimited(raw, limit);
  if (buf === null) return { body: undefined, error: new BodyTooLargeError(limit) };
  return parseBodyBuffer(buf, ctype, ctx.rawBodyEnabled);
}

/**
 * Parse the body into `req.body` / `req.rawBody` / `req.bodyParseError`.
 * Mutates in place — Nest's route-params factory reads the fields
 * synchronously after this resolves.
 */
export async function maybeParseBody(
  req: BunRequest,
  raw: Request,
  ctx: RequestShimContext,
): Promise<void> {
  const parsed = await resolveRequestBody(raw, req.method, req.headers, ctx);
  if (parsed.body !== undefined) req.body = parsed.body;
  if (parsed.rawBody !== undefined) req.rawBody = parsed.rawBody;
  if (parsed.error !== undefined) req.bodyParseError = parsed.error;
  if (parsed !== NO_BODY || raw.bodyUsed) markBodyConsumed(req);
}

/**
 * Tell express's body parsers the body has been read. `getInstance().post(
 * '/hook', json(), handler)` ran `json()`, which waits for `data`/`end` events
 * the request shim never emits — the request hung. body-parser 2 skips a
 * request `on-finished` calls finished (`complete` and no longer `readable`),
 * body-parser 1 one flagged `_body`; both then leave `req.body` as parsed here.
 */
function markBodyConsumed(req: BunRequest): void {
  const flags = req as BunRequest & {
    complete?: boolean;
    readable?: boolean;
    _body?: boolean;
  };
  flags.complete = true;
  flags.readable = false;
  flags._body = true;
}

/** Bun's native-route request: a Web `Request` with `params` filled by the matcher. */
export interface NativeRouteRequest extends Request {
  params?: Record<string, string>;
}

/**
 * The one place a `BunRequest` is constructed. Both dispatch paths funnel
 * through it so the shim can't drift again: the native-routes fast path and
 * the manual `fetch` dispatcher differ only in where `params` comes from and
 * in *when* the body is parsed — never in which Node-isms are present.
 *
 * (Before this was unified, only the fast path grafted on the EventEmitter and
 * `socket`, so `RouterResponseController.sse()` — which calls
 * `request.on('close', …)` unconditionally — 500'd on every app that had any
 * middleware, static mount or CORS registered.)
 */
function createRequestShim(
  raw: Request,
  method: string,
  pathname: string,
  fullPath: string,
  headers: Record<string, string>,
  query: Record<string, string | string[]>,
  params: Record<string, string>,
  body: unknown,
  rawBody: Buffer | undefined,
  ctx: RequestShimContext,
  server: RequestIpSource | undefined,
): BunRequest {
  const hostHeader = headers['host'];
  const hostname = hostHeader ? hostnameOf(hostHeader) : '';
  const parsedCookies = parseCookies(headers['cookie'], ctx.cookieSecret);
  const ipGetter = makeIpGetter(raw, headers, ctx, server);

  const reqEmitter = new EventEmitter();
  // Bridge Bun's AbortSignal → Node-style 'close' event so that
  // RouterResponseController.sse() can subscribe via `req.on('close', …)`.
  if (raw.signal && !raw.signal.aborted) {
    raw.signal.addEventListener('abort', () => reqEmitter.emit('close'), {
      once: true,
    });
  }

  const req: BunRequest = {
    method,
    url: fullPath,
    originalUrl: fullPath,
    baseUrl: '',
    path: pathname,
    hostname,
    get ip() {
      return ipGetter();
    },
    headers,
    params,
    query,
    body,
    rawBody,
    cookies: parsedCookies.cookies,
    signedCookies: parsedCookies.signedCookies,
    // Original Web Request — exposed under a non-`raw` key so it doesn't
    // collide with Nest core's Fastify-style `(req as any).raw || req`
    // fallback used in router-execution-context.ts (SSE / render paths).
    bunRequest: raw,
    get(name: string) {
      return headers[name.toLowerCase()];
    },
    header(name: string) {
      return headers[name.toLowerCase()];
    },
  };
  // Extra Node-isms Nest core touches outside the BunRequest contract.
  Object.assign(req, {
    on: reqEmitter.on.bind(reqEmitter),
    once: reqEmitter.once.bind(reqEmitter),
    off: reqEmitter.off.bind(reqEmitter),
    removeListener: reqEmitter.off.bind(reqEmitter),
    emit: reqEmitter.emit.bind(reqEmitter),
    // SseStream's commitHeaders touches `req.socket.setKeepAlive/setNoDelay`,
    // and Nest 12's sse() listens for 'close' on it — see makeNoopSocket().
    socket: makeNoopSocket(reqEmitter),
    pipe: requestPipe,
    unpipe: requestUnpipe,
    resume: requestResume,
    pause: requestPause,
  });
  return req;
}

/**
 * Convert a Bun.serve route request (already carries `.params`) into the shim
 * our handlers expect. Body parsing stays lazy: `req.body` is filled in by
 * `maybeParseBody()` before handler invocation when the route can have one.
 */
export function buildNativeRouteRequest(
  bunReq: NativeRouteRequest,
  ctx: RequestShimContext,
  server?: RequestIpSource,
): BunRequest {
  const headers = buildHeaders(bunReq.headers);
  const url = bunReq.url;
  const queryStart = url.indexOf('?', 8);
  const pathStart = url.indexOf('/', 8);
  const pathname =
    pathStart === -1
      ? '/'
      : queryStart === -1
        ? url.slice(pathStart)
        : url.slice(pathStart, queryStart);
  const query = queryStart === -1 ? EMPTY_QUERY : parseQuery(url.slice(queryStart + 1));
  const fullPath = url.slice(pathStart === -1 ? 0 : pathStart);

  return createRequestShim(
    bunReq,
    bunReq.method,
    pathname,
    fullPath,
    headers,
    query,
    bunReq.params ?? EMPTY_PARAMS,
    undefined,
    undefined,
    ctx,
    server,
  );
}

/**
 * Build the request shim for the manual `fetch` dispatcher. `pathname`,
 * `fullPath` and `queryStart` are pre-computed by the caller's cheap URL
 * split so the raw URL is only scanned once.
 */
export async function buildFetchRequest(
  raw: Request,
  pathname: string,
  fullPath: string,
  rawUrl: string,
  queryStart: number,
  ctx: RequestShimContext,
  server?: RequestIpSource,
  /** `false` leaves the body for a later `maybeParseBody()` (security hooks run first). */
  parseBody = true,
): Promise<BunRequest> {
  const method = raw.method;
  const headers = buildHeaders(raw.headers);

  const query =
    queryStart === -1 ? EMPTY_QUERY : parseQuery(rawUrl.slice(queryStart + 1));

  // Same gate as the native-routes hot path — one function, so the two
  // dispatchers cannot disagree about what counts as a body.
  const parsed = parseBody
    ? await resolveRequestBody(raw, method, headers, ctx)
    : NO_BODY;
  const body = parsed.body;
  const rawBody = parsed.rawBody;
  const bodyParseError = parsed.error;

  const req = createRequestShim(
    raw,
    method,
    pathname,
    fullPath,
    headers,
    query,
    EMPTY_PARAMS,
    body,
    rawBody,
    ctx,
    server,
  );
  if (bodyParseError !== undefined) req.bodyParseError = bodyParseError;
  if (parsed !== NO_BODY || raw.bodyUsed) markBodyConsumed(req);
  return req;
}
