/**
 * Whether `err` — thrown by `require(pkg)` — means `pkg` itself is not
 * installed, as opposed to an installed package failing while it loads (a
 * missing dependency of its own, a peer-version mismatch, a syntax error).
 * Only the first deserves "install it"; telling a user to install a package
 * they already have sends them the wrong way.
 *
 * Kept apart from `bun-ws-adapter.ts` so it can be tested without the optional
 * peer: the test suite always resolves `@nestjs/websockets`.
 */
export function isMissingPackageError(err: unknown, pkg: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (typeof message !== 'string') return false;
  // A `bun build --compile` executable built without the package: its bundled
  // `require` throws this, with no `code`.
  if (message === `Cannot require module ${pkg}`) return true;
  if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') return false;
  // "Cannot find module 'pkg'" (require) / "Cannot find package 'pkg'" (import).
  // A dependency of `pkg` that is missing names *that* module instead — and a
  // deep path inside `pkg` (`pkg/dist/x`) is a broken install, not a missing one.
  return new RegExp(`Cannot find (?:module|package) ['"]${escapeRegExp(pkg)}['"]`).test(
    message,
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
