/**
 * Regressions for audit 2026-11-16:
 *
 *   * H9 — `enableCors((req, callback) => …)`, Nest's `CorsOptionsDelegate`,
 *     was read as an options object. `.origin` of a function is `undefined`,
 *     which fell back to `*`: a delegate that refused an origin allowed every
 *     one instead, and its `credentials` / `preflightContinue` were lost.
 *   * M10 — a RegExp / array / function origin that did not match sent no
 *     `Vary: Origin`, while `cors` always does; a reflected
 *     `Access-Control-Request-Headers` sent no `Vary` for it either.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Controller, Get, Module, Options } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BunHttpAdapter, type CorsOptions } from '../../src';

@Controller()
class CorsController {
  @Get('x')
  x() {
    return 'ok';
  }
  @Options('own')
  own() {
    return 'own-options';
  }
}

@Module({ controllers: [CorsController] })
class AppModule {}

async function boot(cors: Parameters<BunHttpAdapter['enableCors']>[0]) {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
  app.enableCors(cors as never);
  await app.init();
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };
  return { app, base: `http://127.0.0.1:${port}` };
}

const ALLOWED = 'https://good.example';
const EVIL = 'https://evil.example';

describe('audit H9 — enableCors(delegate)', () => {
  let app: { close(): Promise<void> };
  let base: string;
  const seen: unknown[] = [];

  beforeAll(async () => {
    ({ app, base } = await boot(
      (
        req: { headers: Record<string, string> },
        cb: (e: Error | null, o?: CorsOptions) => void,
      ) => {
        seen.push(req.headers.origin);
        const origin = req.headers.origin;
        if (origin === 'https://boom.example') return cb(new Error('lookup failed'));
        if (origin === 'https://async.example') {
          setTimeout(() => cb(null, { origin: true }), 5);
          return;
        }
        if (origin === 'https://continue.example') {
          return cb(null, { origin: true, preflightContinue: true });
        }
        cb(
          null,
          origin === ALLOWED ? { origin: true, credentials: true } : { origin: false },
        );
      },
    ));
  });
  afterAll(async () => app.close());

  it('refuses an origin the delegate refuses — no `*`', async () => {
    const res = await fetch(`${base}/x`, { headers: { origin: EVIL } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('allows an origin the delegate allows, with its credentials', async () => {
    const res = await fetch(`${base}/x`, { headers: { origin: ALLOWED } });
    expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('vary')).toContain('Origin');
    expect(seen).toContain(ALLOWED);
  });

  it('waits for an asynchronous callback', async () => {
    const res = await fetch(`${base}/x`, {
      headers: { origin: 'https://async.example' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://async.example');
  });

  it('ends a preflight with the delegate options', async () => {
    const res = await fetch(`${base}/x`, {
      method: 'OPTIONS',
      headers: { origin: ALLOWED, 'access-control-request-method': 'POST' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED);
  });

  it('honours preflightContinue from the delegate', async () => {
    const res = await fetch(`${base}/own`, {
      method: 'OPTIONS',
      headers: { origin: 'https://continue.example' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('own-options');
  });

  it('a delegate error goes to the error handler, without CORS headers', async () => {
    const res = await fetch(`${base}/x`, { headers: { origin: 'https://boom.example' } });
    expect(res.status).toBe(500);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('audit M10 — Vary on origin-dependent answers', () => {
  const apps: { close(): Promise<void> }[] = [];
  afterAll(async () => Promise.all(apps.map(a => a.close())));

  async function vary(cors: CorsOptions, init: RequestInit = {}) {
    const { app, base } = await boot(cors);
    apps.push(app);
    const res = await fetch(`${base}/x`, init);
    return {
      vary: res.headers.get('vary'),
      acao: res.headers.get('access-control-allow-origin'),
    };
  }

  it('a RegExp origin that does not match still varies by Origin', async () => {
    expect(
      await vary({ origin: /good\.example$/ }, { headers: { origin: EVIL } }),
    ).toEqual({ vary: 'Origin', acao: null });
  });

  it('an array origin that does not match still varies by Origin', async () => {
    expect(await vary({ origin: [ALLOWED] }, { headers: { origin: EVIL } })).toEqual({
      vary: 'Origin',
      acao: null,
    });
  });

  it('a literal `*` does not vary', async () => {
    expect(await vary({}, { headers: { origin: EVIL } })).toEqual({
      vary: null,
      acao: '*',
    });
  });

  it('a reflected Access-Control-Request-Headers varies by it on the preflight', async () => {
    const res = await vary(
      { origin: [ALLOWED] },
      {
        method: 'OPTIONS',
        headers: { origin: ALLOWED, 'access-control-request-headers': 'x-token' },
      },
    );
    expect(res.vary).toBe('Origin, Access-Control-Request-Headers');
  });
});
