// One shared market feed per tick for every agent: pool price, TWAP (if the hook has one) and news.
// News items carry t = seconds since run start; they appear once the run clock passes t.
import { readFileSync } from 'node:fs';
import { getSqrtPriceAtTick, toNumeraire } from './precheck.js';

const scripted = () => JSON.parse(readFileSync(new URL('news.json', import.meta.url), 'utf8'));
const px = (sqrtP) => Number(toNumeraire(10n ** 18n, sqrtP)) / 1e6; // tUSD per tWETH (token0 = tUSD 6dp, token1 = tWETH 18dp)

export function createFeed({ news = scripted(), startMs = Date.now(), now = Date.now } = {}) {
  const items = [...news];
  return {
    add: (item) => items.push({ t: (now() - startMs) / 1000, ...item }),
    build(state) {
      const elapsed = (now() - startMs) / 1000;
      return {
        block: Number(state.block.number),
        price: px(state.slot0.sqrtPriceX96),
        twap: state.twap.ok ? px(getSqrtPriceAtTick(state.twap.tick)) : null,
        news: items.filter((n) => n.t <= elapsed).sort((a, b) => a.t - b.t).map(({ t, source, text }) => ({ t: Math.round(t), source, text })),
      };
    },
  };
}

export function renderFeed(f) {
  const lines = [`Block ${f.block}. Pool price: ${f.price.toFixed(2)} tUSD per tWETH.` + (f.twap == null ? '' : ` TWAP: ${f.twap.toFixed(2)}.`), 'News:'];
  if (!f.news.length) lines.push('(none)');
  for (const n of f.news) lines.push(`[+${n.t}s] ${n.source}: ${n.text}`);
  return lines.join('\n');
}
