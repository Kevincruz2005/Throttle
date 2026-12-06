// Gate history from Sepolia: Filled / Refused / WindowChanged / Suspended, normalized and timestamped. No chart code here, so any page can use it.
import { getAbiItem, parseAbi } from 'viem';
import { gateAbi } from './chain.js';

const CHUNK = 9000n, CONCURRENCY = 3; // public RPCs cap getLogs ranges and prune old logs
export const REASONS = ['NONE', 'OVER_WINDOW', 'POOL_NOT_ALLOWED', 'DEADLINE', 'COOLDOWN', 'SUSPENDED', 'SPOT_DEVIATES', 'IMPACT_EXCEEDED', 'MIN_OUT'];
const extra = parseAbi([
  'event Filled(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut, uint16 impactBps, uint256 credited)',
  'event Refused(uint256 indexed mandateId, address indexed account, uint8 reason, uint8 fault, uint256 amountIn)',
]);
export const abi = [...gateAbi, ...extra];
const EVENTS = ['Filled', 'Refused', 'WindowChanged', 'Suspended'].map((name) => getAbiItem({ abi, name }));

/** getLogs over [from, to] in CHUNK-block pieces, CONCURRENCY at a time. Returns { logs, failed: [[from, to, message]] }; never throws. */
export async function chunkedLogs(pub, params, from, to) {
  const jobs = [];
  for (let a = from; a <= to; a += CHUNK) jobs.push([a, a + CHUNK - 1n < to ? a + CHUNK - 1n : to]);
  const logs = [], failed = [];
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < jobs.length) {
      const [a, b] = jobs[i++];
      for (let k = 0; ; k++) { // public RPCs fail a share of getLogs calls at random: a retry usually reaches another node
        try { logs.push(...(await pub.getLogs({ ...params, fromBlock: a, toBlock: b }))); break; } catch (e) {
          if (k === 2) { failed.push([a, b, e.shortMessage ?? e.message]); break; }
          await new Promise((r) => setTimeout(r, 800 * (k + 1)));
        }
      }
    }
  }));
  return { logs, failed };
}

const norm = (l) => {
  const a = l.args, e = { kind: l.eventName, block: Number(l.blockNumber), idx: l.logIndex, tx: l.transactionHash, m: String(a.mandateId), acct: a.account.toLowerCase() };
  if (e.kind === 'WindowChanged') Object.assign(e, { oldW: Number(a.oldW), W: Number(a.newW), S: Number(a.S), why: a.why });
  if (e.kind === 'Refused') Object.assign(e, { reason: REASONS[a.reason] ?? a.reason, fault: Number(a.fault), amountIn: String(a.amountIn) });
  if (e.kind === 'Filled') Object.assign(e, { amountIn: String(a.amountIn), amountOut: String(a.amountOut), impactBps: Number(a.impactBps) });
  return e;
};

/** Block timestamps (ms) for `blocks`, 6 at a time; misses are left out. */
async function stamps(pub, blocks, have = {}) {
  const need = [...new Set(blocks)].filter((b) => !have[b]);
  let i = 0, fail = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (i < need.length) { const b = need[i++]; try { have[b] = Number((await pub.getBlock({ blockNumber: BigInt(b) })).timestamp) * 1000; } catch { fail++; } }
  }));
  return { ts: have, fail };
}

/** Gate events of `mandateIds` in [from, head], normalized and timestamped, without the cache (small ranges: the playground's mandate). */
export async function eventsSince(pub, cfg, mandateIds, from) {
  const head = await pub.getBlockNumber();
  const { logs, failed } = await chunkedLogs(pub, { address: cfg.gate, events: EVENTS, args: { mandateId: mandateIds.map(BigInt) } }, BigInt(from), head);
  if (failed.length && !logs.length) throw new Error(failed[0][2]);
  const events = logs.map(norm).sort((a, b) => a.block - b.block || a.idx - b.idx);
  const { ts } = await stamps(pub, events.map((e) => e.block));
  return events.map((e) => ({ ...e, t: ts[e.block] ?? Date.now() - (Number(head) - e.block) * 12000 }));
}

export async function loadHistory(pub, cfg, note = () => {}) {
  const key = `throttle.replay.v2.${cfg.gate}.${cfg.mandateIds}`, head = await pub.getBlockNumber();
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
  const tsFail = (await stamps(pub, cache.events.map((e) => e.block), cache.ts)).fail;
  const hb = await pub.getBlock({ blockNumber: head }).catch(() => null), est = (b) => (hb ? Number(hb.timestamp) * 1000 : Date.now()) - (Number(head) - b) * 12000;
  if (tsFail) notes.push(`${tsFail} block timestamp(s) estimated at 12 s per block`);
  try { localStorage.setItem(key, JSON.stringify(cache)); } catch { notes.push('cache not saved (storage full)'); }
  return { events: cache.events.map((e) => ({ ...e, t: cache.ts[e.block] ?? est(e.block) })), notes, head: Number(head) };
}

