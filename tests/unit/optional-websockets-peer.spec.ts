/**
 * Regression for audit 2026-11-16 · M14 — the package root re-exports the WS
 * adapter, and its static `import { AbstractWsAdapter } from '@nestjs/websockets'`
 * made the built bundle fail to load without that *optional* peer — HTTP-only
 * consumers included.
 *
 * The suite itself can't observe this: the tsconfig `paths` redirect always
 * resolves `@nestjs/websockets`. So this pins the source-level invariant that
 * prevents it — nothing under `src/` may import a *value* from
 * `@nestjs/websockets`; the WS adapter `require`s its base class lazily. (The
 * end-to-end check — load `dist/` from a directory without the package — is
 * described in AUDIT.md.)
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

const SRC = join(import.meta.dir, '..', '..', 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

describe('audit M14 — @nestjs/websockets stays optional', () => {
  it('no source file imports a value from @nestjs/websockets', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      const imports = text.matchAll(
        /^\s*(import|export)\s+(type\s+)?[^;]*?from\s+['"]@nestjs\/websockets[^'"]*['"]/gm,
      );
      for (const m of imports) {
        if (!m[2]) offenders.push(`${file}: ${m[0].trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // Type-only imports vanish from the JS but not from the generated `.d.ts`:
  // the root declaration then names the peer, and an HTTP-only consumer with
  // `skipLibCheck: false` gets TS2307. The WS adapter declares the shapes it
  // needs locally instead.
  it('no source file imports even a type from @nestjs/websockets', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      const imports = text.matchAll(
        /^\s*(import|export)\s+[^;]*?from\s+['"]@nestjs\/websockets[^'"]*['"]/gm,
      );
      for (const m of imports) offenders.push(`${file}: ${m[0].trim()}`);
    }
    expect(offenders).toEqual([]);
  });
});
