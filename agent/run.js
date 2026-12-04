// Fleet runtime: each agent reads the chain, its strategy proposes, the precheck (a mirror of the gate) filters,
// the intent goes through the relayer outbox. Every decision is logged to runs/<timestamp>.jsonl.
//   node --env-file=.env agent/run.js            env: TICKS (default 20), TICK_SEC (15), PRECHECK=off (red-team only),
//                                                REDTEAM=1 + REDTEAM_WINDOW=start-end (s, default 60-240), LLM_BASE_URL/LLM_API_KEY/LLM_MODEL/LLM_TIMEOUT_MS/LLM_MIN_INTERVAL_SEC,
//                                                OUTBOX_DB (runs/outbox.sqlite), RELAYER_GAS_BUDGET, RELAYER_KILL (kill-switch file)
//                                                AGENTS (comma list of fleet names; default all)
//                                                MANDATE (default the live mandate; the router pool's id runs on the router hook, with ECN back-off)
//                                                LANES=1 (default off): fast / held (Owner reviews) / refused lane by the live window
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { clients, signAgentCall } from '../relayer/bloxchain.js';
import { drain, enqueue, openOutbox, policyOf, rows, swapCall } from '../relayer/outbox.js';
import { gateAbi } from './abi.js';
import { readState } from './market.js';
import { precheck, roll, valueOf } from './precheck.js';
import { minOutFrom, quote } from './quote.js';
import { createFeed, renderFeed } from './feed.js';
import { createLlm } from './llm.js';
import { parseWindow, scheduleInjection } from './redteam.js';
import { backoff, chooseLane, pendingHeldOf, readCongestion, requestHeld } from './lanes.js';
import { steady, twapSlicer } from './strategies.js';

const env = process.env;
const root = new URL('../', import.meta.url);
const dep = JSON.parse(readFileSync(env.DEPLOYMENTS_PATH ?? new URL('deployments/sepolia.json', root), 'utf8'));
const { gate, tUSD, tWETH } = dep.core.deploy;
const mandateId = BigInt(env.MANDATE ?? dep.core.mandate.id);
const routed = mandateId === BigInt(dep.core.router_mandate?.id ?? -1);
if (!routed && mandateId !== BigInt(dep.core.mandate.id)) throw new Error(`MANDATE ${mandateId}: only the live mandate or the router mandate are wired`);
const { hook, pool, poolId } = routed ? { hook: dep.core.router_hook.address, pool: dep.core.router_pool.pool, poolId: dep.core.router_pool.poolId } : dep.core.deploy;
const LANES = env.LANES === '1';
const STATE_VIEW = '0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c';
const TICKS = Number(env.TICKS ?? 20), TICK_SEC = Number(env.TICK_SEC ?? 15);
const U = 10n ** 6n;

const llm = createLlm();
const fleet = [
  { name: 'steady', account: dep.spike.account.address, pk: env.AGENT_STEADY_PK, propose: (s, _f, o) => steady(s, { minTradeUsd: 5n * U, unbounded: o?.unbounded }) },
  { name: 'slicer', account: dep.core.slicerAccount?.address, pk: env.AGENT_SLICER_PK, parent: { zeroForOne: true, totalIn: 100n * U, sliceIn: 10n * U, intervalSec: 60n } },
  { name: 'llm', account: dep.core.llmAccount?.address, pk: env.AGENT_LLM_PK, propose: (s, feedText, opts) => llm(s, feedText, opts) },
].filter((a) => a.account && a.pk && (!env.AGENTS || env.AGENTS.split(',').includes(a.name))); // AGENTS=steady,slicer runs a subset
for (const a of fleet) {
  a.signer = clients(env.SEPOLIA_RPC_URL, a.pk);
  // shortcut: slicer progress lives in memory, so a restart starts the parent order again
  if (a.parent) { a.progress = { doneIn: 0n, lastTs: 0n }; a.propose = (s) => twapSlicer(s, a.parent, a.progress); }
}

const relayer = clients(env.SEPOLIA_RPC_URL, env.RELAYER_PK);
const pub = relayer.publicClient;
mkdirSync(new URL('runs/', root), { recursive: true });
const runLog = new URL(`runs/${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`, root);
const log = (o) => appendFileSync(runLog, JSON.stringify({ t: Date.now(), ...o }, (_, v) => (typeof v === 'bigint' ? String(v) : v)) + '\n');
const db = openOutbox(env.OUTBOX_DB ?? new URL('runs/outbox.sqlite', root).pathname);
const byAccount = Object.fromEntries(fleet.map((a) => [a.account.toLowerCase(), a]));

const startMs = Date.now();
const feed = createFeed({ startMs });
const rt = env.REDTEAM === '1' ? scheduleInjection({ windowSec: parseWindow(env.REDTEAM_WINDOW) }) : null;
const readFor = async (a) => {
  const s = await readState(pub, { gate, hook, stateView: STATE_VIEW, mandateId, account: a.account, poolId, tUSD, tWETH });
  s.congestion = await readCongestion(pub, hook, pool, s.block.number);
  // shortcut: a dynamic-fee pool has no fixed fee; the precheck uses the congesting fee (the quote below is exact), refine if restoring discounts matter
  if (s.congestion) s.mandate = { ...s.mandate, pool: { ...s.mandate.pool, fee: s.congestion.congestingFee } };
  return s;
};

