import { defineConfig } from 'vite';
import { buildConfig } from './config-build.js';

// envDir is web/ (no .env there): the root .env with the private RPC and keys is never loaded or bundled.
export default defineConfig(({ mode }) => {
  const virtual = 'virtual:throttle-config';
  let cfg;
  return {
    root: import.meta.dirname, envDir: import.meta.dirname,
    build: { chunkSizeWarningLimit: 1500 },
    plugins: [{
      name: 'throttle-config',
      resolveId: (id) => (id === virtual ? '\0' + virtual : null),
      async load(id) {
        if (id !== '\0' + virtual) return null;
        cfg ??= await buildConfig(process.env.VITE_RPC_URL);
        return `export default ${JSON.stringify(cfg)}`;
      },
    }],
  };
});
