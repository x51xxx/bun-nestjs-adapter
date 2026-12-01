import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Readable } from 'node:stream';
import {
  Body,
  Controller,
  Module,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FileInterceptor } from '@nestjs/platform-express';
import { BunHttpAdapter } from '../../src';
import { BunFileInterceptor, type BunUploadedFile } from '../../src/interceptors';

// Multer on the Bun request shim, and BunFileInterceptor against Multer.
//
// `FileInterceptor` from @nestjs/platform-express runs Multer, which reads the
// body with `req.pipe(busboy)` and, in its `done()` — on *every* request, not
// only failed ones — calls `req.unpipe(busboy)` and `req.resume()`. The shim had
// none of the three: the stock interceptor was a 500, and one given a custom
// Multer `streamHandler` (which skips `req.pipe`) threw from inside a stream
// event on the way out, so even a good upload never answered.
//
// The `/express/*` routes run real Multer + busboy through the adapter, which
// makes them the reference for the `/bun/*` routes: a malformed or non-multipart
// body has to get the same answer from both.

/** A well-behaved custom handler: forwards body errors to busboy. */
const streamHandler = (req: { bunRequest: Request }, busboy: NodeJS.WritableStream) => {
  const body = Readable.fromWeb(req.bunRequest.body as never);
  body.on('error', err => (busboy as unknown as Readable).destroy(err));
  body.pipe(busboy);
};

/** The fields of Multer's file object these routes read. */
type MulterFile = { originalname: string; size: number };

const describeFile = (f?: { originalname: string; size: number }) =>
  f ? { name: f.originalname, size: f.size } : null;

@Controller()
class UploadController {
  @Post('express/stock')
  @UseInterceptors(FileInterceptor('f'))
  stock(@UploadedFile() f?: MulterFile, @Body() body?: unknown) {
    return { file: describeFile(f), body };
  }

  @Post('express/stock-limit')
  @UseInterceptors(FileInterceptor('f', { limits: { fileSize: 4 } }))
  stockLimit(@UploadedFile() f?: MulterFile) {
    return { file: describeFile(f) };
  }

  @Post('express/handler')
  @UseInterceptors(FileInterceptor('f', { streamHandler } as never))
  handler(@UploadedFile() f?: MulterFile) {
    return { file: describeFile(f) };
  }

  @Post('express/handler-limit')
  @UseInterceptors(
    FileInterceptor('f', { streamHandler, limits: { fileSize: 4 } } as never),
  )
  handlerLimit(@UploadedFile() f?: MulterFile) {
    return { file: describeFile(f) };
  }

  @Post('bun')
  @UseInterceptors(BunFileInterceptor('f'))
  bun(@UploadedFile() f?: BunUploadedFile, @Body() body?: unknown) {
    return { file: describeFile(f), body };
  }
}

@Module({ controllers: [UploadController] })
class UploadModule {}

const uncaught: unknown[] = [];
const recordUncaught = (err: unknown) => uncaught.push(err);

const fileForm = (bytes: number) => {
  const form = new FormData();
  form.append('f', new Blob(['x'.repeat(bytes)]), 'a.txt');
  return form;
};

const TRUNCATED =
  '--X\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\nabc';

/** Starts an upload, then drops the connection before the body is complete. */
async function abortMidUpload(url: string): Promise<void> {
  const controller = new AbortController();
  const body = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(TRUNCATED));
      setTimeout(() => controller.abort(), 30);
    },
  });
  await fetch(url, {
    method: 'POST',
    body,
    signal: controller.signal,
    duplex: 'half',
    headers: { 'content-type': 'multipart/form-data; boundary=X' },
  } as RequestInit).catch(() => undefined);
  await Bun.sleep(150);
}

async function answer(res: Response) {
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body };
}

