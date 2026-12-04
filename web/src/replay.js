// Replay: the gate's Filled / Refused / WindowChanged / Suspended history from Sepolia, played back on the existing Chart.js setup.
import Chart from 'chart.js/auto';
import { getAbiItem, parseAbi } from 'viem';
import { gateAbi } from './chain.js';
import { capacityK } from './lib.js';
import { $, el, shortAddr, txLink } from './ui.js';

const CHUNK = 9000n, CONCURRENCY = 3; // public RPCs cap getLogs ranges and prune old logs
export const REASONS = ['NONE', 'OVER_WINDOW', 'POOL_NOT_ALLOWED', 'DEADLINE', 'COOLDOWN', 'SUSPENDED', 'SPOT_DEVIATES', 'IMPACT_EXCEEDED', 'MIN_OUT'];
const COLORS = ['#2563eb', '#d97706', '#7c3aed', '#0f766e'];
const extra = parseAbi([
  'event Filled(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut, uint16 impactBps, uint256 credited)',
  'event Refused(uint256 indexed mandateId, address indexed account, uint8 reason, uint8 fault, uint256 amountIn)',
]);
const abi = [...gateAbi, ...extra];
const EVENTS = ['Filled', 'Refused', 'WindowChanged', 'Suspended'].map((name) => getAbiItem({ abi, name }));
const SYM = { Filled: '●', Refused: '▲', WindowChanged: '▮', Suspended: '✕' };

/** getLogs over [from, to] in CHUNK-block pieces, CONCURRENCY at a time. Returns { logs, failed: [[from, to, message]] }; never throws. */
export async function chunkedLogs(pub, params, from, to) {
  const jobs = [];
  for (let a = from; a <= to; a += CHUNK) jobs.push([a, a + CHUNK - 1n < to ? a + CHUNK - 1n : to]);
  const logs = [], failed = [];
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < jobs.length) {
      const [a, b] = jobs[i++];
      try { logs.push(...(await pub.getLogs({ ...params, fromBlock: a, toBlock: b }))); } catch (e) { failed.push([a, b, e.shortMessage ?? e.message]); }
    }
  }));
  return { logs, failed };
}

const norm = (l) => {
  const a = l.args, e = { kind: l.eventName, block: Number(l.blockNumber), idx: l.logIndex, tx: l.transactionHash, m: String(a.mandateId), acct: a.account.toLowerCase() };
  if (e.kind === 'WindowChanged') Object.assign(e, { oldW: Number(a.oldW), W: Number(a.newW), S: Number(a.S), why: a.why });
  if (e.kind === 'Refused') Object.assign(e, { reason: REASONS[a.reason] ?? a.reason, fault: Number(a.fault), amountIn: String(a.amountIn) });
  if (e.kind === 'Filled') Object.assign(e, { amountIn: String(a.amountIn), impactBps: Number(a.impactBps) });
  return e;
};

async function loadHistory(pub, cfg, note) {
  const key = `throttle.replay.${cfg.gate}.${cfg.mandateIds}`, head = await pub.getBlockNumber();
  let cache = { to: cfg.deployBlock - 1, events: [], ts: {} };
  try { const c = JSON.parse(localStorage.getItem(key)); if (c?.events) cache = c; } catch { /* no cache */ }
  const from = BigInt(cache.to) + 1n, notes = [];
  if (from <= head) {
    note(`fetching blocks ${from}–${head} …`);
    const { logs, failed } = await chunkedLogs(pub, { address: cfg.gate, events: EVENTS, args: { mandateId: cfg.mandateIds.map(BigInt) } }, from, head);
    cache.events.push(...logs.map(norm));
    // a failed chunk is not cached as done: only advance `to` when everything loaded
    if (failed.length) notes.push(`${failed.length} block range(s) failed (${failed[0][2]}); showing what loaded`);
    else cache.to = Number(head);
  }
  const seen = new Set();
  cache.events = cache.events.filter((e) => { const k = `${e.tx}:${e.idx}`; return !seen.has(k) && seen.add(k); }).sort((a, b) => a.block - b.block || a.idx - b.idx);
  const need = [...new Set(cache.events.map((e) => e.block))].filter((b) => !cache.ts[b]);
  let i = 0, tsFail = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (i < need.length) { const b = need[i++]; try { cache.ts[b] = Number((await pub.getBlock({ blockNumber: BigInt(b) })).timestamp) * 1000; } catch { tsFail++; } }
  }));
  const hb = await pub.getBlock({ blockNumber: head }).catch(() => null), est = (b) => (hb ? Number(hb.timestamp) * 1000 : Date.now()) - (Number(head) - b) * 12000;
  if (tsFail) notes.push(`${tsFail} block timestamp(s) estimated at 12 s per block`);
  try { localStorage.setItem(key, JSON.stringify(cache)); } catch { notes.push('cache not saved (storage full)'); }
  return { events: cache.events.map((e) => ({ ...e, t: cache.ts[e.block] ?? est(e.block) })), notes, head: Number(head) };
}

