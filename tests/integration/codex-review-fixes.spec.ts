/**
 * Regressions from the codex review of the audit + review fixes:
 *
 *   * Nest < 12.5 doesn't escape a route path that really ends in `$`, so a
 *     bare `$` is the exact-path marker only next to a wildcard sibling.
 *   * One middleware mounted on overlapping paths (`/api$` + `/api/*`) ran
 *     twice for `/api/` on Nest versions that don't skip repeats themselves.
 *   * `forRoutes('admin/:id')` matched but the middleware saw no `req.params`.
 *   * A CORS delegate's refusal (`origin: false`) sent no `Vary: Origin`, and
 *     still answered `OPTIONS` itself instead of letting routing have it.
 *   * An `async` CORS delegate that rejected hung the request.
 *   * A direct `adapter.listen()` that threw skipped the WS-claim rollback.
 *   * JSON with a UTF-8 BOM was a 400 on the buffered (`bodyLimit`) path.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import {
  Body,
  Controller,
  Get,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
  Options,
  Post,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { BunHttpAdapter, BunWsAdapter, type CorsOptions } from '../../src';
import { __setNestEscapesTrailingDollar } from '../../src/http/nest-version';

type Mw = (req: any, res: any, next: () => void) => void;
type Entry = { match(pathname: string): Record<string, string> | null };

function middlewareOf(adapter: BunHttpAdapter): Entry[] {
  return (adapter as unknown as { router: { middleware: Entry[] } }).router.middleware;
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

describe('a trailing `$` on Nest without the `$/` escape', () => {
  afterEach(() => __setNestEscapesTrailingDollar(undefined));

  it('stays literal on its own', () => {
    __setNestEscapesTrailingDollar(false);
    const adapter = new BunHttpAdapter();
    const register = adapter.createMiddlewareFactory(-1 as never);
    register('/price$', (() => {}) as Mw);
    const [entry] = middlewareOf(adapter);
    expect(entry.match('/price$')).not.toBeNull();
    expect(entry.match('/price')).toBeNull();
  });

  it('is the exact marker next to a wildcard for the same middleware', () => {
    __setNestEscapesTrailingDollar(false);
    const adapter = new BunHttpAdapter();
    const register = adapter.createMiddlewareFactory(-1 as never);
    const mw: Mw = () => {};
    register('/api$', mw);
    register('/api/*', mw);
    const [exact, wildcard] = middlewareOf(adapter);
    expect(exact.match('/api')).not.toBeNull();
    expect(exact.match('/api/x')).toBeNull();
    expect(wildcard.match('/api/x')).not.toBeNull();
  });

  it('a wildcard of another middleware does not make it a marker', () => {
    __setNestEscapesTrailingDollar(false);
    const adapter = new BunHttpAdapter();
    const register = adapter.createMiddlewareFactory(-1 as never);
    register('/api$', (() => {}) as Mw);
    register('/api/*', (() => {}) as Mw);
    expect(middlewareOf(adapter)[0].match('/api')).toBeNull();
  });

  it('is always the marker on Nest ≥ 12.5', () => {
    const adapter = new BunHttpAdapter();
    adapter.createMiddlewareFactory(-1 as never)('/api$', (() => {}) as Mw);
    expect(middlewareOf(adapter)[0].match('/api')).not.toBeNull();
  });
});

describe('middleware mounted on overlapping paths runs once per request', () => {
  let app: any;
  let base: string;
  let runs = 0;

  beforeAll(async () => {
    @Controller()
    class ApiController {
      @Get('api')
      root() {
        return 'root';
      }
    }
    @Module({ controllers: [ApiController] })
    class AppModule {}
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const adapter = new BunHttpAdapter();
    app = moduleRef.createNestApplication(adapter, { logger: false });
    // What Nest < 12.5 hands the adapter for forRoutes('*') under prefix `api`,
    // with no run-once guard of its own around the callback.
    const register = adapter.createMiddlewareFactory(-1 as never);
    const count: Mw = (_req, _res, next) => {
      runs++;
      next();
    };
    register('/api$', count);
    register('/api/*', count);
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  });
  afterAll(async () => app.close());

  for (const path of ['/api', '/api/', '/api/x']) {
    it(path, async () => {
      runs = 0;
      await (await fetch(base + path)).arrayBuffer();
      expect(runs).toBe(1);
    });
  }

  it('app.use() of one function twice still runs it twice, as express', async () => {
    @Module({})
    class EmptyModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [EmptyModule],
    }).compile();
    const twice = moduleRef.createNestApplication(new BunHttpAdapter(), {
      logger: false,
    });
    let n = 0;
    const mw: Mw = (_req, _res, next) => {
      n++;
      next();
    };
    twice.use(mw);
    twice.use(mw);
    await twice.init();
    await twice.listen(0, '127.0.0.1');
    try {
      const { port } = twice.getHttpServer().address() as { port: number };
      await (await fetch(`http://127.0.0.1:${port}/anything`)).arrayBuffer();
      expect(n).toBe(2);
    } finally {
      await twice.close();
    }
  });
});

describe('forRoutes() pattern middleware sees the params it captured', () => {
  let app: any;
  let base: string;
  let seen: unknown;

  beforeAll(async () => {
    @Injectable()
    class ParamsMiddleware implements NestMiddleware {
      use(req: { params: unknown }, _res: unknown, next: () => void) {
        seen = { ...(req.params as object) };
        next();
      }
    }
    @Controller('admin')
    class AdminController {
      @Get(':id/edit')
      edit() {
        return 'edit';
      }
    }
    @Module({ controllers: [AdminController] })
    class AppModule {
      configure(consumer: MiddlewareConsumer) {
        consumer.apply(ParamsMiddleware).forRoutes('admin/:id');
      }
    }
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  });
  afterAll(async () => app.close());

  it('decoded, on the request and on a sub-path', async () => {
    seen = undefined;
    const res = await fetch(`${base}/admin/a%20b/edit`);
    expect(await res.text()).toBe('edit');
    expect(seen).toEqual({ id: 'a b' });
  });
});

describe('CORS delegate edges', () => {
  let app: any;
  let base: string;
  const ALLOWED = 'https://good.example';

  beforeAll(async () => {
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
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    app.enableCors(
      async (
        req: { headers: Record<string, string> },
        cb: (e: Error | null, o?: CorsOptions) => void,
      ) => {
        const origin = req.headers.origin;
        if (origin === 'https://reject.example') throw new Error('lookup failed');
        cb(null, origin === ALLOWED ? { origin: true } : { origin: false });
      },
    );
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  });
  afterAll(async () => app.close());

  it('a refusal varies by Origin', async () => {
    const res = await fetch(`${base}/x`, { headers: { origin: 'https://evil.example' } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('vary')).toBe('Origin');
  });

  it('an allowed origin varies by Origin once', async () => {
    const res = await fetch(`${base}/x`, { headers: { origin: ALLOWED } });
    expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED);
    expect(res.headers.get('vary')).toBe('Origin');
  });

  it('a refusal lets OPTIONS through to routing', async () => {
    const res = await fetch(`${base}/own`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://evil.example',
        'access-control-request-method': 'POST',
      },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('own-options');
    expect(res.headers.get('access-control-allow-methods')).toBeNull();
  });

  it('an async delegate that rejects goes to the error handler', async () => {
    const res = await Promise.race([
      fetch(`${base}/x`, { headers: { origin: 'https://reject.example' } }),
      Bun.sleep(2000).then(() => null),
    ]);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(500);
    expect(res!.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('a direct adapter.listen() that throws gives the gateway its server back', () => {
  it('restores the claim and the standalone server', async () => {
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
      // No `'error'` listener and no callback: the failed bind throws.
      expect(() => adapter.listen(port, '192.0.2.1')).toThrow();
      expect(adapter.wsPortClaims.has(port)).toBe(true);

      const reply = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        const timer = setTimeout(() => reject(new Error('timeout')), 2000);
        ws.onopen = () => ws.send(JSON.stringify({ event: 'ping', data: 2 }));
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
      expect(reply).toEqual({ event: 'pong', data: 2 });
    } finally {
      await app.close();
    }
  });
});

describe('JSON with a UTF-8 BOM on the buffered path', () => {
  let app: any;
  let base: string;

  beforeAll(async () => {
    @Controller()
    class EchoController {
      @Post('echo')
      echo(@Body() body: unknown) {
        return body;
      }
    }
    @Module({ controllers: [EchoController] })
    class AppModule {}
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication(new BunHttpAdapter({ bodyLimit: '1kb' }), {
      logger: false,
    });
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  });
  afterAll(async () => app.close());

  it('parses, as without a limit', async () => {
    const body = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode('{"a":1}'),
    ]);
    const res = await fetch(`${base}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ a: 1 });
  });
});
