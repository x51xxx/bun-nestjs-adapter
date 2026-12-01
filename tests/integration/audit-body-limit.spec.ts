/**
 * Audit 2026-11-16 · M15 — the body parser had no size limit: any JSON body up
 * to Bun's 128 MB `maxRequestBodySize` was read and parsed, where `body-parser`
 * stops at its `limit` (100 kB by default) with a 413.
 *
 * Now opt-in — `new BunHttpAdapter({ bodyLimit })` — so existing apps keep
 * their behaviour. Over the limit is a 413 whether the client declared the size
 * (`Content-Length`) or streamed it chunked. Both dispatchers.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Body, Controller, Module, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BunHttpAdapter, type BunHttpAdapterOptions } from '../../src';
import { parseByteSize } from '../../src/http/request';

@Controller()
class EchoController {
  @Post('echo')
  echo(@Body() body: unknown) {
    return { size: JSON.stringify(body).length };
  }
}

@Module({ controllers: [EchoController] })
class AppModule {}

async function boot(options: BunHttpAdapterOptions, slowPath: boolean, rawBody = false) {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication(new BunHttpAdapter(options), {
    logger: false,
    rawBody,
  });
  if (slowPath) app.enableCors();
  await app.init();
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };
  return { app, base: `http://127.0.0.1:${port}` };
}

const json = (bytes: number) => JSON.stringify({ x: 'a'.repeat(Math.max(0, bytes - 8)) });

/** A body with no `Content-Length` — sent chunked. */
function chunked(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 4096) c.enqueue(bytes.slice(i, i + 4096));
      c.close();
    },
  });
}

for (const slowPath of [false, true]) {
  describe(`audit M15 — bodyLimit (${slowPath ? 'fetch' : 'native'} dispatcher)`, () => {
    let app: { close(): Promise<void> };
    let base: string;

    beforeAll(async () => {
      ({ app, base } = await boot({ bodyLimit: '10kb' }, slowPath));
    });
    afterAll(async () => app.close());

    const post = (body: BodyInit) =>
      fetch(`${base}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit);

    it('accepts a body under the limit', async () => {
      const res = await post(json(5_000));
      expect(res.status).toBe(201);
    });

    it('answers 413 for a declared length over the limit', async () => {
      const res = await post(json(20_000));
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({
        statusCode: 413,
        message: 'request entity too large',
      });
    });

    it('answers 413 for a chunked body over the limit', async () => {
      const res = await post(chunked(json(20_000)));
      expect(res.status).toBe(413);
    });

    it('accepts a chunked body under the limit', async () => {
      const res = await post(chunked(json(5_000)));
      expect(res.status).toBe(201);
    });
  });
}

describe('audit M15 — bodyLimit edges', () => {
  const apps: { close(): Promise<void> }[] = [];
  afterAll(async () => Promise.all(apps.map(a => a.close())));

  it('no limit by default — a 5 MB body is read', async () => {
    const { app, base } = await boot({}, false);
    apps.push(app);
    const res = await fetch(`${base}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: json(5_000_000),
    });
    expect(res.status).toBe(201);
  });

  it('applies in rawBody mode as well', async () => {
    const { app, base } = await boot({ bodyLimit: 1024 }, false, true);
    apps.push(app);
    const res = await fetch(`${base}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: json(4096),
    });
    expect(res.status).toBe(413);
  });

  it('parses sizes the way body-parser does', () => {
    expect(parseByteSize(500)).toBe(500);
    expect(parseByteSize('100kb')).toBe(102_400);
    expect(parseByteSize('1.5mb')).toBe(1_572_864);
    expect(parseByteSize(' 2 GB ')).toBe(2 * 1024 ** 3);
    expect(() => parseByteSize('lots')).toThrow(TypeError);
    expect(() => new BunHttpAdapter({ bodyLimit: -1 })).toThrow(TypeError);
  });
});
