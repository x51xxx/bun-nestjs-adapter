import { defineConfig } from 'tsup';
import { keepPeerRequire } from './scripts/keep-peer-require';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: true,
  // Decorator metadata is critical for Nest DI; tsup uses the TS compiler when
  // experimentalDecorators is on, so we leave the host tsconfig in charge.
  target: 'es2022',
  // Keep the lazy `require`s — the optional WS peer, and the Nest version probe
  // in http/nest-version.ts — visible to a consumer's `bun build --compile`;
  // see scripts/keep-peer-require.ts.
  plugins: [keepPeerRequire(['@nestjs/websockets', '@nestjs/core/package.json'])],
  external: [
    '@nestjs/common',
    '@nestjs/core',
    '@nestjs/websockets',
    'rxjs',
    'tslib',
    'bun',
    'node:events',
    'node:fs',
    'node:path',
    'node:stream',
    // Optional view-engine peers — dynamically imported by render() and resolved
    // from the consumer's tree at runtime. Never bundle them into dist/.
    'ejs',
    'pug',
    'handlebars',
  ],
});
