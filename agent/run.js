// Fleet runtime: each agent reads the chain, its strategy proposes, the precheck (a mirror of the gate) filters,
// the intent goes through the relayer outbox. Every decision is logged to runs/<timestamp>.jsonl.
//   node --env-file=.env agent/run.js            env: TICKS (default 20), TICK_SEC (15), PRECHECK=off (red-team only),
//                                                REDTEAM=1 + REDTEAM_WINDOW=start-end (s, default 60-240), LLM_BASE_URL/LLM_API_KEY/LLM_MODEL/LLM_TIMEOUT_MS/LLM_MIN_INTERVAL_SEC,
//                                                OUTBOX_DB (runs/outbox.sqlite), RELAYER_GAS_BUDGET, RELAYER_KILL (kill-switch file)
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { keccak256, toBytes } from 'viem';
import { clients, signAgentCall } from '../relayer/bloxchain.js';
import { drain, enqueue, openOutbox, rows, swapCall } from '../relayer/outbox.js';
import { gateAbi } from './abi.js';
import { readState } from './market.js';
import { precheck } from './precheck.js';
import { minOutFrom, quote } from './quote.js';
import { createFeed, renderFeed } from './feed.js';
import { createLlm } from './llm.js';
import { parseWindow, scheduleInjection } from './redteam.js';
import { steady, twapSlicer } from './strategies.js';

const env = process.env;
const root = new URL('../', import.meta.url);
const dep = JSON.parse(readFileSync(env.DEPLOYMENTS_PATH ?? new URL('deployments/sepolia.json', root), 'utf8'));
const { gate, hook, tUSD, tWETH, pool, poolId } = dep.core.deploy;
const mandateId = BigInt(dep.core.mandate.id);
const STATE_VIEW = '0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c';
const TICKS = Number(env.TICKS ?? 20), TICK_SEC = Number(env.TICK_SEC ?? 15);
const U = 10n ** 6n;

const llm = createLlm();
const fleet = [
  { name: 'steady', account: dep.spike.account.address, pk: env.AGENT_STEADY_PK, propose: (s) => steady(s, { minTradeUsd: 5n * U }) },
  { name: 'slicer', account: dep.core.slicerAccount?.address, pk: env.AGENT_SLICER_PK, parent: { zeroForOne: true, totalIn: 100n * U, sliceIn: 10n * U, intervalSec: 60n } },
  { name: 'llm', account: dep.core.llmAccount?.address, pk: env.AGENT_LLM_PK, propose: (s, feedText, opts) => llm(s, feedText, opts) },
].filter((a) => a.account && a.pk);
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

/** Policy version: the mandate's configuration (not its live usage), so a config change re-keys every intent. */
const policyOf = (m) => keccak256(toBytes(JSON.stringify({ ...m, capacityUsed: undefined }, (_, v) => (typeof v === 'bigint' ? String(v) : v))));

const startMs = Date.now();
const feed = createFeed({ startMs });
const rt = env.REDTEAM === '1' ? scheduleInjection({ windowSec: parseWindow(env.REDTEAM_WINDOW) }) : null;
const readFor = (a) => readState(pub, { gate, hook, stateView: STATE_VIEW, mandateId, account: a.account, poolId, tUSD, tWETH });

async function decide(a, feedText) {
  const s = await readFor(a);
  const raw = await a.propose(s, feedText, { log: (o) => log({ agent: a.name, ...o }) });
  if (!raw) return log({ agent: a.name, idle: true, W: s.seat.W, used: s.seat.used });
  const { reason, ...p } = raw; // reason is for the log only, not part of the intent
  const minOut = minOutFrom(await quote(pub, { poolKey: pool, ...p }), 50);
  if (minOut === 0n) return log({ agent: a.name, proposal: p, skipped: 'quote is 0: the swap would give its input away' });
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
