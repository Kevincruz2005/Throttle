// Replay: the gate's Filled / Refused / WindowChanged / Suspended history from Sepolia, played back on the existing Chart.js setup.
import { Chart, DASH, themeCharts } from './chart-theme.js';
import { gateAbi } from './chain.js';
import { loadHistory } from './history.js';
import { capacityK } from './lib.js';
import { $, el, shortAddr, txLink } from './ui.js';
import { tusdOf } from './gate.js';
import { usd } from './wchart.js';

const SYM = { Filled: '●', WindowChanged: '▮', Suspended: '▨' };
const when = (t) => new Date(t).toLocaleString();
const amount = (e) => (tusdOf(e) != null ? `${usd(tusdOf(e))} tUSD` : `${(Number(e.amountIn) / 1e18).toPrecision(3)} tWETH`); // a refusal records only its input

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
    plugins: { legend: { labels: { usePointStyle: true, filter: (i, d) => !d.datasets[i.datasetIndex].marker } }, tooltip: { callbacks: { title: (i) => (i[0].dataset.phase ? '' : when(i[0].parsed.x)) } } },
  } });
  const wChart = mk($('rchart'), { title: { display: true, text: 'window W (tUSD)' }, ticks: { callback: (v) => (v / 1e6).toLocaleString() } });
  const shChart = mk($('rshare'), { title: { display: true, text: '% of K' } });
  const phChart = new Chart($('rphase'), { type: 'scatter', data: { datasets: [] }, options: { animation: false, maintainAspectRatio: false, parsing: false,
    plugins: { legend: { labels: { usePointStyle: true } } }, scales: { x: { beginAtZero: true, title: { display: true, text: '' }, ticks: { callback: (v) => (v / 1e6).toLocaleString() } }, y: { beginAtZero: true, title: { display: true, text: '' }, ticks: { callback: (v) => (v / 1e6).toLocaleString() } } } } });

  let t = themeCharts();
  function draw() {
    const id = sel.value, all = events.filter((e) => e.m === id), n = Number(pos.value), ev = all.slice(0, n), k = K[id];
    const accts = [...new Set(all.map((e) => e.acct))], tEnd = ev.length ? ev[ev.length - 1].t : Date.now();
    const ds = [], sh = [];
    accts.forEach((a, i) => {
      const c = t.ink, dash = DASH[i % DASH.length], w = ev.filter((e) => e.acct === a && e.kind === 'WindowChanged');
      if (!w.length) return;
      const pts = [{ x: w[0].t, y: w[0].oldW }, ...w.map((e) => ({ x: e.t, y: e.W })), { x: tEnd, y: w[w.length - 1].W }];
      const spts = [...w.map((e) => ({ x: e.t, y: e.S })), { x: tEnd, y: w[w.length - 1].S }];
      ds.push({ label: `${name(a)} W`, data: pts, stepped: 'before', pointStyle: 'line', borderColor: c, backgroundColor: t.area, borderDash: dash, borderWidth: 2.5, pointRadius: 0, fill: i === 0 ? 'origin' : false, order: i === 0 ? 5 : 2 }); // the filled area under every other line
      ds.push({ label: `${name(a)} S`, data: spts, stepped: 'before', pointStyle: 'line', borderColor: t.muted, borderDash: dash.length ? dash : [1, 0], borderWidth: 1, pointRadius: 0, order: 3 });
      sh.push({ label: `${name(a)} share of K`, data: pts.map((p) => ({ x: p.x, y: (p.y / k) * 100 })), stepped: 'before', pointStyle: 'line', borderColor: c, borderDash: dash, borderWidth: 2, pointRadius: 0 });
      const wAt = (t) => { let y = w[0].oldW; for (const e of w) if (e.t <= t) y = e.W; return y; };
      const mark = (label, list, style, color, r, rotation = 0, fillC = color) => list.length && ds.push({ label, marker: true, data: list.map((e) => ({ x: e.t, y: wAt(e.t) })), showLine: false, pointStyle: style, rotation, pointRadius: r, pointHoverRadius: r + 2, borderColor: color, backgroundColor: fillC, pointBorderWidth: style === 'circle' && fillC !== color ? 3 : 1.5, order: 1 });
      const mine = ev.filter((e) => e.acct === a);
      mark(`${name(a)} clean trade ●`, mine.filter((e) => e.kind === 'Filled'), 'circle', t.ink, 3.5);
      mark(`${name(a)} agent's fault ▼`, mine.filter((e) => e.kind === 'Refused' && e.fault === 1), 'triangle', t.af, 8, 180);
      mark(`${name(a)} market's fault ◯`, mine.filter((e) => e.kind === 'Refused' && e.fault === 2), 'circle', t.mf, 7, 0, t.panel);
      mark(`${name(a)} suspended ▨`, mine.filter((e) => e.kind === 'Suspended'), 'rect', t.ink, 8);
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
      phChart.options.scales.x.title.text = `${name(a1)} window (tUSD)`; phChart.options.scales.y.title.text = `${name(a2)} window (tUSD)`;
      phChart.data.datasets = [
        { label: 'window pair over time (dot = latest)', data: path, showLine: true, pointStyle: 'line', borderColor: t.ink, backgroundColor: t.ink, borderWidth: 2, pointRadius: (c) => (c.dataIndex === path.length - 1 ? 7 : 2), phase: true },
        // K is far above today's windows, so the capacity line is drawn only when it fits the plot; the diagonal spans the data
        ...(k <= 4 * lim ? [{ label: 'capacity W1 + W2 = K', data: [{ x: 0, y: k }, { x: k, y: 0 }], showLine: true, borderColor: t.ink, borderDash: [4, 3], pointRadius: 0, phase: true }] : []),
        { label: 'equal shares', data: [{ x: 0, y: 0 }, { x: lim, y: lim }], showLine: true, borderColor: t.muted, borderDash: [1, 3], pointRadius: 0, phase: true }];
    } else phChart.data.datasets = [];
    phChart.update();
    $('rpos-t').textContent = `${n} / ${all.length} events${ev.length ? ` · ${when(tEnd)}` : ''}`;
    $('revents').replaceChildren(...ev.slice().reverse().map((e) => {
      const li = el('li'), cls = e.kind === 'Refused' ? (e.fault === 1 ? 'agent' : 'market') : '';
      const sym = el('span', `sym ${e.kind === 'Refused' ? (e.fault === 2 ? 'mf' : 'af') : ''}`, e.kind === 'Refused' ? (e.fault === 2 ? '◯' : '▼') : SYM[e.kind]);
      sym.setAttribute('aria-hidden', 'true');
      const text = { Filled: `filled ${amount(e)}, impact ${e.impactBps} bps`, Refused: `refused ${e.reason}, ${['no fault', "the agent's fault", "the market's fault"][e.fault]}, ${amount(e)}`,
        WindowChanged: `window ${usd(e.oldW)} → ${usd(e.W)} tUSD (S ${usd(e.S)}) ${e.why}`, Suspended: 'suspended' }[e.kind];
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
}
