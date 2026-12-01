/**
 * Regressions from the review of the 2026-11-16 audit changes:
 *
 *   * Nest 12.5 marks exact middleware paths with a trailing `$` (`/api$` for
 *     `forRoutes('*')` under a global prefix). Read literally, nothing matched
 *     `GET /api`, so the middleware — an auth guard, say — never ran there.
 *   * `getInstance().use(path, mw1, mw2)` treated `mw2` as the path test of a
 *     new third parameter of the router's `use()`; `mw1` never ran.
 *   * `getInstance().get/post(path, mw, handler)` registered `mw` only.
 *   * A failed `listen()` on a port a gateway handed over left that gateway
 *     with no server at all.
 *   * `@nestjs/websockets` failing to load was reported as "install it".
 *   * `bodyLimit: null` threw at construction.
 *   * `origin: true` without an Origin header answered `*` with no `Vary`.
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
import { MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { BunHttpAdapter, BunWsAdapter } from '../../src';
import { isMissingPackageError } from '../../src/http/optional-peer';
import { compileMiddlewarePath } from '../../src/http/router';

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

describe('compileMiddlewarePath — the `$` exact marker', () => {
  it('strips the marker and matches exactly, whatever the method', () => {
    for (const exact of [false, true]) {
      const matches = compileMiddlewarePath('/api$', exact);
      expect(matches('/api')).toBe(true);
      expect(matches('/api/')).toBe(true);
      expect(matches('/api/x')).toBe(false);
      expect(matches('/apix')).toBe(false);
    }
  });

  it('keeps a real trailing `$` (escaped by Nest as `$/`) literal', () => {
    const matches = compileMiddlewarePath('/price$/', false);
    expect(matches('/price$')).toBe(true);
    expect(matches('/price$/eur')).toBe(true);
    expect(matches('/price')).toBe(false);
  });
});

describe('forRoutes("*") under a global prefix', () => {
  let app: any;
  let base: string;
  const hits: string[] = [];

  @Injectable()
  class RecordMiddleware implements NestMiddleware {
    use(req: { url: string }, _res: unknown, next: () => void) {
      hits.push(new URL(req.url, 'http://x').pathname);
      next();
    }
  }

  @Controller()
  class RootController {
    @Get()
    root() {
      return 'root';
    }
    @Get('x')
    x() {
      return 'x';
    }
  }

  @Module({ controllers: [RootController] })
  class AppModule {
    configure(consumer: MiddlewareConsumer) {
      consumer.apply(RecordMiddleware).forRoutes('*');
    }
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    app.setGlobalPrefix('api');
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  });
  afterAll(async () => app.close());

  for (const path of ['/api', '/api/', '/api/x']) {
    it(`runs the middleware once for ${path}`, async () => {
      hits.length = 0;
      const res = await fetch(base + path);
      await res.arrayBuffer();
      expect(res.status).toBe(200);
      expect(hits).toEqual([path]);
    });
  }
});

describe('getInstance() takes every handler of an express-style registration', () => {
  let app: any;
  let base: string;
  const order: string[] = [];
  const tag = (name: string) => (_req: unknown, _res: unknown, next: () => void) => {
    order.push(name);
    next();
  };

  beforeAll(async () => {
    @Module({})
    class EmptyModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [EmptyModule],
    }).compile();
    app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    const instance = app.getHttpAdapter().getInstance();
    instance.use('/graphql', tag('cors'), [tag('json')], (_req: any, res: any) => {
      order.push('apollo');
      res.send('graphql');
    });
    instance.post('/hook', tag('parse'), (_req: any, res: any) => res.send('hooked'));
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  });
  afterAll(async () => app.close());

  it('use(path, mw1, [mw2], handler) runs them all, in order', async () => {
    order.length = 0;
    const res = await fetch(`${base}/graphql`, { method: 'POST' });
    expect(await res.text()).toBe('graphql');
    expect(order).toEqual(['cors', 'json', 'apollo']);
  });

  it('post(path, mw, handler) reaches the handler', async () => {
    order.length = 0;
    const res = await fetch(`${base}/hook`, { method: 'POST' });
    expect(await res.text()).toBe('hooked');
    expect(order).toEqual(['parse']);
  });
});

describe('route chains through the native route map', () => {
  let app: any;
  let base: string;

  beforeAll(async () => {
    @Module({})
    class EmptyModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [EmptyModule],
    }).compile();
    app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    const instance = app.getHttpAdapter().getInstance();
    const mark = (req: any, _res: unknown, next: () => void) => {
      req.marked = true;
      next();
    };
    instance.get('/early', mark, (req: any, res: any) => res.send(`early:${req.marked}`));
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    instance.get('/late', mark, (req: any, res: any) => res.send(`late:${req.marked}`));
  });
  afterAll(async () => app.close());

  it('serves a chain registered before listen()', async () => {
    expect(await (await fetch(`${base}/early`)).text()).toBe('early:true');
  });

  it('serves a chain registered after listen()', async () => {
    expect(await (await fetch(`${base}/late`)).text()).toBe('late:true');
  });
});

describe('a failed listen() gives a handed-over gateway its server back', () => {
  it('the gateway keeps answering on its own port', async () => {
    const port = freePort();

    @WebSocketGateway(port, { path: '/ws' })
    class Gateway {
      @SubscribeMessage('ping')
      ping(@MessageBody() data: unknown) {
        return { event: 'pong', data };
      }
    }

    @Module({ providers: [Gateway] })
    class AppModule {}

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const adapter = new BunHttpAdapter();
    const app = moduleRef.createNestApplication(adapter, { logger: false });
    app.useWebSocketAdapter(new BunWsAdapter(app));
    await app.init();
    try {
      // TEST-NET-1: not an address of this host, so the bind fails.
      await expect(app.listen(port, '192.0.2.1')).rejects.toThrow();
      expect(adapter.wsPortClaims.has(port)).toBe(true);
      expect(adapter.wsPaths.has('/ws')).toBe(false);

      const reply = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        const timer = setTimeout(() => reject(new Error('timeout')), 2000);
        ws.onopen = () => ws.send(JSON.stringify({ event: 'ping', data: 1 }));
        ws.onmessage = ev => {
          clearTimeout(timer);
          resolve(JSON.parse(String(ev.data)));
          ws.close();
        };
        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error('upgrade failed'));
        };
      });
      expect(reply).toEqual({ event: 'pong', data: 1 });
    } finally {
      await app.close();
    }
  });
});

describe('isMissingPackageError', () => {
  const PKG = '@nestjs/websockets';

  it('is true for the package itself not being installed', () => {
    expect(
      isMissingPackageError(
        Object.assign(new Error(`Cannot find module '${PKG}'\nRequire stack: …`), {
          code: 'MODULE_NOT_FOUND',
        }),
        PKG,
      ),
    ).toBe(true);
    expect(
      isMissingPackageError(
        Object.assign(new Error(`Cannot find package '${PKG}' imported from x`), {
          code: 'ERR_MODULE_NOT_FOUND',
        }),
        PKG,
      ),
    ).toBe(true);
  });

  it('is true for a `bun build --compile` executable built without it', () => {
    expect(isMissingPackageError(new Error(`Cannot require module ${PKG}`), PKG)).toBe(
      true,
    );
    expect(isMissingPackageError(new Error('Cannot require module rxjs'), PKG)).toBe(
      false,
    );
  });

  it('is false for a missing dependency of the package, or any other failure', () => {
    expect(
      isMissingPackageError(
        Object.assign(new Error(`Cannot find module 'rxjs'`), {
          code: 'MODULE_NOT_FOUND',
        }),
        PKG,
      ),
    ).toBe(false);
    expect(
      isMissingPackageError(
        Object.assign(new Error(`Cannot find module '${PKG}/dist/index.js'`), {
          code: 'MODULE_NOT_FOUND',
        }),
        PKG,
      ),
    ).toBe(false);
    expect(isMissingPackageError(new SyntaxError('Unexpected token'), PKG)).toBe(false);
    expect(isMissingPackageError(undefined, PKG)).toBe(false);
  });
});

describe('bodyLimit: null', () => {
  it('means no limit instead of throwing at construction', () => {
    expect(() => new BunHttpAdapter({ bodyLimit: null as never })).not.toThrow();
  });
});

describe('CORS Vary follows the configured origin, not the emitted header', () => {
  @Controller()
  class CorsController {
    @Get('x')
    x() {
      return 'ok';
    }
  }

  @Module({ controllers: [CorsController] })
  class CorsModule {}

  async function headersFor(cors: unknown, init: RequestInit = {}) {
    const moduleRef = await Test.createTestingModule({ imports: [CorsModule] }).compile();
    const app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    app.enableCors(cors as never);
    await app.init();
    await app.listen(0, '127.0.0.1');
    try {
      const { port } = app.getHttpServer().address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/x`, init);
      await res.arrayBuffer();
      return {
        acao: res.headers.get('access-control-allow-origin'),
        vary: res.headers.get('vary'),
      };
    } finally {
      await app.close();
    }
  }

  it('origin: true without an Origin header still varies', async () => {
    expect(await headersFor({ origin: true, credentials: true })).toEqual({
      acao: '*',
      vary: 'Origin',
    });
  });

  it('a function answering a literal `*` still varies (it may refuse others)', async () => {
    const res = await headersFor(
      { origin: (_o: string, cb: (e: null, v: string) => void) => cb(null, '*') },
      { headers: { origin: 'https://a.example' } },
    );
    expect(res).toEqual({ acao: '*', vary: 'Origin' });
  });
});
