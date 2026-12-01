/**
 * Regression for audit 2026-11-16 · H8 — on the native-routes fast path an
 * upgrade request for a gateway path that an HTTP route *also* matched never
 * upgraded. The route handler returned `undefined` expecting Bun to fall
 * through to `fetch`; Bun instead fails the request ("Expected a Response
 * object, but received 'undefined'"). The Nest starter layout — `@Get()` on `/`
 * next to a default-path gateway — could not connect at all.
 *
 * Every case runs on both dispatchers: no middleware keeps the native route
 * map, `enableCors()` forces the manual `fetch` path.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Controller, Get, Module, Param } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { BunHttpAdapter, BunWsAdapter } from '../../src';

@Controller()
class CollidingController {
  @Get()
  root() {
    return 'http-root';
  }
  @Get('ws')
  ws() {
    return 'http-ws';
  }
  @Get(':slug')
  slug(@Param('slug') slug: string) {
    return `http-slug:${slug}`;
  }
}

@WebSocketGateway()
class RootGateway {
  @SubscribeMessage('ping')
  ping(@MessageBody() data: unknown) {
    return { event: 'pong', data: { gateway: 'root', data } };
  }
}

@WebSocketGateway({ path: '/ws' })
class WsGateway {
  @SubscribeMessage('ping')
  ping(@MessageBody() data: unknown) {
    return { event: 'pong', data: { gateway: 'ws', data } };
  }
}

@WebSocketGateway({ path: '/live' })
class SlugCollidingGateway {
  @SubscribeMessage('ping')
  ping(@MessageBody() data: unknown) {
    return { event: 'pong', data: { gateway: 'live', data } };
  }
}

@Module({
  controllers: [CollidingController],
  providers: [RootGateway, WsGateway, SlugCollidingGateway],
})
class AppModule {}

function roundTrip(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error(`timeout: ${url}`)), 2000);
    ws.onopen = () => ws.send(JSON.stringify({ event: 'ping', data: 1 }));
    ws.onmessage = ev => {
      clearTimeout(timer);
      resolve(JSON.parse(String(ev.data)));
      ws.close();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`upgrade failed: ${url}`));
    };
  });
}

for (const dispatcher of ['native', 'fetch'] as const) {
  describe(`audit H8 — WS upgrade on a path an HTTP route also matches (${dispatcher})`, () => {
    let app: any;
    let port: number;

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
      app.useWebSocketAdapter(new BunWsAdapter(app));
      if (dispatcher === 'fetch') app.enableCors();
      await app.init();
      await app.listen(0, '127.0.0.1');
      port = app.getHttpServer().address().port;
    });
    afterAll(async () => app.close());

    it('a default-path gateway next to @Get() on `/`', async () => {
      expect(await roundTrip(`ws://127.0.0.1:${port}/`)).toEqual({
        event: 'pong',
        data: { gateway: 'root', data: 1 },
      });
    });

    it('a `/ws` gateway next to @Get("ws"), with and without a query string', async () => {
      const expected = { event: 'pong', data: { gateway: 'ws', data: 1 } };
      expect(await roundTrip(`ws://127.0.0.1:${port}/ws`)).toEqual(expected);
      expect(await roundTrip(`ws://127.0.0.1:${port}/ws?token=abc`)).toEqual(expected);
    });

    it('a gateway shadowed by a `/:slug` route', async () => {
      expect(await roundTrip(`ws://127.0.0.1:${port}/live`)).toEqual({
        event: 'pong',
        data: { gateway: 'live', data: 1 },
      });
    });

    it('plain HTTP on the same paths still reaches the routes', async () => {
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('http-root');
      expect(await (await fetch(`http://127.0.0.1:${port}/ws`)).text()).toBe('http-ws');
      expect(await (await fetch(`http://127.0.0.1:${port}/live`)).text()).toBe(
        'http-slug:live',
      );
    });

    it('an upgrade request for a path with no gateway is served by the route', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/nogateway`, {
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('http-slug:nogateway');
    });
  });
}
