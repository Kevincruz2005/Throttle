// Hero diagram: steady's real trades on Sepolia drawn the way TCP textbooks draw slow start. The agent sends, the gate answers
// (Filled / Refused / Refunded), and the boxes on the left are its window, one box per mandate step. Nothing is simulated:
// every arrow is a transaction, every box count a WindowChanged event. Slow start's doubling is not drawn because it never
// happened on Sepolia (the floor keeps W >= S); it applies to portable trust and reinstatement only.
import { tusdOf } from './gate.js';
import { EXPLORER } from './ui.js';
import { REASON_WORDS, usd } from './wchart.js';

const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const NS = 'http://www.w3.org/2000/svg';
const AX = 122, GX = 362, TOP = 14, LANE = 42, SHOW = 8; // agent and gate lifelines; lane geometry; trades visible at once

/** Per step: the round it belongs to, whether it is an owner-approved held trade, and whether it is idle decay with no trade.
 *  A round ends where W changes (grow, halve or decay), like `_grow` firing once credited >= W. Held trades earn no credit
 *  (`swapEscalated`: no window, cooldown, credit or penalty), so they and the idle gap belong to no round. */
export function roundsOf(steps) {
  let r = 1, open = false; // open: the current round already has trades
  return steps.map((s) => {
    const held = s.kind === 'clean' && Number(tusdOf(s) ?? 0) > Number(s.before), idle = !s.amountIn;
    const round = held || idle ? null : r;
    if (round) open = true;
    // a window change ends the round; idle decay right after a round already ended starts no new one
    if (!held && Number(s.W) !== Number(s.before) && (!idle || open)) { r++; open = false; }
    return { round, held, idle };
  });
}

const node = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs ?? {})) e.setAttribute(k, v); parent?.append(e); return e; };
const text = (parent, attrs, str) => Object.assign(node('text', attrs, parent), { textContent: str });
const grow = (e, ms, from = 'scaleX(0)') => e.animate([{ transform: from, opacity: 0.2 }, { transform: 'none', opacity: 1 }], { duration: ms, easing: 'cubic-bezier(.3,.7,.3,1)', fill: 'both' }).finished;
const tr = (x, y) => `translate(${x}px, ${y}px)`;
/** A segment drawn as a labelled box resting on its arrow: dir 1 = agent to gate (line y 9 to 14), -1 = the answer back (y 28 to 33). */
function packet(parent, cls, label, x, dir, ratio = null, over = '') {
  const bar = ratio != null, h = bar ? 19 : 15;
  const g = node('g', { class: `f-pkt ${cls}` }, parent), t = text(g, { x: 0, y: bar ? 1 : 4, 'text-anchor': 'middle' }, label);
  const w = Math.ceil((t.getComputedTextLength?.() || label.length * 6.4) + 14), r = node('rect', { x: -w / 2, y: -h / 2, width: w, height: h, rx: 3 });
  g.insertBefore(r, t);
  if (bar) { // the trade's size against the window it is checked against: the whole bar is the window
    node('rect', { x: -w / 2 + 5, y: 4.5, width: w - 10, height: 3, rx: 1.5, class: 'f-track' }, g);
    node('rect', { x: -w / 2 + 5, y: 4.5, width: (w - 10) * Math.min(1, ratio), height: 3, rx: 1.5, class: `f-fill ${over}` }, g);
  }
  const lo = AX + 5 + w / 2, hi = GX - 5 - w / 2, cx = Math.min(hi, Math.max(lo, x));
  const y = dir === 1 ? (px) => 9 + 5 * (px - AX) / (GX - AX) : (px) => 28 + 5 * (GX - px) / (GX - AX);
  g.style.transform = tr(cx, y(cx));
  return { g, x: cx, x0: dir === 1 ? lo : hi, y };
}
const slide = (p, ms) => p.g.animate([{ transform: tr(p.x0, p.y(p.x0)), opacity: 0 }, { opacity: 1, offset: 0.2 }, { transform: tr(p.x, p.y(p.x)), opacity: 1 }], { duration: ms, easing: 'cubic-bezier(.3,.7,.3,1)', fill: 'both' }).finished;
const fade = (e, ms) => e.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms, fill: 'both' }).finished;

