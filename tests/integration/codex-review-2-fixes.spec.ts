/**
 * Regressions from the second codex review:
 *
 *   * A port-0 gateway and one on the HTTP port's explicit number at the same
 *     path: the handover dropped the second one's handlers.
 *   * Reported, not reproduced: a shared-port gateway under a native static
 *     root (`/public/ws` below `/public/*`) not upgrading on the native route
 *     map. Bun (1.4.4) hands an upgrade request past a `{ dir }` route to
 *     `fetch`, so it does; the tests below pin that on every CI runtime.
 *   * CORS options that throw when applied (`optionsSuccessStatus: 1000`) left
 *     the request pending — and `end()` had marked the response finished
 *     before building it, so the error handler couldn't answer either.
 *   * `forRoutes('files/:id')` ran its middleware on an undecodable capture.
 *   * The undecodable-escape 400 looked at the whole path, so a literal `%` in
 *     a registered route (`/label%`) was a 400 too.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { join } from 'path';
import {
  Controller,
  Get,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
  Param,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  MessageBody,
  type OnGatewayConnection,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { BunHttpAdapter, BunWsAdapter, type CorsOptions } from '../../src';

const STATIC_ROOT = join(__dirname, 'fixtures', 'own', 'static');
const NATIVE_STATIC = Bun.semver.satisfies(Bun.version, '>=1.4.0');

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

function wsRoundTrip(url: string, event: string, data: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error('timeout')), 2000);
    ws.onopen = () => ws.send(JSON.stringify({ event, data }));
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
}

describe('two gateways on one path, one of them on the HTTP port by number', () => {
  const connected: string[] = [];

  function makeModule(port: number) {
    @WebSocketGateway({ path: '/ws' })
    class SharedGateway implements OnGatewayConnection {
      handleConnection() {
        connected.push('shared');
      }
      @SubscribeMessage('a')
      a(@MessageBody() data: unknown) {
        return { event: 'from-shared', data };
      }
    }

    @WebSocketGateway(port, { path: '/ws' })
    class ExplicitGateway implements OnGatewayConnection {
      handleConnection() {
        connected.push('explicit');
      }
      @SubscribeMessage('b')
      b(@MessageBody() data: unknown) {
        return { event: 'from-explicit', data };
      }
    }

    @Module({ providers: [SharedGateway, ExplicitGateway] })
    class AppModule {}
    return AppModule;
  }

  it('both receive the connection and their own messages', async () => {
    const port = freePort();
    const moduleRef = await Test.createTestingModule({
      imports: [makeModule(port)],
    }).compile();
    const app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    app.useWebSocketAdapter(new BunWsAdapter(app));
    await app.init();
    await app.listen(port, '127.0.0.1');
    try {
      connected.length = 0;
      const url = `ws://127.0.0.1:${port}/ws`;
      expect(await wsRoundTrip(url, 'b', 1)).toEqual({ event: 'from-explicit', data: 1 });
      expect(connected.sort()).toEqual(['explicit', 'shared']);
      expect(await wsRoundTrip(url, 'a', 2)).toEqual({ event: 'from-shared', data: 2 });
    } finally {
      await app.close();
    }
  });

  it('a failed listen() takes the merged handlers back off the shared server', async () => {
    const port = freePort();
    const moduleRef = await Test.createTestingModule({
      imports: [makeModule(port)],
    }).compile();
    const adapter = new BunHttpAdapter();
    const app = moduleRef.createNestApplication(adapter, { logger: false });
    app.useWebSocketAdapter(new BunWsAdapter(app));
    await app.init();
    const shared = adapter.wsPaths.get('/ws') as unknown as {
      listenerCount(e: string): number;
    };
    const before = shared.listenerCount('connection');
    try {
      await expect(app.listen(port, '192.0.2.1')).rejects.toThrow();
      expect(shared.listenerCount('connection')).toBe(before);
      // …and the explicit gateway is back on a server of its own.
      connected.length = 0;
      expect(await wsRoundTrip(`ws://127.0.0.1:${port}/ws`, 'b', 3)).toEqual({
        event: 'from-explicit',
        data: 3,
      });
      expect(connected).toEqual(['explicit']);
    } finally {
      await app.close();
    }
  });
});

(NATIVE_STATIC ? describe : describe.skip)(
  'a shared-port gateway below a native static root',
  () => {
    let app: any;
    let base: string;

    beforeAll(async () => {
      @WebSocketGateway({ path: '/public/ws' })
      class Gateway {
        @SubscribeMessage('ping')
        ping(@MessageBody() data: unknown) {
          return { event: 'pong', data };
        }
      }
      @Module({ providers: [Gateway] })
      class AppModule {}
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
      app.useWebSocketAdapter(new BunWsAdapter(app));
      app.useStaticAssets(STATIC_ROOT, { prefix: '/public', native: true });
      await app.init();
      await app.listen(0, '127.0.0.1');
      base = `127.0.0.1:${app.getHttpServer().address().port}`;
    });
    afterAll(async () => app.close());

    it('runs on the native route map', () => {
      expect(app.getHttpServer().routes).toBeDefined();
    });

    it('upgrades', async () => {
      expect(await wsRoundTrip(`ws://${base}/public/ws`, 'ping', 1)).toEqual({
        event: 'pong',
        data: 1,
      });
    });

    it('still serves the root, and a plain GET of the gateway path is a 404', async () => {
      const file = await fetch(`http://${base}/public/data.json`);
      expect(file.status).toBe(200);
      await file.arrayBuffer();
      const plain = await fetch(`http://${base}/public/ws`);
      expect(plain.status).toBe(404);
      await plain.arrayBuffer();
    });
  },
);

describe('CORS options that throw when applied', () => {
  @Controller()
  class CorsController {
    @Get('x')
    x() {
      return 'ok';
    }
  }
  @Module({ controllers: [CorsController] })
  class CorsModule {}

  async function preflight(cors: unknown) {
    const moduleRef = await Test.createTestingModule({ imports: [CorsModule] }).compile();
    const app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    app.enableCors(cors as never);
    await app.init();
    await app.listen(0, '127.0.0.1');
    try {
      const { port } = app.getHttpServer().address() as { port: number };
      const res = await Promise.race([
        fetch(`http://127.0.0.1:${port}/x`, {
          method: 'OPTIONS',
          headers: {
            origin: 'https://a.example',
            'access-control-request-method': 'GET',
          },
        }),
        Bun.sleep(2000).then(() => null),
      ]);
      return res && { status: res.status, body: await res.text() };
    } finally {
      await app.close();
    }
  }

  it('from a delegate: an error response, not a hang', async () => {
    const res = await preflight((_req: unknown, cb: (e: null, o: CorsOptions) => void) =>
      cb(null, { origin: true, optionsSuccessStatus: 1000 }),
    );
    expect(res).not.toBeNull();
    expect(res!.status).toBe(500);
    expect(res!.body).toContain('Internal server error');
  });

  it('from static options: the same', async () => {
    const res = await preflight({ origin: true, optionsSuccessStatus: 1000 });
    expect(res).not.toBeNull();
    expect(res!.status).toBe(500);
    expect(res!.body).toContain('Internal server error');
  });
});

describe('undecodable escapes', () => {
  let ran: string[] = [];

  @Injectable()
  class RecordMiddleware implements NestMiddleware {
    use(req: { params: Record<string, string> }, _res: unknown, next: () => void) {
      ran.push(req.params.id);
      next();
    }
  }

  @Controller()
  class FilesController {
    @Get('files/:id')
    file(@Param('id') id: string) {
      return { id };
    }
    @Get('other/:id')
    other(@Param('id') id: string) {
      return { id };
    }
    @Get('label%')
    label() {
      return 'label';
    }
  }

  @Module({ controllers: [FilesController] })
  class PlainModule {}

  @Module({ controllers: [FilesController] })
  class MiddlewareModule {
    configure(consumer: MiddlewareConsumer) {
      consumer.apply(RecordMiddleware).forRoutes('files/:id');
    }
  }

  const apps: { name: string; base: string; close(): Promise<void> }[] = [];

  beforeAll(async () => {
    for (const [name, mod] of [
      ['native route map', PlainModule],
      ['fetch dispatcher', MiddlewareModule],
    ] as const) {
      const moduleRef = await Test.createTestingModule({ imports: [mod] }).compile();
      const app = moduleRef.createNestApplication(new BunHttpAdapter(), {
        logger: false,
      });
      await app.init();
      await app.listen(0, '127.0.0.1');
      const { port } = app.getHttpServer().address() as { port: number };
      apps.push({ name, base: `http://127.0.0.1:${port}`, close: () => app.close() });
    }
    expect(apps.length).toBe(2);
  });
  afterAll(async () => {
    for (const app of apps) await app.close();
  });

  for (const which of ['native route map', 'fetch dispatcher']) {
    describe(which, () => {
      const base = () => apps.find(a => a.name === which)!.base;

      it('a bad escape in a param is a 400', async () => {
        // `/other/:id` has no middleware in front: the route itself answers.
        for (const path of ['/files/%ff', '/other/%ff', '/other/100%']) {
          const res = await fetch(base() + path);
          expect(res.status).toBe(400);
          await res.arrayBuffer();
        }
      });

      it('a good one decodes', async () => {
        const res = await fetch(`${base()}/files/100%25`);
        expect(await res.json()).toEqual({ id: '100%' });
      });

      it('a literal `%` in the registered path is no reason for a 400', async () => {
        const res = await fetch(`${base()}/label%`);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('label');
      });
    });
  }

  it('forRoutes() middleware never sees an undecodable capture', async () => {
    const base = apps.find(a => a.name === 'fetch dispatcher')!.base;
    ran = [];
    const res = await fetch(`${base}/files/%ff`);
    expect(res.status).toBe(400);
    await res.arrayBuffer();
    expect(ran).toEqual([]);
    const ok = await fetch(`${base}/files/a%20b`);
    await ok.arrayBuffer();
    expect(ran).toEqual(['a b']);
  });
});
