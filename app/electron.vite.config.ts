import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { readOwnerBuildIdentity } from './src/main/owner-build';

// Ядро собирается прямо из исходников core/src и попадает в бандл main/coreHost —
// в упакованном приложении нет node_modules.
const coreAlias = { '@purpleflow/core': resolve(__dirname, '../core/src/index.ts') };

export default defineConfig({
  main: {
    define: {
      __HARNESS_OWNER_SHA256__: JSON.stringify(
        process.platform === 'win32' && process.arch === 'x64' ? readOwnerBuildIdentity(resolve(__dirname, '..')) : null,
      ),
    },
    plugins: [externalizeDepsPlugin({ exclude: ['@purpleflow/core'] })],
    resolve: { alias: coreAlias },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          coreHost: resolve(__dirname, 'src/main/core-host.ts'),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer/src'),
        // Renderer runtime exports must share the browser-safe entry used by tsconfig.web.
        '@purpleflow/core': resolve(__dirname, '../core/src/types.ts'),
        '@purpleflow/route': resolve(__dirname, '../core/src/route.ts'),
        // Движок макетов .pen (из прототипа purple-design) — исходниками, как ядро.
        '@purpleflow/design': resolve(__dirname, '../design/src/index.ts'),
      },
    },
    plugins: [react()],
    worker: { format: 'es' },
  },
});
