import { EventEmitter } from 'events';
import { type INestApplicationContext, Logger } from '@nestjs/common';
import type { ServerWebSocket, WebSocketHandler } from 'bun';
import { EMPTY, Observable, fromEvent } from 'rxjs';
import { filter, first, mergeMap, share, takeUntil } from 'rxjs/operators';
import { isMissingPackageError } from '../http/optional-peer';
import { emitAbnormalClose } from '../http/server';
import { BunServer, WsUpgradeData } from '../http/types';
import { BunWebSocketOptions, pickWebSocketOptions } from '../http/ws-options';

const CLOSE_EVENT = 'close';
const ERROR_EVENT = 'error';

enum READY_STATE {
  CONNECTING = 0,
  OPEN = 1,
  CLOSING = 2,
  CLOSED = 3,
}

type WsMessageData = string | Buffer | ArrayBuffer | Buffer[];
type WsMessageParser = (data: WsMessageData) => { event: string; data: unknown } | void;
type BunWsAdapterOptions = {
  messageParser?: WsMessageParser;
  /**
   * WebSocket tuning for gateways on their own port (standalone mode). A
   * gateway sharing the HTTP port runs on the HTTP server, whose tuning comes
   * from `new BunHttpAdapter({ websocket })` — Bun applies it server-wide.
   */
  websocket?: BunWebSocketOptions;
};

interface ServerEntry {
  port: number;
  bunServer: BunServer | null;
  paths: Map<string, BunWsServer>;
}

/**
 * The duck-typed surface of BunHttpAdapter the WS adapter relies on. Kept
 * structural — importing the class would invert the allowed dependency
 * direction (http must stay loadable without @nestjs/websockets).
 */
interface BunHttpAdapterLike {
  getType(): string;
  getHttpServer():
    | {
        address(): { port: number; address: string; family: string } | string | null;
        bunServer: BunServer | null;
      }
    | undefined;
  wsPaths: Map<string, BunWsServer>;
  /** See `BunHttpAdapter.wsPortClaims`; absent on adapter versions without it. */
  wsPortClaims?: Map<number, () => (() => void) | void>;
}

// Widen `on` to a `Function` callback so the classes satisfy AbstractWsAdapter's
// `BaseWsInstance` generic constraint — EventEmitter's listener type is stricter
// under strictFunctionTypes. Runtime behaviour is plain EventEmitter.on.
export interface BunWsClient {
  on(event: string | symbol, listener: Function): this;
}
export interface BunWsServer {
  on(event: string | symbol, listener: Function): this;
}

/**
 * Wrapper over a Bun ServerWebSocket that exposes a Node `ws`-like
 * EventEmitter interface so that AbstractWsAdapter / RxJS bindings work.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: merged interface only widens `on` overloads; it adds no fields needing initialisation
export class BunWsClient extends EventEmitter {
  public readyState: READY_STATE = READY_STATE.CONNECTING;
  public pattern?: string;

  /** Bound by the server's `open` callback once the handshake completes. */
  constructor(public bunWs: ServerWebSocket<WsUpgradeData> | null) {
    super();
  }

  /**
   * Bun's send status: bytes sent (> 0), `-1` when the message was queued
   * under backpressure (wait for `'drain'`), `0` when it was dropped — and
   * `0` if the socket isn't open.
   */
  send(data: string | Uint8Array | ArrayBuffer): number {
    if (this.readyState !== READY_STATE.OPEN) return 0;
    return this.bunWs?.send(data as string | Uint8Array) ?? 0;
  }

  /** Subscribe this socket to a Bun pub/sub topic. */
  subscribe(topic: string) {
    this.bunWs?.subscribe(topic);
  }
  /** Remove this socket from a topic. */
  unsubscribe(topic: string) {
    this.bunWs?.unsubscribe(topic);
  }
  isSubscribed(topic: string): boolean {
    return !!this.bunWs?.isSubscribed(topic);
  }
  /**
   * Publish to a topic excluding this socket (Bun's per-client publish).
   * Since Bun 1.4 the result is a status, not a delivery count: bytes sent
   * (> 0), `-1` if any subscriber is under backpressure, `0` if the message
   * was dropped for some subscriber or there were none.
   */
  publish(topic: string, data: string | Uint8Array): number {
    return this.bunWs?.publish(topic, data) ?? 0;
  }

  close(code?: number, reason?: string) {
    if (this.readyState === READY_STATE.CLOSED || this.readyState === READY_STATE.CLOSING)
      return;
    this.readyState = READY_STATE.CLOSING;
    this.bunWs?.close(code ?? 1000, reason);
  }

  __markOpen() {
    this.readyState = READY_STATE.OPEN;
    this.emit('open');
  }
  __onMessage(data: string | Buffer) {
    this.emit('message', data);
  }
  __onClose(code?: number, reason?: string) {
    this.readyState = READY_STATE.CLOSED;
    this.emit('close', code, reason);
  }
  __onDrain() {
    this.emit('drain');
  }

  __onError(err: unknown) {
    this.emit('error', err);
  }
}

