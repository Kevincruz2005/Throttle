import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildDocs } from '../scripts/docs.mjs';

// Every docs page is generated from README.md; each in-docs link must reach a page and an id on it.
test('docs: every /docs/ link and #anchor resolves', () => {
  const pages = buildDocs(), html = Object.fromEntries(pages.map((p) => [`/${p.replace(/index\.html$/, '')}`, readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')]));
  assert.equal(pages.length, 10);
  for (const [url, page] of Object.entries(html)) {
    for (const [, href] of page.matchAll(/href="((?:\/docs\/|#)[^"]*)"/g)) {
      const [path, hash] = href.startsWith('#') ? [url, href.slice(1)] : href.split('#');
      assert.ok(html[path], `${url}: ${href} has no page`);
      if (hash) assert.ok(html[path].includes(`id="${hash}"`), `${url}: ${href} has no anchor`);
    }
  }
});
