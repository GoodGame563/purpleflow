import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';

const coreAlias = { '@core': resolve(__dirname, '../core/src') };

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ['@purpleflow/core'] })],
    resolve: { alias: coreAlias },
  },
  preload: { plugins: [externalizeDepsPlugin()] },
  renderer: {},
});
