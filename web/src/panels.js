// Router pool panel (live congestion fee + SwapPriced events) and ENS policy panel (the steward's decisions).
import { parseAbi } from 'viem';
import { decide, ensGetText, POLICY_KEYS, readFleet } from '../../agent/steward.js';
import { chunkedLogs } from './history.js';
import { $, el, shortAddr, txLink } from './ui.js';
import { usd } from './wchart.js';

const hookAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function congestion(PoolKey key) view returns (uint24, int24, uint32, uint32)',
  'event SwapPriced(bytes32 indexed poolId, address indexed sender, uint256 mandateId, address account, bool zeroForOne, int24 preTick, int24 postTick, int24 twapTick, uint24 feePips, uint32 blockTicksUsed, bool restoring)',
]);
const pct = (pips) => `${(Number(pips) / 1e4).toFixed(3).replace(/\.?0+$/, '')} %`;
const kv = (k, v) => { const d = el('div'); d.append(el('b', '', v), k); return d; };

async function router(pub, cfg) {
  const r = cfg.router, box = $('rtlive'), list = $('rtevents');
  try {
    const [fee, dev, used, cap] = await pub.readContract({ address: r.hook, abi: hookAbi, functionName: 'congestion', args: [r.pool] });
    const d = el('div', 'kv'); d.append(kv('congesting fee (clean restoring swaps pay half)', pct(fee)), kv('deviation from average, ticks', String(dev)), kv('block ticks used / cap', `${used} / ${cap}`));
    box.replaceChildren(d, el('p', 'muted', `Hook ${shortAddr(r.hook)}, pool ${shortAddr(r.poolId)}, read live from congestion(PoolKey).`));
  } catch (e) { box.textContent = `congestion() failed: ${e.shortMessage ?? e.message}`; }
  const head = await pub.getBlockNumber();
  const { logs, failed } = await chunkedLogs(pub, { address: r.hook, event: hookAbi.find((x) => x.name === 'SwapPriced'), args: { poolId: r.poolId } }, BigInt(cfg.deployBlock), head);
  logs.sort((a, b) => Number(b.blockNumber - a.blockNumber) || b.logIndex - a.logIndex);
  list.replaceChildren(...logs.slice(0, 15).map((l) => {
    const a = l.args, li = el('li');
    li.append(`block ${l.blockNumber} · mandate ${a.mandateId} · fee ${pct(a.feePips)} · ${a.restoring ? 'restoring (half fee)' : 'not restoring'} · ticks ${a.preTick} → ${a.postTick} (avg ${a.twapTick}) · `, txLink(l.transactionHash));
    return li;
  }));
  if (!logs.length) list.append(el('li', 'muted', 'No SwapPriced events found.'));
  if (failed.length) list.append(el('li', 'muted', `${failed.length} block range(s) failed (${failed[0][2]}); showing what loaded.`));
}

async function policy(pub, cfg) {
  const mandate = `mandate-1.${cfg.parent}`, t = $('ptable'), s = $('pstatus');
  $('pname').textContent = mandate; s.textContent = 'reading ENS …';
  try {
    const st = await readFleet(ensGetText(pub), mandate), acts = decide(st.policy, st.agents);
    const row = (tag, cells) => { const tr = el('tr'); cells.forEach((c) => tr.append(el(tag, '', c))); return tr; };
    const sym = { keep: '✓ keep', prune: '✗ prune', hire: '＋ hire', refuse: '⊘ refuse' };
    t.replaceChildren(t.querySelector('caption'), row('th', ['agent', 'window', 'status', 'agentFaults', 'decision', 'reason', 'ENS record behind it']),
      ...acts.map((a) => { const r = st.agents.find((x) => x.name === a.name)?.records ?? {}; return row('td', [a.name, /^\d+$/.test(r.window ?? '') ? `${usd(r.window)} tUSD` : '-', r.status ?? '-', r.agentFaults ?? '-', sym[a.kind], a.reason, a.key ?? '-']); }));
    s.textContent = `policy: ${POLICY_KEYS.map((k) => `${k}=${st.policy[k] ?? '(unset)'}`).join(', ')} · throttle.fleet = ${st.fleet ?? '(unset)'} · read ${new Date().toLocaleTimeString()}`;
  } catch (e) { s.textContent = `ENS read failed: ${e.shortMessage ?? e.message}`; }
}

export function startPanels(pub, cfg) {
  router(pub, cfg).catch((e) => { $('rtlive').textContent = `router panel failed: ${e.shortMessage ?? e.message}`; });
  $('prefresh').onclick = () => policy(pub, cfg);
  policy(pub, cfg);
}
