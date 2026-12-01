import { promises as fs } from 'fs';
import { extname, join } from 'path';
import { toResponseInit } from './response';
import { matchesPathPrefix } from './router';
import { BunResponse } from './types';

export interface StaticEntry {
  prefix: string;
  root: string;
  index: string;
  /**
   * Serve through Bun's native `{ dir }` route instead of this module's
   * classic path. Opt-in: the semantics differ (see `serveNativeStatic`),
   * but the entry no longer forces the manual `fetch` dispatcher.
   */
  native: boolean;
  /**
   * What a classic mount does with a path that has a segment starting with
   * `.` — `serve-static`'s option, with its default `'ignore'`: treat it as
   * missing (fall through to routes), `'deny'` answers 403, `'allow'` serves
   * it. A native root is answered by Bun, which serves dotfiles.
   */
  dotfiles: StaticDotfiles;
}

export type StaticDotfiles = 'allow' | 'deny' | 'ignore';

/**
 * Filesystem errors that mean "this path names no file", not "the server is
 * broken": a segment under a regular file (`/s/file.txt/x`) is `ENOTDIR`, an
 * over-long segment `ENAMETOOLONG`. Both used to surface as a 500.
 */
const MISSING_FILE_CODES = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG']);

function isMissingFile(err: unknown): boolean {
  return MISSING_FILE_CODES.has((err as NodeJS.ErrnoException)?.code ?? '');
}

