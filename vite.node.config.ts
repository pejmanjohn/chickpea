import { assertNodeVersion } from './scripts/lib/node-version.mjs';
import { flue } from '@flue/vite';
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { buildIdentityDefines } from './scripts/lib/build-identity.mjs';

assertNodeVersion();

export default defineConfig({
  define: buildIdentityDefines(fileURLToPath(new URL('.', import.meta.url))),
  publicDir: 'assets',
  plugins: [
    {
      name: 'chickpea-node-background-entry',
      buildStart() {
        this.emitFile({
          type: 'chunk',
          id: fileURLToPath(new URL('./src/node-background.ts', import.meta.url)),
          fileName: 'node-background.mjs',
          preserveSignature: 'strict',
        });
      },
    },
    flue({
      // The v2 Cloudflare target rejects custom persistence. Giving only the
      // Node composition this non-discoverable entry removes the old rename,
      // signal-recovery, and postinstall patch choreography.
      db: 'src/db.node.ts',
    }),
  ],
  build: {
    outDir: 'dist',
    // Core error kinds use the declaring class name, as in the Worker build.
    rolldownOptions: { output: { keepNames: true } },
  },
  server: {
    watch: {
      ignored: ['**/tmp/**', '**/.*/**'],
    },
  },
});
