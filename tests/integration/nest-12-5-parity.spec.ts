/**
 * Nest 12.5 parity, found by running upstream's security e2e specs on 12.5.1:
 *
 *   * `getRouteMatchingOptions()` — Nest ≥ 12.5 asks the adapter how its router
 *     matches paths, and matches `MiddlewareConsumer.exclude()` /
 *     `enableCsrfProtection({ exclude })` accordingly. Unimplemented, it assumed
 *     an exact matcher, so `exclude: ['hooks/github/*']` also exempted
 *     `/hooks/github/` — served by the (not excluded) `hooks/github` route.
 *   * A matched route whose path doesn't percent-decode (`/hooks/github/%`) is a
 *     400, as on express; it used to reach the handler with the raw `%`.
 *
 * Both dispatchers: no CORS keeps the native route map, `enableCors()` forces
 * the manual `fetch` path.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Controller, Get, Module, Param, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BunHttpAdapter } from '../../src';

@Controller('hooks')
class HooksController {
  @Post('github')
  root() {
    return { handler: 'github' };
  }
  @Post('github/:event')
  event(@Param('event') event: string) {
    return { handler: 'github/:event', event };
  }
  @Get('files/*path')
  file(@Param('path') path: string) {
    return { path };
  }
}

@Module({ controllers: [HooksController] })
class AppModule {}

const HOST = 'app.example';

for (const dispatcher of ['native', 'fetch'] as const) {
  describe(`Nest 12.5 parity (${dispatcher})`, () => {
    let app: any;
    let base: string;

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
      app.setGlobalPrefix('api');
      app.enableCsrfProtection({ exclude: ['hooks/github/*'] });
      if (dispatcher === 'fetch') app.enableCors();
      await app.init();
      await app.listen(0, '127.0.0.1');
      base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    });
    afterAll(async () => app.close());

    const crossSite = (path: string) =>
      fetch(base + path, {
        method: 'POST',
        headers: {
          host: HOST,
          'sec-fetch-site': 'cross-site',
          origin: 'https://github.example',
        },
      });

    it('reports how the router matches paths', () => {
      expect(app.getHttpAdapter().getRouteMatchingOptions()).toEqual({
        caseSensitive: true,
        ignoreTrailingSlash: true,
        removesTrailingSlash: false,
      });
    });

    it('a CSRF exclusion ending in a wildcard does not cover the parent route', async () => {
      expect((await crossSite('/api/hooks/github/push')).status).toBe(201);
      expect((await crossSite('/api/hooks/github')).status).toBe(403);
      expect((await crossSite('/api/hooks/github/')).status).toBe(403);
    });

    it('an undecodable param is a 400, not the raw text', async () => {
      const res = await fetch(`${base}/api/hooks/files/a%ffb`);
      expect(res.status).toBe(400);
      const bare = await fetch(`${base}/api/hooks/files/%`);
      expect(bare.status).toBe(400);
    });

    it('a decodable escape still reaches the handler decoded', async () => {
      const res = await fetch(`${base}/api/hooks/files/a%20b/c`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ path: 'a b/c' });
    });
  });
}

/**
 * `@nestjs/apollo` ≥ 14.2 registers its endpoint with
 * `httpAdapter.getInstance().all(path, expressMiddleware(...))`. The instance
 * had no verbs, so an Apollo app on the Bun adapter failed at boot with
 * "app.all is not a function".
 */
describe('getInstance() takes express-style route registrations', () => {
  let app: any;
  let base: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    const instance = app.getHttpAdapter().getInstance();
    instance.all('/integration', (req: any, res: any) =>
      res.json({ method: req.method }),
    );
    instance.get('/integration/get', (_req: any, res: any) => res.send('got'));
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    // Registered after listen(): reaches the live route map.
    instance.post('/late', (_req: any, res: any) => res.send('late'));
  });
  afterAll(async () => app.close());

  it('serves a route registered with all() for every method, exactly', async () => {
    for (const method of ['GET', 'POST', 'PUT']) {
      const res = await fetch(`${base}/integration`, { method });
      expect(await res.json()).toEqual({ method });
    }
    expect((await fetch(`${base}/integration/other`)).status).toBe(404);
  });

  it('serves get(), and a route added after listen()', async () => {
    expect(await (await fetch(`${base}/integration/get`)).text()).toBe('got');
    expect(await (await fetch(`${base}/late`, { method: 'POST' })).text()).toBe('late');
  });
});