/**
 * EventEmitter-style wrapper around a Bun.serve instance bound to a path.
 * Emits 'connection' / 'error' / 'close' so AbstractWsAdapter contract holds.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: merged interface only widens `on` overloads; it adds no fields needing initialisation
export class BunWsServer extends EventEmitter {
  public path: string;
  public clients: Set<BunWsClient> = new Set();
  /** Reference to the underlying Bun.serve instance — exposes pub/sub. */
  public bunServer: BunServer | null = null;
  /** Constructor used by the shared-port HTTP dispatcher to mint clients. */
  public readonly clientClass = BunWsClient;
  /**
   * Servers that get every event this one emits: a gateway merged onto this
   * path when the HTTP server took its port — see `mergeWsServer()`.
   */
  public readonly mirrors = new Set<BunWsServer>();

  constructor(path: string) {
    super();
    this.path = path;
  }

  override emit(event: string | symbol, ...args: any[]): boolean {
    if (this.mirrors.size === 0) return super.emit(event, ...args);
    // An `'error'` nobody listens for throws; emit it only where somebody does,
    // and throw only when nobody does anywhere — as one EventEmitter would.
    let handled = false;
    if (event !== 'error' || super.listenerCount(event) > 0) {
      handled = super.emit(event, ...args);
    }
    for (const mirror of this.mirrors) {
      if (event === 'error' && mirror.listenerCount(event) === 0) continue;
      handled = mirror.emit(event, ...args) || handled;
    }
    if (event === 'error' && !handled) return super.emit(event, ...args);
    return handled;
  }

  override listenerCount(event: string | symbol, listener?: Function): number {
    let count = super.listenerCount(event, listener);
    for (const mirror of this.mirrors) count += mirror.listenerCount(event, listener);
    return count;
  }

  /**
   * Native Bun.serve pub/sub: send `data` to every WebSocket subscribed to
   * the given topic. See https://bun.com/docs/runtime/http/websockets#pub-sub
   */
  publish(topic: string, data: string | Uint8Array): number {
    if (!this.bunServer) return 0;
    return this.bunServer.publish(topic, data);
  }

  close(cb?: (err?: unknown) => void) {
    for (const client of this.clients) {
      try {
        client.close();
      } catch {}
    }
    this.clients.clear();
    if (cb) cb();
  }
}

/**
 * Let `primary` (the server that receives connections) serve `secondary`'s
 * gateway as well: every event `primary` emits is emitted on `secondary` too,
 * so its listeners stay live — one added, removed or `once()`d later through
 * the gateway's `@WebSocketServer()` handle behaves as on any server — and
 * `secondary`'s `clients` and `bunServer` read through to `primary`'s, so that
 * handle sees the connected clients and can `publish()`. Returns the undo.
 */
function mergeWsServer(primary: BunWsServer, secondary: BunWsServer): () => void {
  primary.mirrors.add(secondary);
  const own = { clients: secondary.clients, bunServer: secondary.bunServer };
  for (const key of ['clients', 'bunServer'] as const) {
    Object.defineProperty(secondary, key, {
      configurable: true,
      enumerable: true,
      get: () => primary[key],
      set: (value: never) => {
        primary[key] = value;
      },
    });
  }
  return () => {
    primary.mirrors.delete(secondary);
    for (const key of ['clients', 'bunServer'] as const) {
      Object.defineProperty(secondary, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: own[key],
      });
    }
  };
}

// Standalone-port handlers — the shared-port equivalents live in http/server.ts
// (kept separate so the HTTP path never imports this module).
const STANDALONE_WEBSOCKET_HANDLERS: WebSocketHandler<WsUpgradeData> = {
  open: ws => {
    const { client, server } = ws.data;
    if (!client || !server) return;
    // Bind real Bun ws now that handshake completed.
    client.bunWs = ws;
    server.clients.add(client);
    client.__markOpen();
    server.emit('connection', client, undefined);
  },
  message: (ws, message) => {
    ws.data.client?.__onMessage(message);
  },
  close: (ws, code, reason) => {
    const { client, server } = ws.data;
    if (!client) return;
    server?.clients.delete(client);
    // Bun exposes no `error` callback; see emitAbnormalClose().
    emitAbnormalClose(client, server, code, reason);
    client.__onClose(code, reason);
  },
  drain: ws => {
    ws.data.client?.__onDrain?.();
  },
};

