/**
 * Regressions from the fourth codex review:
 *
 *   * `forRoutes(Controller)` on `@Controller('users{/:id}/history')`: Nest
 *     mounts the middleware at `/users{/:id}/history/`, and the group compiler
 *     required that trailing slash, so `GET /users/history` skipped it.
 *   * `:id(\d{2})` — a regex quantifier inside an inline pattern — was read as
 *     an optional group, and the route stopped matching.
 *   * `getInstance().use(['/health', '/ready'], handler)` mounted the handler
 *     on `/`, so it answered every request.
 *   * `next('route')` from a route's only handler was a 500.
 *   * `getInstance().post('/hook', json(), handler)` hung: express's `json()`
 *     waited for stream events the request shim never emits.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  Controller,
  Get,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import express from 'express';
import { BunHttpAdapter, type BunHttpAdapterOptions } from '../../src';
import { compileMiddlewareMatcher, compilePath } from '../../src/http/router';

type Next = (err?: unknown) => void;

describe('optional groups', () => {
  it('a trailing slash after a group is optional', () => {
    const match = compileMiddlewareMatcher('/users{/:id}/history/', true);
    expect(match('/users/history')).not.toBeNull();
    expect({ ...match('/users/7/history') }).toEqual({ id: '7' });
    expect(match('/users/7/history/')).not.toBeNull();
  });

  it('a brace inside an inline param pattern is not a group', () => {
    const { regexp, keys } = compilePath('/items/:id(\\d{2})');
    expect(regexp.exec('/items/42')?.[1]).toBe('42');
    expect(keys).toEqual([{ name: 'id' }]);
    // …so the segment rules still apply to it, the optional `?` included.
    const optional = compilePath('/items/:id(\\d{2})?').regexp;
    expect(optional.test('/items')).toBe(true);
    expect(optional.exec('/items/42')?.[1]).toBe('42');
  });

  describe('forRoutes(Controller) on a controller path with a group', () => {
    let app: any;
    let base: string;
    const hits: string[] = [];

    beforeAll(async () => {
      @Injectable()
      class RecordMiddleware implements NestMiddleware {
        use(req: { url: string }, _res: unknown, next: () => void) {
          hits.push(new URL(req.url, 'http://x').pathname);
          next();
        }
      }
      @Controller('users{/:id}/history')
      class HistoryController {
        @Get()
        list() {
          return 'history';
        }
      }
      @Module({ controllers: [HistoryController] })
      class AppModule {
        configure(consumer: MiddlewareConsumer) {
          consumer.apply(RecordMiddleware).forRoutes(HistoryController);
        }
      }
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
      await app.init();
      await app.listen(0, '127.0.0.1');
      base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    });
    afterAll(async () => app.close());

    for (const path of ['/users/history', '/users/7/history']) {
      it(path, async () => {
        hits.length = 0;
        const res = await fetch(base + path);
        expect(await res.text()).toBe('history');
        expect(hits).toEqual([path]);
      });
    }
  });
});

/**
 * One app per dispatcher: clean (Bun's native route map) and with a no-op
 * `use()` middleware, which moves every request onto the `fetch` dispatcher.
 */
async function boot(
  withMiddleware: boolean,
  register: (instance: any) => void,
  options: BunHttpAdapterOptions = {},
) {
  @Controller()
  class OtherController {
    @Get('other')
    other() {
      return 'controller';
    }
  }
  @Module({ controllers: [OtherController] })
  class AppModule {}
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication(new BunHttpAdapter(options), {
    logger: false,
  });
  if (withMiddleware) app.use((_req: unknown, _res: unknown, next: () => void) => next());
  register(app.getHttpAdapter().getInstance());
  await app.init();
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };
  return { app, base: `http://127.0.0.1:${port}` };
}

const DISPATCHERS = [
  ['native route map', false],
  ['fetch dispatcher', true],
] as const;

describe('express-style registrations', () => {
  for (const [name, withMiddleware] of DISPATCHERS) {
    describe(name, () => {
      let app: any;
      let base: string;

      beforeAll(async () => {
        ({ app, base } = await boot(withMiddleware, instance => {
          instance.get(['/a', '/b'], (req: any, res: any) => res.send(`ab:${req.path}`));
          instance.get('/items/:id(\\d{2})', (req: any, res: any) =>
            res.send(req.params.id),
          );
          instance.get('/r', (_req: unknown, _res: unknown, next: Next) => next('route'));
          instance.get('/r', (_req: unknown, res: any) => res.send('second'));
          instance.get('/lone', (_req: unknown, _res: unknown, next: Next) =>
            next('route'),
          );
          instance.post('/hook', express.json(), (req: any, res: any) =>
            res.json(req.body),
          );
          instance.post('/text', express.text(), (req: any, res: any) =>
            res.send(req.body),
          );
        }));
      });
      afterAll(async () => app.close());

      it(`runs on the ${name}`, () => {
        expect(app.getHttpServer().routes !== undefined).toBe(!withMiddleware);
      });

      it('a verb with an array of paths serves each', async () => {
        expect(await (await fetch(`${base}/a`)).text()).toBe('ab:/a');
        expect(await (await fetch(`${base}/b`)).text()).toBe('ab:/b');
      });

      it('an inline pattern with a quantifier still matches', async () => {
        expect(await (await fetch(`${base}/items/42`)).text()).toBe('42');
      });

      it("next('route') from a single handler tries the next route", async () => {
        const res = await fetch(`${base}/r`);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('second');
      });

      it("next('route') with no next route is a 404, not a 500", async () => {
        const res = await fetch(`${base}/lone`);
        expect(res.status).toBe(404);
        await res.arrayBuffer();
      });

      for (const [path, type, body, expected] of [
        ['/hook', 'application/json', '{"a":1}', '{"a":1}'],
        ['/text', 'text/plain', 'hi', 'hi'],
      ] as const) {
        it(`express parser in the chain (${type}) answers`, async () => {
          const res = await Promise.race([
            fetch(base + path, {
              method: 'POST',
              headers: { 'content-type': type },
              body,
            }),
            Bun.sleep(2000).then(() => null),
          ]);
          expect(res).not.toBeNull();
          expect(await res!.text()).toBe(expected);
        });
      }
    });
  }

  it('use() with an array of paths mounts on those paths only', async () => {
    let probes = 0;
    const { app, base } = await boot(false, instance =>
      instance.use(['/health', '/ready'], (_req: unknown, res: any) => {
        probes++;
        res.send('ok');
      }),
    );
    try {
      expect(await (await fetch(`${base}/health`)).text()).toBe('ok');
      expect(await (await fetch(`${base}/ready/deep`)).text()).toBe('ok');
      expect(await (await fetch(`${base}/other`)).text()).toBe('controller');
      expect(probes).toBe(2);
    } finally {
      await app.close();
    }
  });

  it('express json() in the chain answers with bodyLimit too', async () => {
    const { app, base } = await boot(
      false,
      instance =>
        instance.post('/hook', express.json(), (req: any, res: any) =>
          res.json(req.body),
        ),
      { bodyLimit: '1kb' },
    );
    try {
      const res = await Promise.race([
        fetch(`${base}/hook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"b":2}',
        }),
        Bun.sleep(2000).then(() => null),
      ]);
      expect(res).not.toBeNull();
      expect(await res!.json()).toEqual({ b: 2 });
    } finally {
      await app.close();
    }
  });
});
