/**
 * Regressions from the third codex review:
 *
 *   * Nest 12.5 mounts `forRoutes('*')` on `/files{/*path}` for a prefix-excluded
 *     route like `files/:id?`; the matcher split the brace group on `/` and
 *     the middleware never ran there.
 *   * `getInstance().get(path, a, b)` registered `a` and `b` as separate routes,
 *     so the manual dispatcher rebuilt `req.params` between them while the
 *     native route map shared one object.
 *   * A gateway merged onto a shared path got a one-off copy of its listeners:
 *     a later `on()` never fired, `off()` couldn't remove a copied listener, and
 *     a `once()` fired on every connection.
 *   * A buffered body — any under `bodyLimit`, a chunked or non-JSON one
 *     without — kept a second copy of its bytes as `req.rawBody` though
 *     raw-body mode was off.
 *   * (unit) the ESM/CJS bundles kept the optional peer behind esbuild's
 *     `__require`, which `bun build --compile` doesn't follow.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  Body,
  Controller,
  Get,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
  Post,
  Req,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { keepPeerRequire, restorePeerRequire } from '../../scripts/keep-peer-require';
import { BunHttpAdapter, BunWsAdapter } from '../../src';
import { compileMiddlewareMatcher } from '../../src/http/router';

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

describe('a path-to-regexp optional group across a slash', () => {
  it('compiles as one group', () => {
    const match = compileMiddlewareMatcher('/files{/*path}', false);
    expect(match('/files')).toEqual({});
    expect(match('/files/')).toEqual({});
    expect({ ...match('/files/a/b') }).toEqual({ path: 'a/b' });
    expect(match('/filesx')).toBeNull();
    const edit = compileMiddlewareMatcher('/users{/:id}/edit', true);
    expect(edit('/users/edit')).not.toBeNull();
    expect({ ...edit('/users/7/edit') }).toEqual({ id: '7' });
    expect(edit('/users/7')).toBeNull();
  });

  describe("forRoutes('*') over a prefix-excluded `files/:id?` route", () => {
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
      @Controller()
      class FilesController {
        @Get('files/:id?')
        file() {
          return 'file';
        }
      }
      @Module({ controllers: [FilesController] })
      class AppModule {
        configure(consumer: MiddlewareConsumer) {
          consumer.apply(RecordMiddleware).forRoutes('*');
        }
      }
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
      app.setGlobalPrefix('api', { exclude: ['files/:id'] });
      await app.init();
      await app.listen(0, '127.0.0.1');
      base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    });
    afterAll(async () => app.close());

    for (const path of ['/files', '/files/1']) {
      it(`runs the middleware for ${path}`, async () => {
        hits.length = 0;
        const res = await fetch(base + path);
        expect(await res.text()).toBe('file');
        expect(hits).toEqual([path]);
      });
    }
  });
});

describe('the handlers of one getInstance() registration share req.params', () => {
  async function boot(withMiddleware: boolean) {
    @Module({})
    class EmptyModule {}
    const moduleRef = await Test.createTestingModule({
      imports: [EmptyModule],
    }).compile();
    const app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    if (withMiddleware)
      app.use((_req: unknown, _res: unknown, next: () => void) => next());
    const instance = app.getHttpAdapter().getInstance();
    instance.get(
      '/items/:id',
      (req: any, _res: unknown, next: () => void) => {
        req.params.id = req.params.id.toUpperCase();
        next();
      },
      (req: any, res: any) => res.send(req.params.id),
    );
    instance.get(
      '/skip/:id',
      (_req: unknown, _res: unknown, next: (e?: unknown) => void) => next('route'),
      (_req: unknown, res: any) => res.send('not skipped'),
    );
    instance.get('/skip/:id', (_req: unknown, res: any) => res.send('next route'));
    await app.init();
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as { port: number };
    return { app, base: `http://127.0.0.1:${port}` };
  }

  for (const [name, withMiddleware] of [
    ['native route map', false],
    ['fetch dispatcher', true],
  ] as const) {
    it(name, async () => {
      const { app, base } = await boot(withMiddleware);
      try {
        expect(await (await fetch(`${base}/items/abc`)).text()).toBe('ABC');
        expect(await (await fetch(`${base}/skip/1`)).text()).toBe('next route');
      } finally {
        await app.close();
      }
    });
  }
});

describe('a gateway merged onto a shared path keeps live listeners', () => {
  it('on() after the handover fires, off() removes, once() fires once', async () => {
    const port = freePort();
    const handles: { explicit?: any } = {};

    @WebSocketGateway({ path: '/ws' })
    class SharedGateway {
      @SubscribeMessage('a')
      a(@MessageBody() data: unknown) {
        return { event: 'a', data };
      }
    }
    @WebSocketGateway(port, { path: '/ws' })
    class ExplicitGateway {
      @WebSocketServer() server: any;
      afterInit(server: any) {
        handles.explicit = server;
      }
    }
    @Module({ providers: [SharedGateway, ExplicitGateway] })
    class AppModule {}

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    app.useWebSocketAdapter(new BunWsAdapter(app));
    await app.init();
    await app.listen(port, '127.0.0.1');
    try {
      const server = handles.explicit;
      expect(server).toBeDefined();
      let later = 0;
      let removed = 0;
      let once = 0;
      const removedFn = () => removed++;
      server.on('connection', () => later++);
      server.on('connection', removedFn);
      server.off('connection', removedFn);
      server.once('connection', () => once++);

      const connect = () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          const timer = setTimeout(() => reject(new Error('timeout')), 2000);
          ws.onopen = () => ws.send(JSON.stringify({ event: 'a', data: 1 }));
          ws.onmessage = () => {
            clearTimeout(timer);
            ws.close();
            resolve();
          };
          ws.onerror = () => reject(new Error('upgrade failed'));
        });
      await connect();
      await connect();
      expect({ later, removed, once }).toEqual({ later: 2, removed: 0, once: 1 });
      // The handle still sees the shared server's clients.
      expect(server.clients).toBe(
        (app.getHttpAdapter() as any).wsPaths.get('/ws').clients,
      );
    } finally {
      await app.close();
    }
  });
});

for (const [label, options] of [
  ['with bodyLimit', { bodyLimit: '1kb' }],
  ['without a limit', {}],
] as const) {
  describe(`no rawBody without raw-body mode (${label})`, () => {
    let app: any;
    let base: string;

    beforeAll(async () => {
      @Controller()
      class EchoController {
        @Post('echo')
        echo(@Body() body: unknown, @Req() req: { rawBody?: unknown }) {
          return { body, hasRaw: req.rawBody !== undefined };
        }
      }
      @Module({ controllers: [EchoController] })
      class AppModule {}
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = moduleRef.createNestApplication(new BunHttpAdapter(options), {
        logger: false,
      });
      await app.init();
      await app.listen(0, '127.0.0.1');
      base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    });
    afterAll(async () => app.close());

    for (const [type, payload, parsed] of [
      ['application/json', '{"a":1}', { a: 1 }],
      ['text/plain', 'hi', 'hi'],
      ['application/x-www-form-urlencoded', 'a=1', { a: '1' }],
    ] as const) {
      it(type, async () => {
        const res = await fetch(`${base}/echo`, {
          method: 'POST',
          headers: { 'content-type': type },
          body: payload,
        });
        expect(await res.json()).toEqual({ body: parsed, hasRaw: false });
      });
    }

    it('chunked JSON', async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"a":2}'));
          controller.close();
        },
      });
      const res = await fetch(`${base}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(await res.json()).toEqual({ body: { a: 2 }, hasRaw: false });
    });
  });
}

describe('the optional peer stays a plain require() in the bundles', () => {
  const PEER = '@nestjs/websockets';

  it('replaces the shim call, keeping the length', () => {
    const code = `x;return __require("${PEER}").AbstractWsAdapter;`;
    const out = restorePeerRequire(code, [PEER]);
    expect(out).toBe(`x;return   require("${PEER}").AbstractWsAdapter;`);
    expect(out.length).toBe(code.length);
  });

  it('fails the build when the call is gone', () => {
    expect(() => restorePeerRequire('nothing here', [PEER])).toThrow(/__require/);
  });

  it('the tsup plugin rewrites the JS chunks of both formats and nothing else', () => {
    const plugin = keepPeerRequire([PEER]);
    const code = `__require("${PEER}")`;
    for (const format of ['esm', 'cjs'] as const) {
      for (const path of ['dist/index.js', 'dist/index.cjs']) {
        const out = plugin.renderChunk!.call({ format } as never, code, {
          type: 'chunk',
          code,
          path,
        });
        expect(out).toEqual({ code: `  require("${PEER}")` });
      }
    }
    const map = plugin.renderChunk!.call({ format: 'esm' } as never, code, {
      type: 'chunk',
      code,
      path: 'dist/index.js.map',
    });
    expect(map).toBeUndefined();
  });

  it('the published build uses it', async () => {
    const config = (await import('../../tsup.config')).default as { plugins?: unknown[] };
    const names = (config.plugins ?? []).map(p => (p as { name: string }).name);
    expect(names).toContain('keep-peer-require');
  });
});
