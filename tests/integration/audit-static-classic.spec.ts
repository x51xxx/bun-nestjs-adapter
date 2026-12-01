/**
 * Regressions for audit 2026-11-16, classic static mounts:
 *
 *   * H10 — dotfiles were served: `GET /s/.env` and `/s/.git/config` answered
 *     200, where `serve-static` (via `send`'s `dotfiles: 'ignore'`) answers 404.
 *     Now `'ignore'` by default, with `'deny'` / `'allow'` honoured.
 *   * M11 — a trailing-slash prefix (`prefix: '/s/'`, the express form) 404'd
 *     every file on the classic mount while the native route served them.
 *   * M12 — `ENOTDIR` (`/s/file.txt/x`) and `ENAMETOOLONG` were a 500.
 *   * M13 — the MIME table knew a dozen extensions; `.mjs` went out as
 *     `application/octet-stream`, which a browser refuses to run as a module.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Controller, Get, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BunHttpAdapter } from '../../src';

@Controller()
class FallbackController {
  @Get('s/.env')
  env() {
    return 'route-not-file';
  }
}

@Module({ controllers: [FallbackController] })
class AppModule {}

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'bun-adapter-static-'));
  writeFileSync(join(root, '.env'), 'SECRET=1');
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), '[core]');
  mkdirSync(join(root, '.well-known'));
  writeFileSync(join(root, '.well-known', 'security.txt'), 'Contact: x');
  writeFileSync(join(root, 'file.txt'), 'plain');
  writeFileSync(join(root, 'app.mjs'), 'export {}');
  writeFileSync(join(root, 'font.woff2'), 'w');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function boot(options: Record<string, unknown>) {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
  (app as any).useStaticAssets(root, options);
  await app.init();
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };
  return { app, base: `http://127.0.0.1:${port}` };
}

describe('audit H10 — classic static dotfiles', () => {
  const apps: { close(): Promise<void> }[] = [];
  afterAll(async () => Promise.all(apps.map(a => a.close())));

  async function get(options: Record<string, unknown>, path: string) {
    const { app, base } = await boot(options);
    apps.push(app);
    const res = await fetch(base + path);
    return { status: res.status, body: await res.text() };
  }

  it('ignores them by default: a miss that falls through to routes', async () => {
    expect((await get({ prefix: '/s' }, '/s/.git/config')).status).toBe(404);
    // `ignore` is a miss, not a 404 of its own — a route on the path still runs.
    expect(await get({ prefix: '/s' }, '/s/.env')).toEqual({
      status: 200,
      body: 'route-not-file',
    });
  });

  it("'deny' answers 403", async () => {
    expect((await get({ prefix: '/s', dotfiles: 'deny' }, '/s/.env')).status).toBe(403);
  });

  it("'allow' serves them — the way to publish /.well-known/", async () => {
    expect(
      await get({ prefix: '/s', dotfiles: 'allow' }, '/s/.well-known/security.txt'),
    ).toEqual({ status: 200, body: 'Contact: x' });
  });
});

describe('audit M11–M13 — classic static paths and types', () => {
  let app: { close(): Promise<void> };
  let base: string;

  beforeAll(async () => {
    ({ app, base } = await boot({ prefix: '/s/' }));
  });
  afterAll(async () => app.close());

  it('a trailing-slash prefix serves its files', async () => {
    const res = await fetch(`${base}/s/file.txt`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('plain');
  });

  it('a path below a regular file is a miss, not a 500', async () => {
    expect((await fetch(`${base}/s/file.txt/x`)).status).toBe(404);
  });

  it('an over-long segment is a miss, not a 500', async () => {
    expect((await fetch(`${base}/s/${'a'.repeat(300)}`)).status).toBe(404);
  });

  it('labels a module script and a font by their type', async () => {
    const mjs = await fetch(`${base}/s/app.mjs`);
    expect(mjs.headers.get('content-type')).toContain('javascript');
    const font = await fetch(`${base}/s/font.woff2`);
    expect(font.headers.get('content-type')).toBe('font/woff2');
  });
});
