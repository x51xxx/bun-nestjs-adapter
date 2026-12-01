/**
 * esbuild turns a `require()` of an external module in an ESM bundle into a
 * call of its `__require` shim. Bun's bundler follows a plain `require("pkg")`
 * — so `bun build --compile` of an app that has the optional
 * `@nestjs/websockets` peer installed takes it into the executable, while one
 * without it still builds and only fails when `BunWsAdapter` is constructed —
 * but it doesn't follow `__require("pkg")`: the executable then had no
 * WebSocket support even with the peer installed at build time.
 *
 * This tsup plugin puts the plain call back for the optional peers, in both
 * chunks (the CJS one gets the shim too). The replacement is padded to the
 * same length so the source map's columns stay right, and the build fails if
 * the call isn't found — a silent miss would bring the bug back.
 */
import type { Options } from 'tsup';

type TsupPlugin = NonNullable<Options['plugins']>[number];

export function restorePeerRequire(code: string, peers: readonly string[]): string {
  let out = code;
  for (const peer of peers) {
    const shim = `__require(${JSON.stringify(peer)})`;
    if (!out.includes(shim)) {
      throw new Error(`keep-peer-require: no ${shim} in the bundle`);
    }
    out = out.split(shim).join(`  require(${JSON.stringify(peer)})`);
  }
  return out;
}

export function keepPeerRequire(peers: readonly string[]): TsupPlugin {
  return {
    name: 'keep-peer-require',
    renderChunk(code, chunk) {
      if (!/\.(?:m|c)?js$/.test(chunk.path)) return;
      return { code: restorePeerRequire(code, peers) };
    },
  };
}