const fmt = (n) => Number(n).toLocaleString();
const when = (t) => new Date(t).toLocaleString();

export async function startReplay(pub, cfg) {
  const t0 = performance.now(), byAcct = Object.fromEntries(cfg.labels.map((l) => [cfg.accounts[l].toLowerCase(), l]));
  const name = (a) => byAcct[a] ?? shortAddr(a);
  const { events, notes, head } = await loadHistory(pub, cfg, (s) => { $('rstatus').textContent = s; });
  const K = Object.fromEntries(await Promise.all(cfg.mandateIds.map(async (id) => [id, Number(capacityK(await pub.readContract({ address: cfg.gate, abi: gateAbi, functionName: 'mandateOf', args: [BigInt(id)] })))])));
  const counts = Object.fromEntries(cfg.mandateIds.map((id) => [id, events.filter((e) => e.m === id).length]));
  const sel = $('rsel'), pos = $('rpos'), playBtn = $('rplay');
  sel.replaceChildren(...cfg.mandateIds.map((id) => Object.assign(el('option', '', `Mandate ${id} (${counts[id]} events)`), { value: id })));
  let timer = null;
  const mk = (canvas, scaleY, extraOpts = {}) => new Chart(canvas, { type: 'line', data: { datasets: [] }, options: {
    animation: false, maintainAspectRatio: false, parsing: false, ...extraOpts,
    scales: { x: { type: 'linear', ticks: { callback: (v) => new Date(v).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) } }, y: { beginAtZero: true, ...scaleY }, ...(extraOpts.scales ?? {}) },
    plugins: { legend: { labels: { usePointStyle: true } }, tooltip: { callbacks: { title: (i) => (i[0].dataset.phase ? '' : when(i[0].parsed.x)) } } },
  } });
  const wChart = mk($('rchart'), { title: { display: true, text: 'window W (tUSD)' }, ticks: { callback: (v) => (v / 1e6).toLocaleString() } });
  const shChart = mk($('rshare'), { title: { display: true, text: '% of K' } });
  const phChart = new Chart($('rphase'), { type: 'scatter', data: { datasets: [] }, options: { animation: false, maintainAspectRatio: false, parsing: false,
    plugins: { legend: { labels: { usePointStyle: true } } }, scales: { x: { beginAtZero: true, title: { display: true, text: '' } }, y: { beginAtZero: true, title: { display: true, text: '' } } } } });

  function draw() {
    const id = sel.value, all = events.filter((e) => e.m === id), n = Number(pos.value), ev = all.slice(0, n), k = K[id];
    const accts = [...new Set(all.map((e) => e.acct))], tEnd = ev.length ? ev[ev.length - 1].t : Date.now();
    const ds = [], sh = [];
    accts.forEach((a, i) => {
      const c = COLORS[i % COLORS.length], w = ev.filter((e) => e.acct === a && e.kind === 'WindowChanged');
      if (!w.length) return;
      const pts = [{ x: w[0].t, y: w[0].oldW }, ...w.map((e) => ({ x: e.t, y: e.W })), { x: tEnd, y: w[w.length - 1].W }];
      const spts = [...w.map((e) => ({ x: e.t, y: e.S })), { x: tEnd, y: w[w.length - 1].S }];
      ds.push({ label: `${name(a)} W`, data: pts, stepped: 'before', borderColor: c, backgroundColor: c, pointRadius: 2 });
      ds.push({ label: `${name(a)} S`, data: spts, stepped: 'before', borderColor: c, borderDash: [5, 4], borderWidth: 1, pointRadius: 0 });
      sh.push({ label: `${name(a)} share of K`, data: pts.map((p) => ({ x: p.x, y: (p.y / k) * 100 })), stepped: 'before', borderColor: c, backgroundColor: c, pointRadius: 2 });
      const wAt = (t) => { let y = w[0].oldW; for (const e of w) if (e.t <= t) y = e.W; return y; };
      const mark = (label, list, style, color, r) => list.length && ds.push({ label, data: list.map((e) => ({ x: e.t, y: wAt(e.t) })), showLine: false, pointStyle: style, pointRadius: r, borderColor: color, backgroundColor: color, pointBorderWidth: 2 });
      const mine = ev.filter((e) => e.acct === a);
      mark(`${name(a)} filled`, mine.filter((e) => e.kind === 'Filled'), 'circle', '#157a3d', 3);
      mark(`${name(a)} agent fault ▲`, mine.filter((e) => e.kind === 'Refused' && e.fault === 1), 'triangle', '#b3261e', 8);
      mark(`${name(a)} market fault ◆`, mine.filter((e) => e.kind === 'Refused' && e.fault === 2), 'rectRot', '#9a6700', 8);
      mark(`${name(a)} suspended ✕`, mine.filter((e) => e.kind === 'Suspended'), 'crossRot', '#16181d', 9);
    });
    wChart.data.datasets = ds; wChart.update();
    shChart.data.datasets = sh; shChart.update();
    // phase plot: W of the first two agents against each other; the line W1 + W2 = K is full utilisation, the diagonal is equal shares
    const [a1, a2] = accts.filter((a) => all.some((e) => e.acct === a && e.kind === 'WindowChanged'));
    $('rphase-note').textContent = a2 ? 'A fair, efficient fleet converges to where the diagonal (equal shares) meets the capacity line W1 + W2 = K.' : 'This mandate has one agent, so there is no second window to plot against; see the share-of-K plot above.';
    if (a2) {
      let w1 = null, w2 = null; const path = [];
      for (const e of ev) if (e.kind === 'WindowChanged') { (e.acct === a1 ? (w1 = e.W) : e.acct === a2 ? (w2 = e.W) : 0); if (w1 != null && w2 != null) path.push({ x: w1, y: w2 }); }
      const lim = Math.max(1, ...path.flatMap((p) => [p.x, p.y])) * 1.2;
      phChart.options.scales.x.title.text = `${name(a1)} W`; phChart.options.scales.y.title.text = `${name(a2)} W`;
      phChart.data.datasets = [
        { label: 'window pair over time (dot = latest)', data: path, showLine: true, borderColor: '#2563eb', backgroundColor: '#2563eb', pointRadius: (c) => (c.dataIndex === path.length - 1 ? 7 : 2), phase: true },
        // K is far above today's windows, so the capacity line is drawn only when it fits the plot; the diagonal spans the data
        ...(k <= 4 * lim ? [{ label: 'capacity W1 + W2 = K', data: [{ x: 0, y: k }, { x: k, y: 0 }], showLine: true, borderColor: '#16181d', borderDash: [4, 3], pointRadius: 0, phase: true }] : []),
        { label: 'equal shares', data: [{ x: 0, y: 0 }, { x: lim, y: lim }], showLine: true, borderColor: '#667', borderDash: [1, 3], pointRadius: 0, phase: true }];
    } else phChart.data.datasets = [];
    phChart.update();
    $('rpos-t').textContent = `${n} / ${all.length} events${ev.length ? ` · ${when(tEnd)}` : ''}`;
    $('revents').replaceChildren(...ev.slice().reverse().map((e) => {
      const li = el('li'), cls = e.kind === 'Refused' ? (e.fault === 1 ? 'agent' : 'market') : '';
      const sym = el('span', `sym ${cls}`, e.kind === 'Refused' ? (e.fault === 1 ? '▲' : e.fault === 2 ? '◆' : '▲') : SYM[e.kind]);
      sym.setAttribute('aria-hidden', 'true');
      const text = { Filled: `filled ${fmt(e.amountIn)} in, impact ${e.impactBps} bps`, Refused: `refused ${e.reason}, ${['no fault', 'AGENT FAULT', 'MARKET FAULT'][e.fault]}, amount ${fmt(e.amountIn)}`,
        WindowChanged: `window ${fmt(e.oldW)} → ${fmt(e.W)} (S ${fmt(e.S)}) ${e.why}`, Suspended: 'SUSPENDED' }[e.kind];
      li.append(sym, `${when(e.t)} · ${name(e.acct)} · `, el('strong', cls, text), ' · ', txLink(e.tx));
      return li;
    }));
  }
  const reset = () => { const n = events.filter((e) => e.m === sel.value).length; pos.max = n; pos.value = n; draw(); };
  const stop = () => { clearInterval(timer); timer = null; playBtn.textContent = 'Play'; };
  sel.onchange = () => { stop(); reset(); };
  pos.oninput = () => { stop(); draw(); };
  playBtn.onclick = () => {
    if (timer) return stop();
    if (Number(pos.value) >= Number(pos.max)) pos.value = 0;
    playBtn.textContent = 'Pause';
    timer = setInterval(() => { pos.value = Number(pos.value) + 1; draw(); if (Number(pos.value) >= Number(pos.max)) stop(); }, 350);
  };
  reset();
  const ms = Math.round(performance.now() - t0);
  $('rstatus').textContent = `${events.length} events loaded (${cfg.mandateIds.map((id) => `mandate ${id}: ${counts[id]}`).join(', ')}) from blocks ${cfg.deployBlock}–${head} in ${ms} ms${notes.length ? `. Note: ${notes.join('; ')}` : ''}. Cached in this browser; later visits fetch only new blocks.`;
  window.__replay = { counts, ms, notes, total: events.length };
}
