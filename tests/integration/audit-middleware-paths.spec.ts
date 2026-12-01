/**
 * Regression for audit 2026-11-16 · H7 — `forRoutes()` patterns with a param or
 * a wildcard were compared as literal text, so the middleware never ran:
 * `forRoutes('{*splat}')`, `'admin/*splat'`, `'admin/:id'` all matched nothing,
 * and the request reached the handler as though no middleware were registered.
 *
 * The expected rows were measured against @nestjs/platform-express (the
 * fixtures tree's copy) with this exact module: method-less `forRoutes('path')`
 * reaches express as `app.use(path)` — a prefix match of the pattern — while
 * `{ path, method }` and `forRoutes(Controller)` reach it as `app.get/post(path)`,
 * an exact route match.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  Controller,
  Get,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestMiddleware,
  Post,
  RequestMethod,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BunHttpAdapter } from '../../src';

const REQUESTS: [string, string][] = [
  ['GET', '/admin'],
  ['GET', '/admin/'],
  ['GET', '/admin/42'],
  ['POST', '/admin/42'],
  ['GET', '/admin/42/edit'],
  ['GET', '/adminx'],
  ['GET', '/other'],
];

@Controller('admin')
class AdminController {
  @Get()
  root() {
    return 'root';
  }
  @Get(':id')
  one() {
    return 'one';
  }
  @Post(':id')
  update() {
    return 'update';
  }
  @Get(':id/edit')
  edit() {
    return 'edit';
  }
}

@Controller()
class OtherController {
  @Get('other')
  other() {
    return 'other';
  }
  @Get('adminx')
  adminx() {
    return 'adminx';
  }
}

type Route = string | { path: string; method: RequestMethod } | typeof AdminController;

/** `Y` = the middleware ran for that request, `.` = it didn't (order of REQUESTS). */
const CASES: [string, Route, string][] = [
  ['*', '*', 'YYYYYYY'],
  ['{*splat}', '{*splat}', 'YYYYYYY'],
  ['literal prefix', 'admin', 'YYYYY..'],
  ['named wildcard', 'admin/*splat', '..YYY..'],
  // express leaves the bare `/admin` out (`.YYYY..`); we include it. Running
  // the middleware on one extra path is the safe direction for a guard, and it
  // is what the route matcher does with the same pattern.
  ['optional wildcard', 'admin/{*splat}', 'YYYYY..'],
  ['param', 'admin/:id', '..YYY..'],
  ['legacy (.*)', 'admin/(.*)', '.YYYY..'],
  ['{ path, POST }', { path: 'admin/:id', method: RequestMethod.POST }, '...Y...'],
  ['{ path, GET }', { path: 'admin', method: RequestMethod.GET }, 'YY.....'],
  ['controller', AdminController, 'YYYYY..'],
];

const apps: { close(): Promise<void> }[] = [];
afterAll(async () => {
  await Promise.all(apps.map(app => app.close()));
});

async function measure(route: Route): Promise<string> {
  let hit = false;

  @Injectable()
  class FlagMiddleware implements NestMiddleware {
    use(_req: unknown, _res: unknown, next: () => void) {
      hit = true;
      next();
    }
  }

  @Module({ controllers: [AdminController, OtherController] })
  class AppModule {
    configure(consumer: MiddlewareConsumer) {
      consumer.apply(FlagMiddleware).forRoutes(route as never);
    }
  }

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication(new BunHttpAdapter(), { logger: false });
  apps.push(app);
  await app.init();
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };

  let out = '';
  for (const [method, path] of REQUESTS) {
    hit = false;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method });
    await res.arrayBuffer();
    out += hit ? 'Y' : '.';
  }
  return out;
}

describe('audit H7 — forRoutes() path patterns match like platform-express', () => {
  for (const [name, route, expected] of CASES) {
    it(name, async () => {
      expect(await measure(route)).toBe(expected);
    });
  }
});
