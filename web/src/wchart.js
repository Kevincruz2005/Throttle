// The window chart: one agent's window W as a stepped yellow area, one step per trade (not per second, so quiet hours don't flatten it).
// Markers: ● clean trade, ▼ agent's fault, ◯ market's fault, hatched band suspended. Every step links to its transaction.
import { EXPLORER } from './ui.js';

const NS = 'http://www.w3.org/2000/svg';
const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
export const usd = (v, d = 2) => (Number(v) / 1e6).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
export const REASON_WORDS = { OVER_WINDOW: 'larger than its window', POOL_NOT_ALLOWED: "a pool this mandate doesn't allow", DEADLINE: 'past its deadline', COOLDOWN: 'too soon after its last trade',
  SUSPENDED: 'the agent is suspended', SPOT_DEVIATES: 'the price was pushed away from its average', IMPACT_EXCEEDED: 'the trade would move the price too far', MIN_OUT: 'the price moved past its limit' };
const KIND_WORDS = { clean: 'Clean trade', agent: "Agent's fault", market: "Market's fault", susp: 'Suspended', change: 'Window changed' };

/** Gate events (replay.js norm(), one account, in order) → { start, steps }: one step per transaction, W after it. */
export function toSteps(events, floor = 0) {
  const byTx = new Map();
  for (const e of events) (byTx.get(e.tx) ?? byTx.set(e.tx, []).get(e.tx)).push(e);
  const firstW = events.find((e) => e.kind === 'WindowChanged');
  let W = firstW ? firstW.oldW : floor;
  let start = W;
  const steps = [];
  for (const [tx, evs] of byTx) {
    const wc = evs.filter((e) => e.kind === 'WindowChanged').at(-1), ref = evs.find((e) => e.kind === 'Refused'), fill = evs.find((e) => e.kind === 'Filled');
    const before = W;
    if (wc) W = wc.W;
    const kind = evs.some((e) => e.kind === 'Suspended') ? 'susp' : ref ? (ref.fault === 1 ? 'agent' : 'market') : fill ? 'clean' : 'change';
    if (!steps.length && kind === 'change' && before === 0) { start = W; continue; } // enrolment (0 → floor) is where the chart starts, not a trade
    steps.push({ tx, t: evs[0].t, block: evs[0].block, kind, before, W, reason: ref?.reason, amountIn: (fill ?? ref)?.amountIn, why: wc?.why });
  }
  return { start, steps };
}

function node(tag, attrs, parent) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  parent?.append(n);
  return n;
}

