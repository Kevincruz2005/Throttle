import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import { buildConfig } from './config-build.js';
import { buildDocs } from './scripts/docs.mjs';

const dir = import.meta.dirname, read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
export const PAGES = ['index.html', 'agents/index.html', 'fleet/index.html', 'replay/index.html', 'console/index.html', ...buildDocs()]; // docs/ is generated from README.md

/** Inline art/<name>.svg with its ids prefixed, so several inline SVGs never share an id. */
const svg = (name) => read(`art/${name}.svg`).replace(/\bid="([^"]+)"/g, `id="${name}-$1"`).replace(/url\(#([^)]+)\)/g, `url(#${name}-$1)`)
  .replace(/aria-labelledby="([^"]+)"/g, (_, ids) => `aria-labelledby="${ids.split(' ').map((i) => `${name}-${i}`).join(' ')}"`);

/** Shared head, nav and footer for every page; on / only, the redirect for ?name= and the old #anchors runs before first paint. */
function shell() {
  return {
    name: 'throttle-shell',
    transformIndexHtml: { order: 'pre', handler(html, ctx) {
      const page = ctx.path.replace(/index\.html$/, '');
      const redirect = page === '/' ? `<script>${read('src/redirect.js').replace(/^export /gm, '')}\n{ const to = redirectFor(location); if (to) location.replace(to); }</script>` : '';
      const nav = read('partials/nav.html').replace('<!--svg:throttle-mark-->', svg('throttle-mark'))
        .replace(new RegExp(`href="${page.startsWith('/docs/') ? '/docs/' : page}"(?=[^>]*data-nav)`), (m) => `${m} aria-current="page"`);
      return html.replace('<!--shell:head-->', redirect + read('partials/head.html')).replace('<!--shell:nav-->', nav)
        .replace('<!--shell:footer-->', read('partials/footer.html')).replace(/<!--svg:([\w-]+)-->/g, (_, n) => svg(n));
    } },
  };
}

// envDir is web/ (no .env there): the root .env with the private RPC and keys is never loaded or bundled.
export default defineConfig(({ mode }) => {
  const virtual = 'virtual:throttle-config';
  let cfg;
  return {
    root: dir, envDir: dir,
    resolve: { alias: { 'node:fs': new URL('./src/node-fs-stub.js', import.meta.url).pathname } },
    build: { chunkSizeWarningLimit: 1500, rolldownOptions: { input: Object.fromEntries(PAGES.map((p) => [p.replace(/\/?index\.html$/, '').replace(/\//g, '-') || 'home', `${dir}/${p}`])) } },
    plugins: [shell(), {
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