/** `/static/` → `/static`; `/` and `''` stay the root. */
export function normalizeStaticPrefix(prefix: string): string {
  const withSlash = prefix.startsWith('/') ? prefix : '/' + prefix;
  const trimmed = withSlash.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

export const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

export interface StaticMatch {
  entry: StaticEntry;
  /** Suffix exactly as it appeared in the URL — still percent-encoded. */
  rawRel: string;
}

/**
 * Every mount whose prefix covers this path, in registration order.
 *
 * Returning *all* of them is the point: `serve-static` mounts chain through
 * `next()`, so two roots on the same prefix are tried in turn and the second
 * answers what the first doesn't have. This used to return the first match
 * only, which made every later mount on a shared prefix dead weight.
 */
export function matchStatic(
  staticAssets: StaticEntry[],
  pathname: string,
): StaticMatch[] {
  const out: StaticMatch[] = [];
  for (const entry of staticAssets) {
    const prefix = entry.prefix === '/' ? '' : entry.prefix;
    // `/static` must match `/static`, `/static/`, `/static/foo`, but NOT
    // `/static-admin/foo`.
    if (prefix && !matchesPathPrefix(pathname, prefix)) continue;
    out.push({ entry, rawRel: pathname.slice(prefix.length) || '/' });
  }
  return out;
}

function finishEmpty(res: BunResponse, status: number): void {
  res.statusCode = status;
  res.finished = true;
  res.headersSent = true;
  res._resolve(new Response(null, toResponseInit(res.headers, status)));
}

/**
 * Serve a file from a static entry. Returns `true` when the request was
 * handled (file served, 304, or 403 on traversal). Returns `false` on a miss
 * (no such file / path is a directory) so the caller can fall through to
 * route dispatch.
 *
 * Validators (`ETag` / `Last-Modified` and the conditional 304) use the same
 * formula as the native `{ dir }` route, so a client that saw one mode and
 * then the other revalidates instead of re-downloading.
 */
export async function serveStatic(
  matched: StaticMatch,
  res: BunResponse,
  req?: { headers: Record<string, unknown> },
): Promise<boolean> {
  // Percent-decode before the path touches the filesystem — a file named
  // "my file.txt" arrives as "my%20file.txt", and without this every asset with
  // a space or a non-ASCII character in its name was unreachable through a
  // classic mount while the native one served it fine.
  //
  // `decodeStaticSuffix` is the same per-segment decode the native route uses,
  // and it doubles as the traversal guard: it rejects `.`, `..`, an empty
  // segment, and any escape (`%2F`, `%00`, `\`) that would let the decoded path
  // address a file outside the root. That check has to live *with* the decode —
  // the old `normalize()`-based guard was only sound because nothing was
  // decoded, so decoding without replacing it would have opened `%2e%2e%2f`.
  const segments = decodeStaticSuffix(matched.rawRel);
  if (segments === null) {
    finishEmpty(res, 403);
    return true;
  }
  // `send` decides on the requested path's own segments (the index file it
  // appends doesn't count), and its default hides `.env`, `.git/config` & co.
  // Classic mounts used to serve them.
  if (segments.some(seg => seg.startsWith('.'))) {
    if (matched.entry.dotfiles === 'deny') {
      finishEmpty(res, 403);
      return true;
    }
    if (matched.entry.dotfiles !== 'allow') return false;
  }
  // A trailing slash (including the bare prefix, which `matchStatic` reports as
  // `/`) asks for the directory's index file.
  if (matched.rawRel.endsWith('/')) segments.push(matched.entry.index);

  const filePath = join(matched.entry.root, ...segments);
  try {
    const stat = await fs.stat(filePath);
    if (stat.isDirectory()) {
      return false;
    }
    if (typeof Bun === 'undefined' || typeof Bun.file !== 'function') {
      finishEmpty(res, 500);
      return true;
    }
    const etag = fileEtag(stat.size, stat.mtimeMs);
    const lastModified = new Date(Math.floor(stat.mtimeMs / 1000) * 1000).toUTCString();
    if (req) {
      const inm = headerOf(req, 'if-none-match');
      if (inm && weakMatch(inm, etag)) {
        notModified(res, etag, lastModified);
        return true;
      }
      // RFC 9110 §13.1.3: `If-Modified-Since` only applies when the request
      // carries no `If-None-Match`. Deliberate — do not "fix" into an `||`.
      const ims = headerOf(req, 'if-modified-since');
      if (!inm && ims) {
        const since = Date.parse(ims);
        if (!Number.isNaN(since) && Math.floor(stat.mtimeMs / 1000) * 1000 <= since) {
          notModified(res, etag, lastModified);
          return true;
        }
      }
    }

    const file = Bun.file(filePath);
    const ext = extname(filePath).toLowerCase();
    // The table pins the long-standing labels for the common types; anything
    // else takes Bun's own lookup (`.mjs`, `.webp`, `.woff2`, …), which used to
    // go out as `application/octet-stream` — and a browser refuses to run a
    // module script labelled that way.
    const mime = STATIC_MIME[ext] ?? (file.type || 'application/octet-stream');
    res.headers['content-type'] = mime;
    res.headers['content-length'] = String(stat.size);
    res.headers.etag = etag;
    res.headers['last-modified'] = lastModified;
    res.headers['accept-ranges'] = 'bytes';
    res.finished = true;
    res.headersSent = true;
    res._resolve(new Response(file, toResponseInit(res.headers, res.statusCode || 200)));
    return true;
  } catch (err) {
    if (isMissingFile(err)) return false;
    throw err;
  }
}

// ─── native (`Bun.serve({ routes: { '/p/*': { dir } } })`) emulation ────────
//
// The native route only exists on the hot path. Everything that Bun's matcher
// leaves to `fetch` — a path the dir route never sees, or the whole app once
// middleware/CORS force the manual dispatcher — has to behave *identically*
// here, or the two dispatchers would disagree. So this mirrors Bun 1.4's
// documented contract: decode the suffix once, reject non-canonical paths with
// 404, weak `ETag` + `Last-Modified` + conditional 304, `301` to the
// trailing-slash form for a directory, `index.html` inside it, 404 for a miss
// (no fallthrough to route dispatch), and no method gate.
//
// `decodeStaticSuffix()` below is no longer native-only: the classic mount runs
// the same decode-and-reject pass. The two modes differ only in the status for
// a rejected path — 403 classic (its long-standing contract), 404 native
// (Bun's) — and in what a *miss* means: fallthrough to routes vs a hard 404.

/** `/` → `/*`, `/static` → `/static/*` — the only shape Bun's `dir` accepts. */
export function bunDirRoutePath(prefix: string): string {
  const clean = prefix === '/' || prefix === '' ? '' : prefix.replace(/\/+$/, '');
  return clean + '/*';
}

/**
 * Percent-decode one path suffix the way Bun's dir route does: exactly once,
 * per segment, rejecting anything non-canonical. Returns `null` when the path
 * must 404 — an empty, `.` or `..` segment, or an escape (`%2F`, `%00`, `\`)
 * that would let the decoded path address a file the router never matched.
 */
export function decodeStaticSuffix(rawRel: string): string[] | null {
  const out: string[] = [];
  for (const rawSeg of rawRel.split('/')) {
    if (rawSeg === '') continue;
    let seg: string;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (seg === '.' || seg === '..' || seg === '') return null;
    if (seg.includes('/') || seg.includes('\\') || seg.includes('\0')) return null;
    out.push(seg);
  }
  return out;
}

/** Bun's weak validator: `W/"<size-hex>-<mtime-seconds-hex>"`. */
export function fileEtag(size: number, mtimeMs: number): string {
  return `W/"${size.toString(16)}-${Math.floor(mtimeMs / 1000).toString(16)}"`;
}

function weakMatch(ifNoneMatch: string, etag: string): boolean {
  const bare = (v: string) => v.trim().replace(/^W\//, '');
  if (ifNoneMatch.trim() === '*') return true;
  return ifNoneMatch.split(',').some(v => bare(v) === bare(etag));
}

function notModified(
  res: BunResponse,
  etag: string,
  lastModified: string,
  contentType?: string,
): void {
  res.headers.etag = etag;
  res.headers['last-modified'] = lastModified;
  // Bun's native dir route keeps `content-type` on a 304; the classic mount
  // drops it, the way `serve-static` does. Each mode stays self-consistent
  // across both dispatchers, which is the property that matters.
  if (contentType) res.headers['content-type'] = contentType;
  finishEmpty(res, 304);
}

function redirect(res: BunResponse, location: string): void {
  res.headers.location = location;
  finishEmpty(res, 301);
}

function headerOf(
  req: { headers: Record<string, unknown> },
  name: string,
): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : Array.isArray(v) ? (v[0] as string) : undefined;
}

/**
 * Slow-path twin of Bun's `{ dir }` route. Always settles the response — a
 * miss is a hard 404, never a fallthrough, because that is what the native
 * route does once it has matched the prefix.
 */
export async function serveNativeStatic(
  matched: StaticMatch,
  req: { method: string; headers: Record<string, unknown> },
  res: BunResponse,
  pathname: string,
  search = '',
): Promise<void> {
  const segments = decodeStaticSuffix(matched.rawRel);
  if (segments === null) return finishEmpty(res, 404);

  const filePath = join(matched.entry.root, ...segments);
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(filePath);
  } catch (err) {
    if (isMissingFile(err)) return finishEmpty(res, 404);
    throw err;
  }

  let target = filePath;
  let targetStat = stat;
  if (stat.isDirectory()) {
    // A directory addressed without the trailing slash redirects, so the
    // relative links inside the index page resolve against the right base.
    if (!matched.rawRel.endsWith('/')) return redirect(res, pathname + '/' + search);
    target = join(filePath, matched.entry.index);
    try {
      targetStat = await fs.stat(target);
    } catch {
      return finishEmpty(res, 404);
    }
    if (targetStat.isDirectory()) return finishEmpty(res, 404);
  }

  const etag = fileEtag(targetStat.size, targetStat.mtimeMs);
  const lastModified = new Date(
    Math.floor(targetStat.mtimeMs / 1000) * 1000,
  ).toUTCString();

  if (typeof Bun === 'undefined' || typeof Bun.file !== 'function') {
    return finishEmpty(res, 500);
  }
  const file = Bun.file(target);
  // Take the content type from `Bun.file` rather than our own table so both
  // dispatchers label the same file identically — including on a 304, which
  // Bun's own dir route answers with the type still attached.
  const contentType =
    file.type || STATIC_MIME[extname(target).toLowerCase()] || 'application/octet-stream';

  const inm = headerOf(req, 'if-none-match');
  if (inm && weakMatch(inm, etag))
    return notModified(res, etag, lastModified, contentType);
  // RFC 9110 §13.1.3: `If-Modified-Since` is only consulted when the request
  // carries no `If-None-Match`. Deliberate — do not "fix" into an `||`.
  const ims = headerOf(req, 'if-modified-since');
  if (!inm && ims) {
    const since = Date.parse(ims);
    if (!Number.isNaN(since) && Math.floor(targetStat.mtimeMs / 1000) * 1000 <= since) {
      return notModified(res, etag, lastModified, contentType);
    }
  }

  res.headers['content-type'] = contentType;
  res.headers.etag = etag;
  res.headers['last-modified'] = lastModified;
  res.headers['accept-ranges'] = 'bytes';
  res.finished = true;
  res.headersSent = true;
  // No explicit content-length: Bun derives it, and rewrites it for a 206 when
  // the request carried a `Range` (1.4.0+ handles that for `Bun.file` bodies).
  res._resolve(new Response(file, toResponseInit(res.headers, res.statusCode || 200)));
}
