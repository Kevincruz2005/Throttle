// Live windows of one mandate's agents (Fleet page): WindowChanged / Suspended since the gate's deploy, plus each seat read live every 12 s.
import { getAbiItem } from 'viem';
import { gateAbi } from './chain.js';
import { Chart, DASH, themeCharts } from './chart-theme.js';
import { chunkedLogs } from './history.js';
import { capacityK } from './lib.js';
import { el, statusOf, tagEl } from './ui.js';

const wEv = getAbiItem({ abi: gateAbi, name: 'WindowChanged' }), sEv = getAbiItem({ abi: gateAbi, name: 'Suspended' });
const usd = (v) => (Number(v) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 });

/** els: { canvas, status, seats, onMandate(m, K) }; accounts: { label: address }. Returns stop(). */
export function startChart(pub, cfg, { mandateId, accounts, ...els }) {
  const id = BigInt(mandateId), labels = Object.keys(accounts), byAcct = Object.fromEntries(labels.map((l) => [accounts[l].toLowerCase(), l]));
  const events = [], ts = new Map();
  let next = BigInt(cfg.deployBlock), seats = {}, mandate, timer, stopped = false, t = themeCharts();
  const chart = new Chart(els.canvas, { type: 'line', data: { datasets: [] }, options: {
    animation: false, maintainAspectRatio: false, parsing: false, interaction: { mode: 'nearest', intersect: false },
    scales: { x: { type: 'linear', grid: { display: false }, ticks: { maxTicksLimit: 8, callback: (v) => new Date(v).toLocaleDateString([], { month: 'short', day: 'numeric' }) } },
      y: { title: { display: true, text: 'window (tUSD)' }, ticks: { callback: (v) => usd(v) }, beginAtZero: true } },
    plugins: { tooltip: { callbacks: { title: (i) => new Date(i[0].parsed.x).toLocaleString(), label: (i) => `${i.dataset.label}: ${usd(i.parsed.y)} tUSD` } } },
  } });

  function render() {
    if (!mandate || stopped) return;
    const now = Date.now(), t0 = Math.min(...events.map((e) => e.t), now), used = Number(mandate.capacityUsed);
    const shown = labels.filter((l) => seats[l]?.active || events.some((e) => e.label === l));
    const ds = shown.map((l, i) => {
      const mine = events.filter((e) => e.W !== null && e.label === l);
      // from the first event (or, if the window never moved, from the start) to the live value now
      const pts = [{ x: t0, y: mine.length ? mine[0].oldW : Number(seats[l].W) }, ...mine.map((e) => ({ x: e.t, y: e.W })), { x: now, y: Number(seats[l].W) }];
      return { label: `${l} (${statusOf(seats[l])})`, data: pts, stepped: 'before', pointStyle: 'line', borderColor: t.ink, borderWidth: 2.5, borderDash: DASH[i % DASH.length], pointRadius: 0,
        backgroundColor: t.area, fill: i === 0 ? 'origin' : false, order: i === 0 ? 9 : 1 }; // the filled area is drawn first, under the other lines
    });
    // K (in the header) is far above today's windows; drawing it would flatten every sawtooth, so the line is capacity used now
    ds.push({ label: `capacity used now: ${usd(used)} tUSD`, data: [{ x: t0, y: used }, { x: now, y: used }], borderColor: t.muted, borderDash: [2, 4], borderWidth: 1.5, pointRadius: 0, pointStyle: 'line' });
    chart.data.datasets = ds;
    chart.update();
    els.seats?.replaceChildren(...shown.map((l) => {
      const s = seats[l], d = el('div', `seat${s.suspended ? ' susp' : ''}`);
      d.append(el('strong', 'mono', l), tagEl(s), el('span', '', `window ${usd(s.W)} tUSD, ${s.fills} fills, ${s.agentFaults} agent faults, ${s.marketFaults} market faults`));
      return d;
    }));
  }

  async function refresh() {
    const head = await pub.getBlockNumber();
    let missing = 0;
    if (head >= next) {
      const { logs, failed } = await chunkedLogs(pub, { address: cfg.gate, events: [wEv, sEv], args: { mandateId: id } }, next, head);
      missing = failed.length; // a gap: keep `next` and drop this batch, so the whole range is asked again on the next refresh
      if (!missing) {
      const mine = logs.filter((l) => byAcct[l.args.account.toLowerCase()]).sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
      next = head + 1n;
      await Promise.all([...new Set(mine.map((l) => l.blockNumber))].filter((b) => !ts.has(b)).map(async (b) => ts.set(b, Number((await pub.getBlock({ blockNumber: b })).timestamp) * 1000)));
      for (const l of mine) events.push({ label: byAcct[l.args.account.toLowerCase()], t: ts.get(l.blockNumber), W: l.eventName === 'WindowChanged' ? Number(l.args.newW) : null, oldW: l.eventName === 'WindowChanged' ? Number(l.args.oldW) : null });
      }
    }
    [mandate, seats] = await Promise.all([
      pub.readContract({ address: cfg.gate, abi: gateAbi, functionName: 'mandateOf', args: [id] }),
      Promise.all(labels.map((l) => pub.readContract({ address: cfg.gate, abi: gateAbi, functionName: 'seatOf', args: [id, accounts[l]] }))).then((r) => Object.fromEntries(labels.map((l, i) => [l, r[i]]))),
    ]);
    if (stopped) return; // the user switched mandate while this one was loading
    els.onMandate?.(mandate, capacityK(mandate));
    render();
    els.status.textContent = missing ? `Some history didn't load from the public RPC; retrying in 12 s. Live windows below are current.` : `${events.length} window events since block ${cfg.deployBlock}. Updated ${new Date().toLocaleTimeString()}; refreshes every 12 s.`;
  }
  const tick = () => refresh().catch((e) => { els.status.textContent = `Couldn't read Sepolia: ${e.shortMessage ?? e.message}. Retrying in 12 s.`; });
  tick();
  timer = setInterval(tick, 12000);
  return () => { stopped = true; clearInterval(timer); chart.destroy(); };
}