/**
 * `@nestjs/websockets` is an optional peer, but this module is re-exported from
 * the package root, so a static `import { AbstractWsAdapter }` made the whole
 * package — HTTP adapter included — fail to load without it ("Cannot find
 * package '@nestjs/websockets'"). The base class is resolved with `require`
 * instead (Bun provides it in ESM as well as CJS): present, it is the real
 * `AbstractWsAdapter`, the same module instance an `import` would yield; absent,
 * only constructing `BunWsAdapter` fails, with an actionable message.
 */
function loadAbstractWsAdapter(): typeof WsAdapterBase {
  try {
    return require('@nestjs/websockets').AbstractWsAdapter;
  } catch (err) {
    const cause = err;
    // Still deferred to construction when the package is installed but fails
    // to load: throwing here would break the package root — the HTTP adapter
    // included — for everyone, the same failure the lazy `require` prevents.
    const message = isMissingPackageError(err, '@nestjs/websockets')
      ? 'BunWsAdapter needs the optional peer dependency "@nestjs/websockets" — ' +
        'install it with `bun add @nestjs/websockets`.'
      : '"@nestjs/websockets" is installed but failed to load, so BunWsAdapter ' +
        `can't be used: ${err instanceof Error ? err.message : String(err)}`;
    return class MissingWebSocketsPackage {
      constructor() {
        throw new Error(message, { cause });
      }
    } as unknown as typeof WsAdapterBase;
  }
}

/**
 * What a gateway message handler looks like to the adapter — the part of
 * `@nestjs/websockets`' `MessageMappingProperties` it reads.
 */
interface WsMessageHandlerLike {
  message: any;
  callback: (...args: any[]) => Observable<any> | Promise<any>;
}

/**
 * The shape of `@nestjs/websockets`' `AbstractWsAdapter` — the members this
 * class inherits or overrides. Declared here, not imported (even as a type),
 * so the published `.d.ts` doesn't name the optional peer either: an HTTP-only
 * consumer type-checking with `skipLibCheck: false` got TS2307 from the
 * package root. At runtime the base *is* the real class (see above).
 */
declare abstract class WsAdapterBase<TServer = any, TClient = any, TOptions = any> {
  protected readonly httpServer: any;
  forceCloseConnections: boolean;
  constructor(appOrHttpServer?: INestApplicationContext | object);
  bindClientConnect(server: TServer, callback: Function): void;
  bindClientDisconnect(client: TClient, callback: Function): void;
  close(server: TServer): Promise<void>;
  dispose(): Promise<void>;
  abstract create(port: number, options?: TOptions): TServer;
  abstract bindMessageHandlers(
    client: TClient,
    handlers: WsMessageHandlerLike[],
    transform: (data: any) => Observable<any>,
  ): any;
}

const AbstractWsAdapterBase = loadAbstractWsAdapter();

/**
 * @publicApi
 */
export class BunWsAdapter extends AbstractWsAdapterBase<BunWsServer, BunWsClient> {
  private readonly logger = new Logger(BunWsAdapter.name);
  private readonly servers = new Map<number, ServerEntry>();
  private readonly websocketOptions: BunWebSocketOptions | undefined;
  private warnedSharedOptions = false;
  private messageParser: WsMessageParser = (data: WsMessageData) =>
    JSON.parse(data.toString());

  constructor(appOrHttpServer?: object, options?: BunWsAdapterOptions) {
    super(appOrHttpServer);
    if (options?.messageParser) this.messageParser = options.messageParser;
    this.websocketOptions = options?.websocket;
  }

  public setMessageParser(parser: WsMessageParser) {
    this.messageParser = parser;
  }

  /**
   * Walk the Nest app / raw server reference handed to the constructor down
   * to a BunHttpAdapter, or null when running on a different platform.
   */
  private resolveBunHttpAdapter(): BunHttpAdapterLike | null {
    const httpServer: {
      adapter?: unknown;
      getHttpAdapter?: () => unknown;
      getUnderlyingHttpAdapter?: () => unknown;
    } | null = this.httpServer;
    if (!httpServer) return null;

    let candidate: unknown = httpServer;
    if (httpServer.adapter) {
      candidate = httpServer.adapter;
    } else if (typeof httpServer.getHttpAdapter === 'function') {
      candidate = httpServer.getHttpAdapter();
    } else if (typeof httpServer.getUnderlyingHttpAdapter === 'function') {
      candidate = httpServer.getUnderlyingHttpAdapter();
    }

    const adapter = candidate as Partial<BunHttpAdapterLike> | null;
    if (adapter && typeof adapter.getType === 'function' && adapter.getType() === 'bun') {
      return adapter as BunHttpAdapterLike;
    }
    return null;
  }

