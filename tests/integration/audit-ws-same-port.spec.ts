/**
 * Regression for audit 2026-11-16 · H11 — `@WebSocketGateway(P)` with `P` the
 * port the app then listens on never shared it. Nest creates gateways during
 * `init()`, before `listen()`, so `create()` couldn't see the HTTP port yet and
 * started a standalone server on `P`: `app.listen(P)` then failed with "port in
 * use", or — bound to a specific host — came up beside it and the gateway never
 * received an upgrade. The docs promise shared-port mode for exactly this case.
 */
import { describe, expect, it } from 'bun:test';
import { Controller, Get, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { BunHttpAdapter, BunWsAdapter } from '../../src';

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

function roundTrip(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error(`timeout: ${url}`)), 2000);
    ws.onopen = () => ws.send(JSON.stringify({ event: 'ping', data: 7 }));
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

async function boot(port: number, host?: string) {
  @WebSocketGateway(port, { path: '/same' })
  class SamePortGateway {
    @SubscribeMessage('ping')
    ping(@MessageBody() data: unknown) {
      return { event: 'pong', data };
    }
  }

  @Controller()
  class HttpController {
    @Get('hello')
    hello() {
      return 'http';
    }
  }

  @Module({ controllers: [HttpController], providers: [SamePortGateway] })
  class AppModule {}

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
  app.useWebSocketAdapter(new BunWsAdapter(app));
  await app.init();
  if (host) await app.listen(port, host);
  else await app.listen(port);
  return app;
}

describe('audit H11 — a gateway on the HTTP port shares it', () => {
  for (const host of [undefined, '127.0.0.1']) {
    it(`listen(P${host ? `, '${host}'` : ''})`, async () => {
      const port = freePort();
      const app = await boot(port, host);
      try {
        expect(await (await fetch(`http://127.0.0.1:${port}/hello`)).text()).toBe('http');
        expect(await roundTrip(`ws://127.0.0.1:${port}/same`)).toEqual({
          event: 'pong',
          data: 7,
        });
      } finally {
        await app.close();
      }
    });
  }

  it('a gateway on a different explicit port stays standalone', async () => {
    const wsPort = freePort();
    const httpPort = freePort();
    @WebSocketGateway(wsPort, { path: '/own' })
    class OwnPortGateway {
      @SubscribeMessage('ping')
      ping(@MessageBody() data: unknown) {
        return { event: 'pong', data };
      }
    }
    @Module({ providers: [OwnPortGateway] })
    class OwnModule {}
    const moduleRef = await Test.createTestingModule({ imports: [OwnModule] }).compile();
    const app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
    app.useWebSocketAdapter(new BunWsAdapter(app));
    await app.init();
    await app.listen(httpPort, '127.0.0.1');
    try {
      expect(await roundTrip(`ws://127.0.0.1:${wsPort}/own`)).toEqual({
        event: 'pong',
        data: 7,
      });
    } finally {
      await app.close();
    }
  });
});