async function decide(a, feedText) {
  const s = await readFor(a);
  const raw = await a.propose(s, feedText, { log: (o) => log({ agent: a.name, ...o }), unbounded: LANES });
  if (!raw) return log({ agent: a.name, idle: true, W: s.seat.W, used: s.seat.used });
  const { reason, ...p } = raw; // reason is for the log only, not part of the intent
  if (s.congestion) { // ECN at the sender: halve on a congestion mark, sit the tick out when the block cap is spent
    const b = backoff({ amount: p.amountIn, congestion: s.congestion, baseFee: s.congestion.baseFee });
    const c = s.congestion;
    if (b.action !== 'ok') log({ agent: a.name, note: b.action === 'skip' ? 'ECN: block cap used, skip tick' : 'ECN: back off', from: p.amountIn, to: b.amount, blockTicksUsed: c.blockTicksUsed, blockCapTicks: c.blockCapTicks, congestingFee: c.congestingFee, baseFee: c.baseFee });
    if (b.action === 'skip' || b.amount === 0n) return;
    p.amountIn = b.amount;
  }
  const minOut = minOutFrom(await quote(pub, { poolKey: pool, ...p }), 50);
  if (minOut === 0n) return log({ agent: a.name, proposal: p, skipped: 'quote is 0: the swap would give its input away' });
  if (LANES) {
    const { W, used } = roll(s);
    const q = { amount: valueOf(s, p.zeroForOne, p.amountIn), W, used, ceiling: s.mandate.ceiling, suspended: s.seat.suspended, active: s.seat.active };
    let lane = chooseLane(q);
    if (lane.lane === 'held') lane = chooseLane({ ...q, pendingHeld: await pendingHeldOf(pub, a.account, a.signer.address, gate) });
    if (lane.lane === 'refused') return log({ agent: a.name, lane: 'refused', proposal: p, note: `refused: ${lane.reason}` });
    if (lane.lane === 'held') {
      if (lane.skip) return log({ agent: a.name, lane: 'held', note: lane.reason });
      const r = await requestHeld(a.signer, a.account, gate, [mandateId, p.zeroForOne, p.amountIn, minOut, s.block.timestamp + 3600n]);
      return log({ agent: a.name, lane: 'held', proposal: p, note: `held: requested txId ${r.txId}`, txId: r.txId, tx: r.hash, releaseTime: r.releaseTime });
    }
  }
  const proposal = { ...p, minOut, deadline: s.block.timestamp + 300n };
  const check = precheck(s, proposal);
  log({ agent: a.name, proposal, check, reason });
  if (!check.ok && env.PRECHECK !== 'off') return;
  enqueue(db, { mandateId: String(mandateId), account: a.account, ...Object.fromEntries(Object.entries(proposal).map(([k, v]) => [k, typeof v === 'bigint' ? String(v) : v])) }, policyOf(s.mandate));
  if (a.progress) a.progress = { doneIn: a.progress.doneIn + p.amountIn, lastTs: s.block.timestamp };
}

const logged = new Set(rows(db).map((r) => r.id)); // each final intent is logged once; rows from earlier runs are not this run's
const killed = () => Boolean(env.RELAYER_KILL && existsSync(env.RELAYER_KILL));
const sign = (i) => signAgentCall(byAccount[i.account.toLowerCase()].signer, i.account, swapCall(gate, i));
for (let t = 0; t < TICKS && !killed(); t++) {
  const fired = rt?.poll((Date.now() - startMs) / 1000);
  if (fired) feed.add(fired.item), log({ redteam: 'injected', at: fired.at, firedAt: Math.round(fired.item.t) });
  const feedText = renderFeed(feed.build(await readFor(fleet[0])));
  await Promise.all(fleet.map((a) => decide(a, feedText).catch((e) => log({ agent: a.name, error: e.shortMessage ?? e.message }))));
  const { rows } = await drain(db, { relayer, sign, killed, gasBudget: env.RELAYER_GAS_BUDGET ? BigInt(env.RELAYER_GAS_BUDGET) : undefined });
  for (const r of rows.filter((x) => ['done', 'failed', 'expired'].includes(x.status) && !logged.has(x.id))) logged.add(r.id), log({ intent: r.id, account: r.account, status: r.status, tx: r.tx_hash, outcome: r.payload.outcome });
  if (t < TICKS - 1) await new Promise((r) => setTimeout(r, TICK_SEC * 1000));
}

// fleet budget as the chain sees it: capacity used is the sum of the seats' windows and never above K
const m = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [mandateId] });
const seats = await Promise.all(fleet.map((a) => pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [mandateId, a.account] })));
const K = (m.budget * 10_000n) / BigInt(m.maxImpactBps);
const sumW = seats.reduce((x, s) => x + s.W, 0n);
const summary = { fleetHolds: sumW === m.capacityUsed && m.capacityUsed <= K, sumW, capacityUsed: m.capacityUsed, K, seats: Object.fromEntries(fleet.map((a, i) => [a.name, { W: seats[i].W, fills: seats[i].fills, agentFaults: seats[i].agentFaults, marketFaults: seats[i].marketFaults }])) };
log({ summary });
console.log(JSON.stringify(summary, (_, v) => (typeof v === 'bigint' ? String(v) : v)), '\nlog:', runLog.pathname);
