// The window chart: one agent's window W as a stepped yellow area, one step per trade (not per second, so quiet hours don't flatten it).
// Markers: ● clean trade, ▼ agent's fault, ◯ market's fault, hatched band suspended. Every step links to its transaction.
import { EXPLORER } from './ui.js';

const NS = 'http://www.w3.org/2000/svg';
const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
export const usd = (v, d = 2) => (Number(v) / 1e6).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
export const REASON_WORDS = { OVER_WINDOW: 'larger than its window', POOL_NOT_ALLOWED: "a pool this mandate doesn't allow", DEADLINE: 'past its deadline', COOLDOWN: 'too soon after its last trade',
  SUSPENDED: 'the agent is suspended', SPOT_DEVIATES: 'the price was pushed away from its average', IMPACT_EXCEEDED: 'the trade would move the price too far', MIN_OUT: 'the price moved past its limit' };
const KIND_WORDS = { clean: 'Clean trade', agent: "Agent's fault", market: "Market's fault", susp: 'Suspended', change: 'Window changed' };
// TCP phases, read from the gate's own WindowChanged reasons (WindowMath: grow doubles below S, else adds a step; halve; decay)
export const PHASE_WORDS = { ss: 'Slow start ×2', ai: 'Additive increase', md: 'Halved ×½', decay: 'Idle decay' };
const PHASE_LONG = { ss: 'Slow start: below the threshold S the window doubles', ai: 'Additive increase: credit filled the window, so it grew by up to one step, scaled by trade quality',
  md: "Multiplicative decrease: the agent's own fault halved the window", decay: 'Idle decay: an unused window shrinks toward the floor' };
/** WindowChanged events of one transaction ({ why, oldW, S }) → its TCP phase, or null (enrol, pause, reinstate, no change). */
export function phaseOf(wcs) {
  const w = wcs.at(-1);
  if (!w) return null;
  if (w.why === 'grow') return wcs.some((e) => e.why === 'grow' && e.oldW < e.S) ? 'ss' : 'ai';
  return { halve: 'md', decay: 'decay' }[w.why] ?? null;
}

/** Gate events (replay.js norm(), one account, in order) → { start, steps }: one step per transaction, W after it. */
export function toSteps(events, floor = 0) {
  const byTx = new Map();
  for (const e of events) (byTx.get(e.tx) ?? byTx.set(e.tx, []).get(e.tx)).push(e);
  const firstW = events.find((e) => e.kind === 'WindowChanged');
  let W = firstW ? firstW.oldW : floor, S = firstW ? firstW.S : 0;
  let start = W, startS = S;
  const steps = [];
  for (const [tx, evs] of byTx) {
    const wcs = evs.filter((e) => e.kind === 'WindowChanged'), wc = wcs.at(-1), ref = evs.find((e) => e.kind === 'Refused'), fill = evs.find((e) => e.kind === 'Filled');
    const before = W;
    if (wc) { W = wc.W; S = wc.S; }
    const kind = evs.some((e) => e.kind === 'Suspended') ? 'susp' : ref ? (ref.fault === 1 ? 'agent' : 'market') : fill ? 'clean' : 'change';
    if (!steps.length && kind === 'change' && before === 0) { start = W; startS = S; continue; } // enrolment (0 → floor) is where the chart starts, not a trade
    steps.push({ tx, t: evs[0].t, block: evs[0].block, kind, before, W, reason: ref?.reason, amountIn: (fill ?? ref)?.amountIn, amountOut: fill?.amountOut, why: wc?.why, S, phase: phaseOf(wcs) });
  }
  return { start, startS, steps };
}

function node(tag, attrs, parent) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  parent?.append(n);
  return n;
}