  public create(
    port: number,
    options?: { path?: string; namespace?: string } & Record<string, unknown>,
  ): BunWsServer {
    if (options?.namespace) {
      throw new Error(
        '"BunWsAdapter" does not support namespaces. Use socket.io for that.',
      );
    }

    const httpAdapter = this.resolveBunHttpAdapter();

    const path = normalizePath(options?.path ?? '/');
    const boundAddress = httpAdapter?.getHttpServer()?.address();
    const boundPort =
      typeof boundAddress === 'object' && boundAddress !== null
        ? boundAddress.port
        : undefined;
    const isShared = !port || port === 0 || (httpAdapter !== null && boundPort === port);

    if (isShared) {
      if (!httpAdapter) {
        throw new Error(
          'BunWsAdapter requires a BunHttpAdapter when sharing the underlying HTTP port.',
        );
      }
      if (this.websocketOptions && !this.warnedSharedOptions) {
        this.warnedSharedOptions = true;
        this.logger.warn(
          'BunWsAdapter "websocket" options apply to gateways on their own port; ' +
            'a gateway sharing the HTTP port takes them from ' +
            'new BunHttpAdapter({ websocket }).',
        );
      }
      let server = httpAdapter.wsPaths.get(path);
      if (!server) {
        server = new BunWsServer(path);
        const nativeServer = httpAdapter.getHttpServer()?.bunServer;
        if (nativeServer) {
          server.bunServer = nativeServer;
        }
        httpAdapter.wsPaths.set(path, server);
      }
      return server;
    }

    let entry = this.servers.get(port);
    if (!entry) {
      entry = this.startBunServer(port);
      this.servers.set(port, entry);
      // Nest creates gateways during `init()`, before `listen()`, so an
      // explicit port that will turn out to *be* the HTTP port can't be
      // recognised here — `address()` is still null. It used to get a
      // standalone server of its own, which then either made `listen()` fail
      // ("port in use") or bound alongside it and never saw an upgrade. Start
      // standalone for now, and leave a claim the HTTP adapter redeems if its
      // `listen()` takes the same port.
      if (httpAdapter?.wsPortClaims && boundAddress == null) {
        httpAdapter.wsPortClaims.set(port, () =>
          this.handOverToHttpPort(port, httpAdapter),
        );
      }
    }

    const existing = entry.paths.get(path);
    if (existing) {
      // Multiple gateways on same port+path: return existing.
      return existing;
    }
    const server = new BunWsServer(path);
    server.bunServer = entry.bunServer;
    entry.paths.set(path, server);
    return server;
  }

  /**
   * The HTTP server is about to listen on a port a gateway claimed: stop the
   * standalone server (Bun releases the port synchronously) and serve its
   * paths from the HTTP server's own upgrade handler instead — shared-port
   * mode, as though the gateway had been created after `listen()`.
   */
  private handOverToHttpPort(
    port: number,
    httpAdapter: BunHttpAdapterLike,
  ): (() => void) | undefined {
    const entry = this.servers.get(port);
    if (!entry) return undefined;
    this.servers.delete(port);
    entry.bunServer?.stop(true);
    const moved: [string, BunWsServer][] = [];
    const unmerge: (() => void)[] = [];
    for (const [path, server] of entry.paths) {
      // `BunHttpAdapter.listen()` points every `wsPaths` server at the native
      // server once it is bound.
      server.bunServer = null;
      const shared = httpAdapter.wsPaths.get(path);
      if (shared) {
        // A shared-port gateway already serves this path. Created after
        // `listen()`, the two gateways would have shared one server and both
        // received every connection; this one used to be dropped instead.
        unmerge.push(mergeWsServer(shared, server));
        continue;
      }
      httpAdapter.wsPaths.set(path, server);
      moved.push([path, server]);
    }
    if (this.websocketOptions && !this.warnedSharedOptions) {
      this.warnedSharedOptions = true;
      this.logger.warn(
        `BunWsAdapter "websocket" options don't apply to the gateway on port ${port}: ` +
          'it shares the HTTP port, which takes them from new BunHttpAdapter({ websocket }).',
      );
    }
    // The HTTP server failed to bind after all: put the gateway back on a
    // standalone server of its own rather than leave it served by nothing.
    return () => {
      for (const undo of unmerge) undo();
      for (const [path, server] of moved) {
        if (httpAdapter.wsPaths.get(path) === server) httpAdapter.wsPaths.delete(path);
      }
      let restored: ServerEntry;
      try {
        restored = this.startBunServer(port);
      } catch (err) {
        this.logger.error(
          `Gateway on port ${port} could not get its own server back after the ` +
            'HTTP server failed to listen on that port.',
          err instanceof Error ? err.stack : String(err),
        );
        return;
      }
      for (const [path, server] of entry.paths) {
        server.bunServer = restored.bunServer;
        restored.paths.set(path, server);
      }
      this.servers.set(port, restored);
    };
  }

