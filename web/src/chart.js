import Chart from 'chart.js/auto';
import { getAbiItem } from 'viem';
import { gateAbi } from './chain.js';
import { capacityK } from './lib.js';

const CHUNK = 9000n; // public RPC getLogs limit is 50 000 blocks (publicnode); stay well under
const COLORS = { steady: '#2563eb', slicer: '#d97706', llm: '#7c3aed' };
const wEv = getAbiItem({ abi: gateAbi, name: 'WindowChanged' }), sEv = getAbiItem({ abi: gateAbi, name: 'Suspended' });

async function logsSince(pub, cfg, from, to) {
  const out = [];
  for (let a = from; a <= to; a += CHUNK) {
    const toBlock = a + CHUNK - 1n < to ? a + CHUNK - 1n : to;
    out.push(...(await pub.getLogs({ address: cfg.gate, events: [wEv, sEv], args: { mandateId: BigInt(cfg.mandateId) }, fromBlock: a, toBlock })));
  }
  return out;
}

export async function startChart(pub, cfg, els) {
  const byAcct = Object.fromEntries(cfg.labels.map((l) => [cfg.accounts[l].toLowerCase(), l]));
  const events = []; // {label, block, W?, suspended?}
  const ts = new Map();
  let next = BigInt(cfg.deployBlock), seats = {}, mandate;
  const stamp = async (blocks) => {
    await Promise.all([...new Set(blocks)].filter((b) => !ts.has(b)).map(async (b) => ts.set(b, Number((await pub.getBlock({ blockNumber: b })).timestamp) * 1000)));
  };
  const chart = new Chart(els.canvas, { type: 'line', data: { datasets: [] }, options: {
    animation: false, maintainAspectRatio: false, parsing: false,
    scales: { x: { type: 'linear', ticks: { callback: (v) => new Date(v).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) } }, y: { title: { display: true, text: 'window W (tUSD)' }, ticks: { callback: (v) => (v / 1e6).toLocaleString() }, beginAtZero: true } },
    plugins: { tooltip: { callbacks: { title: (i) => new Date(i[0].parsed.x).toLocaleString() } } },
  } });

  async function refresh() {
    const head = await pub.getBlockNumber();
    if (head >= next) {
      const logs = (await logsSince(pub, cfg, next, head)).filter((l) => byAcct[l.args.account.toLowerCase()]);
      next = head + 1n;
      await stamp(logs.map((l) => l.blockNumber));
      for (const l of logs) events.push({ label: byAcct[l.args.account.toLowerCase()], t: ts.get(l.blockNumber), W: l.eventName === 'WindowChanged' ? Number(l.args.newW) : null, susp: l.eventName === 'Suspended', why: l.args.why });
    }
    [mandate, seats] = await Promise.all([
      pub.readContract({ address: cfg.gate, abi: gateAbi, functionName: 'mandateOf', args: [BigInt(cfg.mandateId)] }),
      Promise.all(cfg.labels.map((l) => pub.readContract({ address: cfg.gate, abi: gateAbi, functionName: 'seatOf', args: [BigInt(cfg.mandateId), cfg.accounts[l]] }))).then((r) => Object.fromEntries(cfg.labels.map((l, i) => [l, r[i]]))),
    ]);
    const now = Date.now(), t0 = Math.min(...events.map((e) => e.t), now);
    const K = Number(capacityK(mandate)), used = Number(mandate.capacityUsed);
    const ds = cfg.labels.map((l) => {
      const pts = events.filter((e) => e.W !== null && e.label === l).map((e) => ({ x: e.t, y: e.W }));
      const s = seats[l], susp = s.suspended;
      pts.push({ x: now, y: Number(s.W) }); // live value from the seat, extends the last step to now
      const marks = events.filter((e) => e.susp && e.label === l).map((e) => e.t);
      return { label: `${l}${susp ? (s.W === 0n ? ' (paused)' : ' (SUSPENDED)') : ''}`, data: pts, stepped: 'before', borderColor: susp ? '#b3261e' : COLORS[l], backgroundColor: COLORS[l],
        borderDash: susp ? [6, 4] : [], pointRadius: (c) => (marks.includes(c.raw?.x) ? 7 : 2), pointStyle: (c) => (marks.includes(c.raw?.x) ? 'crossRot' : 'circle') };
    });
    const flat = (label, y, color) => ({ label, data: [{ x: t0, y }, { x: now, y }], borderColor: color, borderDash: [2, 3], pointRadius: 0 });
    // K (in the status line) is far above today's windows; drawing it would flatten every sawtooth
    chart.data.datasets = [...ds, flat(`capacityUsed = ${(Number(used) / 1e6).toLocaleString()} tUSD`, used, '#667')];
    chart.update();
    els.status.textContent = `${events.length} gate events since block ${cfg.deployBlock}; updated ${new Date().toLocaleTimeString()} (polls every 12 s). K = budget·10000/maxImpactBps; capacityUsed is the current value (no history event).`;
    els.seats.replaceChildren(...cfg.labels.map((l) => {
      const s = seats[l], d = document.createElement('div');
      d.className = `seat${s.suspended ? ' susp' : ''}`;
      d.textContent = `${l}: W ${s.W}, ${!s.active ? 'unenrolled' : s.suspended ? (s.W === 0n ? 'paused' : 'SUSPENDED') : 'active'}, fills ${s.fills}, agent faults ${s.agentFaults}, market faults ${s.marketFaults}`;
      return d;
    }));
  }
  const tick = () => refresh().catch((e) => (els.status.textContent = `chart error: ${e.shortMessage ?? e.message}; retrying`));
  await tick();
  setInterval(tick, 12000);
}