/** Mount a chart into `box`. opts: { size: 'hero'|'standard'|'mini', name, floor, table: bool, tcp: bool (threshold S and phase labels) }. Returns { update(data, { animate }) }. */
export function mountWindowChart(box, opts = {}) {
  const size = opts.size ?? 'standard';
  box.classList.add('chart-wrap');
  const svg = node('svg', { class: 'wchart', role: 'img', 'aria-label': 'Window chart, loading' });
  const tip = Object.assign(document.createElement('div'), { className: 'chart-tip', hidden: true });
  box.append(svg, tip);
  let tableBox, data = { start: 0, steps: [] }, tween = null, first = true, popLast = false, revealEnd = 0;
  let replay = null; // during the first draw-in: progress in trades; the chart is drawn up to x(replay), like a TCP window evolving
  if (opts.table) {
    const t = Object.assign(document.createElement('button'), { type: 'button', className: 'linkish bare', textContent: 'Show as table' });
    tableBox = Object.assign(document.createElement('div'), { className: 'table', hidden: true });
    t.onclick = () => { tableBox.hidden = !tableBox.hidden; t.textContent = tableBox.hidden ? 'Show as table' : 'Hide table'; renderTable(); };
    t.style.marginTop = '12px';
    box.after(t, tableBox);
  }
  function renderTable() {
    if (!tableBox || tableBox.hidden) return;
    const rows = data.steps.slice().reverse().map((s) => `<tr><td>${new Date(s.t).toLocaleString()}</td><td>${KIND_WORDS[s.kind]}${s.reason ? ` (${s.reason})` : ''}${s.phase ? `, ${PHASE_WORDS[s.phase].toLowerCase()}` : ''}</td><td class="n">${usd(s.before)} → ${usd(s.W)}</td><td><a class="tx" href="${EXPLORER}${s.tx}" target="_blank" rel="noopener">${s.tx.slice(0, 10)}…</a></td></tr>`);
    tableBox.innerHTML = `<table><thead><tr><th>Time</th><th>Event</th><th class="n">Window (tUSD)</th><th>Transaction</th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="4">No trades yet.</td></tr>'}</tbody></table>`;
  }

  function draw(k = 1) {
    const w = Math.max(280, box.clientWidth), h = size === 'mini' ? 120 : size === 'hero' ? box.clientHeight || 280 : Math.round(Math.min(360, Math.max(240, w * 0.42)));
    const pad = size === 'hero' ? { l: 0, r: 0, t: 24, b: 0 } : size === 'mini' ? { l: 4, r: 4, t: 18, b: 4 } : { l: 46, r: 16, t: 28, b: 24 };
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    if (size !== 'hero') svg.setAttribute('height', h);
    svg.replaceChildren();
    const defs = node('defs', {}, svg), pat = node('pattern', { id: `hatch-${opts.uid ?? 'c'}`, width: 7, height: 7, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, defs);
    node('line', { x1: 0, y1: 0, x2: 0, y2: 7, stroke: 'var(--hatch)', 'stroke-width': 2 }, pat);
    const { start, steps } = data, vals = [start, ...steps.map((s) => s.W)];
    if (k < 1 && vals.length > 1) vals[vals.length - 1] = steps.at(-1).before + (steps.at(-1).W - steps.at(-1).before) * k;
    const sv = opts.tcp && steps.length ? [data.startS ?? steps[0].S, ...steps.map((s) => s.S)] : [];
    const max = Math.max(...vals, ...sv, opts.floor ?? 0, 1) * (size === 'hero' ? 1.08 : 1.3); // the landing chart rises close to the hero above it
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
    if (first && !reduce() && opts.reveal !== false && steps.length > 0) { first = false; queueReplay(); }
    const p = replay ?? Infinity, end = Math.min(R, x(p)), seen = (i) => i + 1 <= p;
    // a marker or label grows in over ~0.4 trade after the replay reaches it (computed per frame: the SVG is redrawn every frame)
    const grown = (i) => { if (p === Infinity) return 1; const a = Math.min(1, (p - i - 1) * 2.5); return a < 0.7 ? (a / 0.7) * 1.25 : 1.25 - ((a - 0.7) / 0.3) * 0.25; };
    const g = node('g', {}, svg);
    let d = `M${L} ${y(vals[0])}`;
    vals.slice(1).forEach((v, i) => { if (seen(i)) d += `H${x(i + 1)}V${y(v)}`; });
    d += `H${end}`;
    // suspended: a hatched band from the suspension onwards, "Suspended" written on it
    const sIdx = steps.findIndex((s) => s.kind === 'susp');
    node('path', { class: 'area', d: `${d}V${B}H${L}Z` }, g);
    if (sIdx >= 0 && seen(sIdx)) {
      node('rect', { x: x(sIdx + 1), y: T, width: end - x(sIdx + 1), height: B - T, fill: `url(#hatch-${opts.uid ?? 'c'})` }, g);
      node('text', { class: 'lbl', x: x(sIdx + 1) + 8, y: T + 14 }, g).textContent = 'Suspended';
    }
    if (sv.length) { // the threshold S (TCP's ssthresh), stepped like the window
      let sd = `M${L} ${y(sv[0])}`;
      sv.slice(1).forEach((v, i) => { if (seen(i)) sd += `H${x(i + 1)}V${y(v)}`; });
      node('path', { class: 'thresh', d: `${sd}H${end}` }, g);
      if (p === Infinity) node('text', { class: 'lbl', x: size === 'hero' ? R - 32 : R, y: y(sv.at(-1)) - 6, 'text-anchor': 'end' }, g).textContent = `Threshold S ${usd(sv.at(-1), 0)}`;
    }
    node('path', { class: 'line', d }, g);
    if (sv.length && size !== 'mini') { // phase labels under the line: one per run of the same phase, each halving on its own
      const runs = [];
      steps.forEach((s, i) => { const r = runs.at(-1); if (!s.phase) return; if (r && r.phase === s.phase && s.phase !== 'md') r.end = i; else runs.push({ phase: s.phase, start: i, end: i }); });
      // place each label under its run, measured: on a collision move down a row, else drop it (the tooltip still names the phase)
      const hit = (a, b) => a.x < b.x + b.width + 4 && b.x < a.x + a.width + 4 && a.y < b.y + b.height && b.y < a.y + a.height;
      const placed = [...svg.querySelectorAll('.lbl')].map((t) => t.getBBox());
      for (const r of runs) {
        const live = r.end === steps.length - 1;
        if ((live && k < 1) || !seen(r.start)) continue; // lands with the new step, or when the replay reaches it
        const held = r.phase === 'md' && vals[r.start + 1] === vals[r.start]; // halve clamped to the floor: S halved, W held
        const pop = live && popLast && p === Infinity;
        const t = node('text', { class: `phase${pop ? ' in' : ''}`, x: x(r.start + 1) + 6, y: Math.min(B - 6, y(vals[r.start + 1]) + 20), ...(pop ? { style: 'animation-delay:0.1s' } : {}), ...(p < Infinity ? { opacity: Math.min(1, grown(r.start)) } : {}) }, svg);
        t.textContent = held ? 'Halved, floor holds' : PHASE_WORDS[r.phase];
        let bb = t.getBBox();
        if (bb.x + bb.width > R - 4) { t.setAttribute('x', R - 4 - bb.width); bb = t.getBBox(); }
        for (let i = 0; i < 2 && placed.some((o) => hit(o, bb)); i++) { t.setAttribute('y', Number(t.getAttribute('y')) + 17); bb = t.getBBox(); }
        if (placed.some((o) => hit(o, bb)) || bb.y + bb.height > B + 2) { t.remove(); continue; }
        placed.push(bb);
      }
    }
    if (size !== 'hero' && size !== 'mini') node('line', { class: 'axis', x1: L, x2: R, y1: B, y2: B }, svg);
    // markers, then hit areas (hover shows details, click opens the transaction)
    steps.forEach((s, i) => {
      const isLast = i === steps.length - 1;
      if ((isLast && k < 1) || !seen(i)) return; // a moving new step pops in when it lands; the replay shows only what it reached
      const cx = x(i + 1), cy = y(vals[i + 1]), top = Math.min(cy, y(vals[i])), r = size === 'mini' ? 0.7 : 1;
      const popped = isLast && popLast && p === Infinity, gs = grown(i);
      const a = popped ? { style: 'animation-delay:0s' } : gs < 1 || p < Infinity ? { transform: `translate(${cx} ${cy}) scale(${gs}) translate(${-cx} ${-cy})` } : {};
      const c = (name) => `${name}${popped ? ' pop' : ''}`;
      if (s.kind === 'clean') node('circle', { class: c('m-clean'), cx, cy, r: 5 * r, ...a }, svg);
      if (s.kind === 'agent' || s.kind === 'susp') node('path', { class: c('m-agent'), d: `M${cx - 8 * r} ${top - 20 * r}h${16 * r}l${-8 * r} ${13 * r}z`, ...a }, svg);
      if (s.kind === 'market') node('circle', { class: c('m-market'), cx, cy: top - 15 * r, r: 7 * r, ...a }, svg);
    });
    if (k === 1) popLast = false;
    if (size !== 'mini' && p === Infinity) steps.forEach((s, i) => {
      const a = node('a', { href: EXPLORER + s.tx, target: '_blank', rel: 'noopener', 'aria-label': `${KIND_WORDS[s.kind]}, window ${usd(s.before)} to ${usd(s.W)} tUSD, open transaction` }, svg);
      const hit = node('rect', { class: 'hit', x: x(i + 1) - (R - L) / n / 2, y: T - 24, width: Math.max(24, (R - L) / n), height: B - T + 24 }, a);
      const show = () => {
        tip.hidden = false;
        tip.innerHTML = `<b>${KIND_WORDS[s.kind]}</b>${s.reason ? `: ${REASON_WORDS[s.reason] ?? s.reason}` : ''}${s.phase && opts.tcp ? `<br>${PHASE_LONG[s.phase]}` : ''}<br>Window ${usd(s.before)} → ${usd(s.W)} tUSD<br><span class="muted">${new Date(s.t).toLocaleString()} · click for the transaction</span>`;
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
  }

  /** The draw-in, once: waits until the chart is on screen, then replays the history trade by trade (about 2.6 s). */
  function queueReplay() {
    replay = 0;
    const go = () => {
      const n = data.steps.length + 1, per = Math.min(170, 2600 / n), t0 = performance.now();
      revealEnd = t0 + per * (n + 0.5);
      const f = (t) => {
        replay = (t - t0) / per;
        if (replay >= n + 0.5) { replay = null; tween = null; draw(); return; }
        draw(); tween = requestAnimationFrame(f);
      };
      tween = requestAnimationFrame(f);
    };
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { io.disconnect(); go(); } }, { threshold: 0.35 });
    io.observe(box);
  }

  let lastW = 0; // redraw on real width changes only, so the first observer callback can't cut the draw-in short
  new ResizeObserver(() => { const w = box.clientWidth; if (w !== lastW && !tween) { lastW = w; draw(); } }).observe(box);
  return {
    setFloor(f) { opts.floor = f; setTimeout(() => { if (!tween) draw(); }, Math.max(0, revealEnd - performance.now())); }, // after the draw-in, never cutting it short
    update(next, { animate = false } = {}) {
      data = next;
      renderTable();
      if (replay !== null) return; // the running replay draws the new data
      if (!animate || reduce() || !next.steps.length) return draw();
      cancelAnimationFrame(tween);
      popLast = true;
      const t0 = performance.now();
      const f = (t) => { const p = Math.min(1, (t - t0) / 450); draw(1 - (1 - p) ** 3); tween = p < 1 ? requestAnimationFrame(f) : null; };
      tween = requestAnimationFrame(f);
    },
  };
}