export function mountFlow(box, data, step) {
  const steps = data.steps.filter((s) => s.kind !== 'change' || s.W !== s.before);
  if (!box || !steps.length) return;
  const info = roundsOf(steps), n = steps.filter((s) => s.amountIn).length;
  const rises = steps.map((s) => Number(s.W) - Number(s.before)).filter((d) => d > 0);
  const unit0 = Number(step) || (rises.length ? Math.min(...rises) : Number(data.start) / 2); // one box = the mandate's step
  const maxW = Math.max(Number(data.start), ...steps.map((s) => Number(s.W)));
  const unit = maxW / unit0 > 8 ? maxW / 8 : unit0;
  box.setAttribute('aria-label', `steady's ${n} real trades on Sepolia, drawn like TCP's diagram: the agent sends, the gate answers filled or refused, and the window, drawn as boxes, grows or halves. It is now ${usd(steps.at(-1).W)} tUSD.`);
  box.innerHTML = `<svg viewBox="0 0 ${GX + 12} ${TOP + SHOW * LANE}" aria-hidden="true">
    <text class="f-cap" x="0" y="11">window (replay)</text><text class="f-w" x="0" y="34"></text><g class="f-box"></g>
    <line class="f-life" x1="${AX}" y1="${TOP}" x2="${AX}" y2="${TOP + SHOW * LANE}"/><line class="f-life" x1="${GX}" y1="${TOP}" x2="${GX}" y2="${TOP + SHOW * LANE}"/>
    <text class="f-end" x="${AX}" y="10" text-anchor="middle">agent</text><text class="f-end" x="${GX}" y="10" text-anchor="middle">gate</text>
    <g class="f-rounds"></g><g class="f-lanes"></g>
  </svg><figcaption><span class="g-now">Loading steady's trades…</span><span class="g-sub">Real trades, replayed like TCP. One box = ${usd(unit, 0)} tUSD. Slow start never occurred.</span></figcaption>`;
  const $ = (c) => box.querySelector(c), lanesG = $('.f-lanes'), roundsG = $('.f-rounds'), boxG = $('.f-box'), wNum = $('.f-w'), now = $('.g-now');

  let shownW = null, prevCount = 0;
  function setWindow(W, how) {
    wNum.textContent = usd(W);
    const count = Math.max(1, Math.ceil(W / unit - 1e-9)), full = Math.floor(W / unit + 1e-9), bw = Math.min(11, Math.floor(92 / count) - 2);
    boxG.replaceChildren();
    for (let i = 0; i < count; i++) {
      const r = node('rect', { x: i * (bw + 2) + 0.6, y: 44, width: bw, height: 12, rx: 2, class: i < full ? 'on' : '' }, boxG);
      if (i >= full) { // the part-filled last box: how far W is into its step
        node('rect', { x: i * (bw + 2) + 0.6, y: 44, width: Math.max(0, bw * (W / unit - full)), height: 12, rx: 2, class: 'on part' }, boxG);
      }
      if (how === 'grow' && shownW != null && i >= prevCount - 1) r.animate([{ transform: 'scale(.4)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 400, delay: Math.max(0, i - prevCount + 1) * 60, easing: 'cubic-bezier(.3,1.4,.5,1)', fill: 'backwards' });
    }
    if (how === 'halve' || how === 'drop') boxG.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 500 });
    shownW = W; prevCount = count;
  }

  const shown = []; // visible lanes, oldest first: { g, j }
  const place = (l, k) => { l.g.style.transform = `translateY(${TOP + k * LANE}px)`; };
  function drawRounds() {
    roundsG.replaceChildren();
    const labelled = new Set();
    for (let a = 0; a < shown.length;) {
      const rd = info[shown[a].j].round;
      let b = a;
      while (b + 1 < shown.length && info[shown[b + 1].j].round === rd) b++;
      if (rd != null) {
        const y1 = TOP + a * LANE + 5, y2 = TOP + b * LANE + LANE - 3;
        node('path', { d: `M${AX - 6} ${y1}H${AX - 12}V${y2}H${AX - 6}`, class: 'f-round' }, roundsG);
        if (!labelled.has(rd)) { labelled.add(rd); text(roundsG, { x: AX - 16, y: (y1 + y2) / 2 + 4, 'text-anchor': 'end', class: 'f-rl' }, `Rnd ${rd}`); }
      }
      a = b + 1;
    }
    fade(roundsG, 250);
  }

  // short enough for one lane: a market fault is "price moved"; other reasons use their words only when brief
  const brief = (r) => { const w = REASON_WORDS[r] ?? r ?? 'by the gate'; return w.length > 28 ? r : w; };
  const why = (s) => (s.kind === 'market' ? 'Refunded: price moved' : s.reason === 'OVER_WINDOW' ? 'Refused: over its window' : `Refused: ${brief(s.reason)}`);
  const verdict = (s, inf) => {
    const v = tusdOf(s), W = usd(s.W), B = usd(s.before), amt = v ? `${usd(v)} tUSD` : 'its request';
    if (inf.held) return { ret: 'Owner approved: filled', cls: 'held', how: 'hold', say: `${amt}, over its window, so held and approved by the owner. It earns no credit; the window stays ${W}.` };
    if (s.kind === 'clean' && Number(s.W) > Number(s.before)) return { ret: 'Filled', cls: '', how: 'grow', say: `${amt}, filled. The round is full, so the window grows ${B} → ${W}.` };
    if (s.kind === 'clean' && Number(s.W) < Number(s.before)) return { ret: 'Filled, then idle decay', cls: '', how: 'drop', say: `${amt}, filled after idle epochs: the window had decayed ${B} → ${W}.` };
    if (s.kind === 'clean') return { ret: 'Filled', cls: '', how: 'hold', say: `${amt}, filled. Credit toward the next step; window ${W}.` };
    if (s.kind === 'market') return { ret: why(s), cls: 'mf', how: 'hold', say: `${amt}, the market's fault: refunded, no strike, window unchanged at ${W}.` };
    if (Number(s.W) < Number(s.before)) return { ret: why(s), cls: 'af', how: 'halve', say: `${amt}, the agent's fault: refused, and the window halves ${B} → ${W}.` };
    return { ret: why(s), cls: 'af', how: 'hold', say: `${amt}, the agent's fault: refused. The floor holds the window at ${W}.` };
  };

  function makeLane(j, s, inf, k) {
    const g = node('g', { class: 'f-lane' }, lanesG), lane = { g, j };
    place(lane, k);
    const v = verdict(s, inf);
    if (inf.idle) { // no trade: the window decays between rounds
      const t = text(g, { x: (AX + GX) / 2, y: 20, 'text-anchor': 'middle', class: 'f-idle' }, `idle: the window decays ${usd(s.before)} → ${usd(s.W)}`);
      return { lane, parts: [t], v: { how: 'drop', say: `Idle epochs, no trades: the window decays ${usd(s.before)} → ${usd(s.W)}.` } };
    }
    const dash = inf.held ? ' held' : '';
    const fwd = node('path', { d: `M${AX} 9L${GX} 14`, class: `f-fwd${dash}` }, g), fh = node('path', { d: `M${GX} 14l-8 -3.5v7z`, class: 'f-head' }, g);
    const ret = node('path', { d: `M${GX} 28L${AX} 33`, class: `f-ret ${v.cls}` }, g), rh = node('path', { d: `M${AX} 33l8 -3.5v7z`, class: `f-head ${v.cls}` }, g);
    const amt = tusdOf(s), ratio = amt && Number(s.before) > 0 ? Number(amt) / Number(s.before) : null, over = ratio > 1; // size against its window; the bar is drawn only on an overrun
    const link = () => { const a = node('a', { href: EXPLORER + s.tx, target: '_blank', rel: 'noopener' }, g); node('title', {}, a).textContent = 'Open this transaction on Etherscan'; return a; };
    const pf = packet(link(), dash.trim(), amt ? `${usd(amt)} tUSD${over ? `, ${ratio.toFixed(1)}× window` : ''}` : 'request', AX + 0.36 * (GX - AX), 1, over ? ratio : null, inf.held ? 'held' : 'over');
    const pr = packet(link(), v.cls, v.ret, AX + 0.62 * (GX - AX), -1);
    for (const e of [fwd, fh, ret, rh, pf.g, pr.g]) e.style.opacity = 0;
    return { lane, v, pk: { pf, pr }, steps: { fwd, fh, ret, rh, pf: pf.g, pr: pr.g } };
  }

  const finishLane = (m) => { if (m.steps) for (const e of Object.values(m.steps)) e.style.opacity = 1; else m.parts?.forEach((e) => { e.style.opacity = 1; }); };

  if (reduce()) { // a still frame: the last trades and the window now
    const tail = steps.map((s, j) => j).slice(-SHOW);
    tail.forEach((j, k) => { const m = makeLane(j, steps[j], info[j], k); shown.push(m.lane); finishLane(m); });
    drawRounds(); setWindow(Number(steps.at(-1).W), 'init');
    now.textContent = `Window now ${usd(steps.at(-1).W)} tUSD after ${n} trades.`;
    return;
  }

  let visible = false;
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; }).observe(box);
  const ready = async () => { while (!visible || document.hidden) await wait(400); };

  (async () => {
    for (;;) {
      lanesG.replaceChildren(); roundsG.replaceChildren(); shown.length = 0; setWindow(Number(data.start), 'init'); let i = 0;
      for (let j = 0; j < steps.length; j++) {
        const s = steps[j], inf = info[j];
        await ready();
        if (shown.length === SHOW) { // slide the diagram up one lane
          const old = shown.shift();
          // the leaving lane moves up and out with the rest instead of fading in place under the next one
          old.g.style.transition = 'transform 350ms cubic-bezier(.2,.7,.2,1), opacity 250ms'; old.g.style.transform = `translateY(${TOP - LANE}px)`; old.g.style.opacity = 0;
          setTimeout(() => old.g.remove(), 400);
          roundsG.replaceChildren();
          shown.forEach((l, k) => { l.g.style.transition = 'transform 350ms cubic-bezier(.2,.7,.2,1)'; place(l, k); });
          await wait(380);
        }
        const m = makeLane(j, s, inf, shown.length); shown.push(m.lane);
        const v = m.v; if (!inf.idle) i++;
        now.textContent = inf.idle ? v.say : `Trade ${i} of ${n}: ${tusdOf(s) ? `${usd(tusdOf(s))} tUSD` : 'its request'}…`;
        if (inf.idle) { await fade(m.parts[0], 400); setWindow(Number(s.W), v.how); drawRounds(); await wait(1300); continue; }
        const { fwd, fh, ret, rh } = m.steps, { pf, pr } = m.pk;
        [fwd, ret].forEach((e) => { e.style.opacity = ''; e.style.transformBox = 'fill-box'; });
        fwd.style.transformOrigin = '0 50%'; ret.style.transformOrigin = '100% 50%';
        await Promise.all([grow(fwd, 560), slide(pf, 560)]); await fade(fh, 120); // the packet travels to the gate
        await wait(220);
        await Promise.all([grow(ret, 560), slide(pr, 560)]); await fade(rh, 150); // and the gate's answer travels back
        setWindow(Number(s.W), v.how); drawRounds();
        now.textContent = `Trade ${i} of ${n}: ${v.say}`;
        await wait(1500);
      }
      await wait(2600);
    }
  })();
}
