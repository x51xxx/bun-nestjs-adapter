/**
 * Facts about the installed Nest that change how the adapter reads what Nest
 * hands it. Internal — not re-exported from the package root.
 */

let escapesTrailingDollar: boolean | undefined;
/**
 * Nest ≥ 12.5 escapes a route path that really ends in `$` as `$/`, so a bare
 * trailing `$` is always its exact-path marker. Unknown versions count as
 * current.
 */
export function nestEscapesTrailingDollar(): boolean {
  if (escapesTrailingDollar === undefined) {
    escapesTrailingDollar = true;
    try {
      const { version } = require('@nestjs/core/package.json') as { version: string };
      const [major, minor] = version.split('.').map(Number);
      escapesTrailingDollar = major > 12 || (major === 12 && minor >= 5);
    } catch {}
  }
  return escapesTrailingDollar;
}

/** Test hook: pretend to run on a Nest without the `$/` escape (or reset with `undefined`). */
export function __setNestEscapesTrailingDollar(value: boolean | undefined): void {
  escapesTrailingDollar = value;
}