  private startBunServer(port: number): ServerEntry {
    if (typeof Bun === 'undefined' || typeof Bun.serve !== 'function') {
      throw new Error('Bun runtime not detected. BunWsAdapter requires the Bun runtime.');
    }
    const entry: ServerEntry = { port, bunServer: null, paths: new Map() };

    const config = {
      port,
      fetch: (req: Request, server: BunServer): Response | undefined => {
        const url = new URL(req.url);
        const path = normalizePath(url.pathname);
        const target = entry.paths.get(path);
        if (!target) {
          return new Response('Not Found', { status: 404 });
        }
        const client = new BunWsClient(null);
        client.pattern = path;
        const upgraded = server.upgrade(req, {
          data: { client, server: target },
        });
        if (upgraded) return undefined;
        return new Response('Upgrade required', { status: 426 });
      },
      websocket: {
        ...pickWebSocketOptions(this.websocketOptions),
        ...STANDALONE_WEBSOCKET_HANDLERS,
      },
    };
    // Same boundary cast as BunHttpServer.listen — Bun.serve's overloads
    // don't accept a structurally-built config object.
    entry.bunServer = Bun.serve(
      config as unknown as Parameters<typeof Bun.serve>[0],
    ) as unknown as BunServer;

    return entry;
  }

  public bindClientConnect(server: BunWsServer, callback: Function) {
    server.on('connection', callback as (...args: unknown[]) => void);
  }

  public bindClientDisconnect(client: BunWsClient, callback: Function) {
    client.on(CLOSE_EVENT, callback as (...args: unknown[]) => void);
  }

  public bindMessageHandlers(
    client: BunWsClient,
    handlers: WsMessageHandlerLike[],
    transform: (data: unknown) => Observable<unknown>,
  ) {
    const handlersMap = new Map<string, WsMessageHandlerLike>();
    handlers.forEach(h => handlersMap.set(h.message, h));

    const close$ = fromEvent(client, CLOSE_EVENT).pipe(share(), first());
    const source$ = fromEvent(client, 'message').pipe(
      mergeMap(data =>
        this.bindMessageHandler(data as WsMessageData, handlersMap, transform).pipe(
          filter(result => result !== null && result !== undefined),
        ),
      ),
      takeUntil(close$),
    );
    const onMessage = (response: unknown) => {
      if (client.readyState !== READY_STATE.OPEN) return;
      client.send(JSON.stringify(response));
    };
    source$.subscribe(onMessage);
  }

  private bindMessageHandler(
    buffer: WsMessageData,
    handlersMap: Map<string, WsMessageHandlerLike>,
    transform: (data: unknown) => Observable<unknown>,
  ): Observable<unknown> {
    try {
      const parsed = this.messageParser(buffer);
      if (!parsed) return EMPTY;
      const handler = handlersMap.get(parsed.event);
      if (!handler) return EMPTY;
      return transform(handler.callback(parsed.data));
    } catch (e) {
      this.logger.error(e);
      return EMPTY;
    }
  }

  public bindErrorHandler(server: BunWsServer) {
    server.on(ERROR_EVENT, (err: unknown) => this.logger.error(err));
    return server;
  }

  public async close(_server: BunWsServer): Promise<void> {
    // No-op per-server: actual shutdown happens in dispose().
  }

  public async dispose(): Promise<void> {
    const claims = this.resolveBunHttpAdapter()?.wsPortClaims;
    for (const entry of this.servers.values()) {
      claims?.delete(entry.port);
      try {
        for (const server of entry.paths.values()) server.close();
        entry.bunServer?.stop();
      } catch (e) {
        this.logger.error(e);
      }
    }
    this.servers.clear();

    const httpAdapter = this.resolveBunHttpAdapter();
    if (httpAdapter?.wsPaths) {
      for (const server of httpAdapter.wsPaths.values()) {
        try {
          server.close();
        } catch {}
      }
      httpAdapter.wsPaths.clear();
    }
  }
}

function normalizePath(path: string | undefined): string {
  if (!path) return '/';
  if (!path.startsWith('/')) path = '/' + path;
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}