/** Mount a chart into `box`. opts: { size: 'hero'|'standard'|'mini', name, floor, table: bool }. Returns { update(data, { animate }) }. */
export function mountWindowChart(box, opts = {}) {
  const size = opts.size ?? 'standard';
  box.classList.add('chart-wrap');
  const svg = node('svg', { class: 'wchart', role: 'img', 'aria-label': 'Window chart, loading' });
  const tip = Object.assign(document.createElement('div'), { className: 'chart-tip', hidden: true });
  box.append(svg, tip);
  let tableBox, data = { start: 0, steps: [] }, tween = null, first = true, popLast = false, revealEnd = 0;
  if (opts.table) {
    const t = Object.assign(document.createElement('button'), { type: 'button', className: 'linkish bare', textContent: 'Show as table' });
    tableBox = Object.assign(document.createElement('div'), { className: 'table', hidden: true });
    t.onclick = () => { tableBox.hidden = !tableBox.hidden; t.textContent = tableBox.hidden ? 'Show as table' : 'Hide table'; renderTable(); };
    t.style.marginTop = '12px';
    box.after(t, tableBox);
  }
  function renderTable() {
    if (!tableBox || tableBox.hidden) return;
    const rows = data.steps.slice().reverse().map((s) => `<tr><td>${new Date(s.t).toLocaleString()}</td><td>${KIND_WORDS[s.kind]}${s.reason ? ` (${s.reason})` : ''}</td><td class="n">${usd(s.before)} → ${usd(s.W)}</td><td><a class="tx" href="${EXPLORER}${s.tx}" target="_blank" rel="noopener">${s.tx.slice(0, 10)}…</a></td></tr>`);
    tableBox.innerHTML = `<table><thead><tr><th>Time</th><th>Event</th><th class="n">Window (tUSD)</th><th>Transaction</th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="4">No trades yet.</td></tr>'}</tbody></table>`;
  }

  function draw(k = 1) {
    const w = Math.max(280, box.clientWidth), h = size === 'mini' ? 120 : size === 'hero' ? box.clientHeight || 280 : Math.round(Math.min(360, Math.max(240, w * 0.42)));
    const pad = size === 'hero' ? { l: 0, r: 0, t: 36, b: 0 } : size === 'mini' ? { l: 4, r: 4, t: 18, b: 4 } : { l: 46, r: 16, t: 28, b: 24 };
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    if (size !== 'hero') svg.setAttribute('height', h);
    svg.replaceChildren();
    const defs = node('defs', {}, svg), pat = node('pattern', { id: `hatch-${opts.uid ?? 'c'}`, width: 7, height: 7, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, defs);
    node('line', { x1: 0, y1: 0, x2: 0, y2: 7, stroke: 'var(--hatch)', 'stroke-width': 2 }, pat);
    const { start, steps } = data, vals = [start, ...steps.map((s) => s.W)];
    if (k < 1 && vals.length > 1) vals[vals.length - 1] = steps.at(-1).before + (steps.at(-1).W - steps.at(-1).before) * k;
    const max = Math.max(...vals, opts.floor ?? 0, 1) * 1.3;
    const L = pad.l, R = w - pad.r, T = pad.t, B = h - pad.b, n = steps.length + 1;
    const x = (i) => L + (i / n) * (R - L), y = (v) => B - (v / max) * (B - T);
    const top = max / 1e6, raw = top / 4, mag = 10 ** Math.floor(Math.log10(raw || 1)), step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((m) => m >= raw) * 1e6;
    if (size === 'standard') for (let v = step; v < max; v += step) {
      const yy = y(v);
      node('line', { class: 'grid', x1: L, x2: R, y1: yy, y2: yy }, svg);
      node('text', { class: 'lbl', x: L - 8, y: yy + 4, 'text-anchor': 'end' }, svg).textContent = usd(v, 0);
    }
    if (opts.floor && size !== 'mini') {
      const yy = y(opts.floor);
      node('line', { class: 'floor', x1: L, x2: R, y1: yy, y2: yy }, svg);
      node('text', { class: 'lbl', x: size === 'hero' ? R - 32 : R, y: yy - 6, 'text-anchor': 'end' }, svg).textContent = `Floor ${usd(opts.floor, 0)}`;
    }
    const anim = first && !reduce() && opts.reveal !== false && data.steps.length > 0;
    if (anim) revealEnd = performance.now() + 1500;
    const g = node('g', anim ? { class: 'reveal' } : {}, svg);
    let d = `M${L} ${y(vals[0])}`;
    vals.slice(1).forEach((v, i) => { d += `H${x(i + 1)}V${y(v)}`; });
    d += `H${R}`;
    // suspended: a hatched band from the suspension onwards, "Suspended" written on it
    const sIdx = steps.findIndex((s) => s.kind === 'susp');
    node('path', { class: 'area', d: `${d}V${B}H${L}Z` }, g);
    if (sIdx >= 0) {
      node('rect', { x: x(sIdx + 1), y: T, width: R - x(sIdx + 1), height: B - T, fill: `url(#hatch-${opts.uid ?? 'c'})` }, g);
      node('text', { class: 'lbl', x: x(sIdx + 1) + 8, y: T + 14 }, g).textContent = 'Suspended';
    }
    node('path', { class: 'line', d }, g);
    if (size !== 'hero' && size !== 'mini') node('line', { class: 'axis', x1: L, x2: R, y1: B, y2: B }, svg);
    // markers, then hit areas (hover shows details, click opens the transaction)
    steps.forEach((s, i) => {
      const isLast = i === steps.length - 1;
      if (isLast && k < 1) return; // the new step is still moving: its marker pops in when it lands
      const cx = x(i + 1), cy = y(vals[i + 1]), top = Math.min(cy, y(vals[i])), r = size === 'mini' ? 0.7 : 1;
      const popped = anim || (isLast && popLast);
      const a = popped ? { style: `animation-delay:${anim ? (0.15 + ((i + 1) / n)).toFixed(2) : 0}s` } : {};
      const c = (name) => `${name}${popped ? ' pop' : ''}`;
      if (s.kind === 'clean') node('circle', { class: c('m-clean'), cx, cy, r: 5 * r, ...a }, svg);
      if (s.kind === 'agent' || s.kind === 'susp') node('path', { class: c('m-agent'), d: `M${cx - 8 * r} ${top - 20 * r}h${16 * r}l${-8 * r} ${13 * r}z`, ...a }, svg);
      if (s.kind === 'market') node('circle', { class: c('m-market'), cx, cy: top - 15 * r, r: 7 * r, ...a }, svg);
    });
    if (k === 1) popLast = false;
    if (size !== 'mini') steps.forEach((s, i) => {
      const a = node('a', { href: EXPLORER + s.tx, target: '_blank', rel: 'noopener', 'aria-label': `${KIND_WORDS[s.kind]}, window ${usd(s.before)} to ${usd(s.W)} tUSD, open transaction` }, svg);
      const hit = node('rect', { class: 'hit', x: x(i + 1) - (R - L) / n / 2, y: T - 24, width: Math.max(24, (R - L) / n), height: B - T + 24 }, a);
      const show = () => {
        tip.hidden = false;
        tip.innerHTML = `<b>${KIND_WORDS[s.kind]}</b>${s.reason ? `: ${REASON_WORDS[s.reason] ?? s.reason}` : ''}<br>Window ${usd(s.before)} → ${usd(s.W)} tUSD<br><span class="muted">${new Date(s.t).toLocaleString()} · click for the transaction</span>`;
        const bx = box.getBoundingClientRect(), hx = hit.getBoundingClientRect();
        tip.style.left = `${Math.min(bx.width - 290, Math.max(0, hx.left - bx.left + hx.width / 2 - 110))}px`;
        tip.style.top = `${Math.max(0, y(vals[i + 1]) * (bx.height / h) - 96)}px`;
      };
      a.addEventListener('mouseenter', show); a.addEventListener('focus', show);
      a.addEventListener('mouseleave', () => { tip.hidden = true; }); a.addEventListener('blur', () => { tip.hidden = true; });
    });
    const last = steps.at(-1);
    svg.setAttribute('aria-label', last ? `${opts.name ?? 'Agent'}: window ${usd(last.W)} tUSD after ${steps.length} trades. Last event: ${KIND_WORDS[last.kind].toLowerCase()}, ${new Date(last.t).toLocaleString()}.`
      : `${opts.name ?? 'Agent'}: no trades yet; window ${usd(start)} tUSD.`);
    if (steps.length) first = false; // the draw-in plays once, on the first real history
  }

  let lastW = 0; // redraw on real width changes only, so the first observer callback can't cut the draw-in short
  new ResizeObserver(() => { const w = box.clientWidth; if (w !== lastW && !tween) { lastW = w; draw(); } }).observe(box);
  return {
    setFloor(f) { opts.floor = f; setTimeout(() => { if (!tween) draw(); }, Math.max(0, revealEnd - performance.now())); }, // after the draw-in, never cutting it short
    update(next, { animate = false } = {}) {
      data = next;
      renderTable();
      if (!animate || reduce() || !next.steps.length) return draw();
      cancelAnimationFrame(tween);
      popLast = true;
      const t0 = performance.now();
      const f = (t) => { const p = Math.min(1, (t - t0) / 450); draw(1 - (1 - p) ** 3); tween = p < 1 ? requestAnimationFrame(f) : null; };
      tween = requestAnimationFrame(f);
    },
  };
}