for (const dispatcher of ['native routes', 'fetch dispatcher'] as const) {
  describe(`Multer and BunFileInterceptor (${dispatcher})`, () => {
    let app: Awaited<ReturnType<typeof NestFactory.create>>;
    let base: string;

    beforeAll(async () => {
      process.on('uncaughtException', recordUncaught);
      process.on('unhandledRejection', recordUncaught);
      app = await NestFactory.create(UploadModule, new BunHttpAdapter(), {
        logger: false,
      });
      // Any `use()` middleware moves the server off the native route map.
      if (dispatcher === 'fetch dispatcher')
        app.use((_req: any, _res: any, next: any) => next());
      await app.listen(0, '127.0.0.1');
      base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    });

    afterAll(async () => {
      await app.close();
      process.off('uncaughtException', recordUncaught);
      process.off('unhandledRejection', recordUncaught);
      expect(uncaught).toEqual([]);
    });

    const post = (path: string, init: RequestInit) =>
      fetch(`${base}${path}`, { method: 'POST', ...init }).then(answer);

    describe('FileInterceptor from @nestjs/platform-express', () => {
      it('reads an upload through req.pipe()', async () => {
        expect(await post('/express/stock', { body: fileForm(10) })).toEqual({
          status: 201,
          body: { file: { name: 'a.txt', size: 10 }, body: {} },
        });
      });

      it('stops an oversized file mid-stream with 413', async () => {
        const res = await post('/express/stock-limit', { body: fileForm(100) });
        expect(res.status).toBe(413);
        expect((res.body as { message: string }).message).toBe('File too large');
      });

      it('answers with a custom streamHandler, which never calls req.pipe()', async () => {
        expect(await post('/express/handler', { body: fileForm(10) })).toEqual({
          status: 201,
          body: { file: { name: 'a.txt', size: 10 } },
        });
        const limited = await post('/express/handler-limit', { body: fileForm(100) });
        expect(limited.status).toBe(413);
      });

      it('survives a client that drops mid-upload, on either read path', async () => {
        await abortMidUpload(`${base}/express/stock`);
        await abortMidUpload(`${base}/express/handler`);
        expect(await post('/express/stock', { body: fileForm(3) })).toMatchObject({
          status: 201,
        });
        expect(uncaught).toEqual([]);
      });
    });

    describe('BunFileInterceptor answers what Multer answers', () => {
      const cases: [string, Record<string, string>, string][] = [
        ['a JSON body', { 'content-type': 'application/json' }, '{"a":1}'],
        [
          'a urlencoded body',
          { 'content-type': 'application/x-www-form-urlencoded' },
          'a=1',
        ],
        ['no content type', {}, ''],
        [
          'an empty multipart body',
          { 'content-type': 'multipart/form-data; boundary=X' },
          '',
        ],
        [
          'a truncated body',
          { 'content-type': 'multipart/form-data; boundary=X' },
          TRUNCATED,
        ],
        [
          'a missing boundary',
          { 'content-type': 'multipart/form-data' },
          '--X\r\nContent-Disposition: form-data; name="t"\r\n\r\nv\r\n--X--\r\n',
        ],
        [
          'a malformed part header',
          { 'content-type': 'multipart/form-data; boundary=X' },
          '--X\r\ngarbage\r\n\r\nv\r\n--X--\r\n',
        ],
        [
          'multipart/mixed',
          { 'content-type': 'multipart/mixed; boundary=X' },
          '--X\r\nContent-Disposition: form-data; name="t"\r\n\r\nv\r\n--X--\r\n',
        ],
      ];

      for (const [name, headers, body] of cases) {
        it(`for ${name}`, async () => {
          const reference = await post('/express/stock', { headers, body });
          const actual = await post('/bun', { headers, body });
          expect(actual).toEqual(reference);
          // A request that is not multipart reaches the handler with no file.
          if (reference.status === 201) {
            expect((actual.body as { file: unknown }).file).toBeNull();
          } else {
            expect(reference.status).toBeGreaterThanOrEqual(400);
            expect(reference.status).toBeLessThan(500);
          }
        });
      }

      it('survives a client that drops mid-upload', async () => {
        await abortMidUpload(`${base}/bun`);
        expect(await post('/bun', { body: fileForm(3) })).toEqual({
          status: 201,
          body: { file: { name: 'a.txt', size: 3 }, body: {} },
        });
      });
    });
  });
}
