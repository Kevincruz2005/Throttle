// Relayer HTTP endpoint: a browser (owner console) hands over an Owner-signed Bloxchain meta-tx; the RELAYER key (never leaves
// this machine) simulates it and broadcasts it. Listens on 127.0.0.1 only.
//   node --env-file=.env relayer/server.js
// Env: SEPOLIA_RPC_URL, RELAYER_PK, RELAYER_PORT (else PORT, else 8787), RELAYER_HOST (127.0.0.1), WEB_ORIGIN (comma list, default http://localhost:5173),
//      RELAYER_KILL (kill-switch file: exists -> 503), RELAYER_GAS_BUDGET (cumulative gas used by this process), RELAYER_RATE (per IP/min, 10),
//      RELAYER_OUTBOX_DB (outbox for /v1/intent, default runs/relayer-outbox.sqlite; keep it apart from the DB agent/run.js drains).
//
// POST /v1/intent { account, meta: <UNSIGNED meta-tx JSON from mcp build_intent>, signature }  (external agent's gate.swap; needs RELAYER_OUTBOX_DB)
//   Verified (digest recomputed, signature recovers to the signer, signer holds AGENT on the account), persisted in the outbox as 'signed'
//   (idempotent: the same swap is never stored twice), then drained by this process, the only broadcaster for that DB.
//   200 { status, duplicate, hash, outcome } | 400/403 rejected before any broadcast | 429 | 503.
// POST /v1/play { action: 'clean' | 'oversized' | 'slipped' }  (public playground agent, relayer/playground.js; needs PLAYGROUND_PK
//   and the scripts/playground.js setup; PLAYGROUND_GAS_BUDGET, its own budget apart from RELAYER_GAS_BUDGET; PLAYGROUND_RATE, presses/min
//   across all visitors, 6). 200 { action, refused } | { action, status, hash, outcome, before, after } | 429 busy | 503 budget spent.
// GET  /v1/health -> { ok, relayer, chainId, killed }
// POST /v1/meta   { account: "0x..", signed: <meta-tx JSON> }   (Content-Type: application/json, <= 64 KB)
//   signed = serializeMeta(sdkSignedMetaTx) from relayer/bloxchain.js: { txRecord{ txId, releaseTime, status, params{ requester, target,
//     value, gasLimit, operationType, executionSelector, executionParams }, message, resultHash, payment{ recipient, nativeTokenAmount,
//     erc20TokenAddress, erc20TokenAmount } }, params{ chainId, nonce, handlerContract, handlerSelector, action, deadline, maxGasPrice,
//     signer }, message, signature, data }; bigints are decimal strings. handlerSelector picks the handler: request-and-approve
//     execution, approve-time-lock-with-meta, cancel-time-lock-with-meta (only a pending gate.swapEscalated), or a guard/role config batch on the account itself; anything else -> 400.
//   200 { hash, gasUsed, receiptStatus, txStatus, error? }  txStatus = Bloxchain record status (COMPLETED | FAILED ...), error = decoded
//       inner revert when FAILED. 400 bad request | 403 refused (account/target/gate.swap) | 422 simulation reverted { error }
//       429 rate limit | 503 killed or gas budget spent.
//
// Browser client (copy it; `signed` comes from the SDK MetaTransactionSigner, then serializeMeta):
//   export async function relay(base, account, signed) {
//     const r = await fetch(`${base}/v1/meta`, { method: 'POST', headers: { 'content-type': 'application/json' },
//       body: JSON.stringify({ account, signed: JSON.parse(JSON.stringify(signed, (_, v) => typeof v === 'bigint' ? v.toString() : v)) }) });
//     const j = await r.json(); if (!r.ok) throw new Error(j.error); return j;
//   }
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { decodeErrorResult, encodeFunctionData, getAddress, keccak256, parseAbi, parseEventLogs, toFunctionSelector } from 'viem';
import { GuardController, RuntimeRBAC, explainError, txIdFromReceipt, txStatusName, GUARD_CONTROLLER_FUNCTION_SELECTORS as GCSEL, RUNTIME_RBAC_FUNCTION_SELECTORS as RRS } from '@bloxchain/sdk';
import { AGENT_ROLE, BROADCASTER_ROLE, GCS, SEND_GAS, clients, parseMeta, requestAndApproveData } from './bloxchain.js';
import { drain, enqueue, openOutbox, policyOf } from './outbox.js';
import { verifySignedSwap } from './intent.js';
import { PLAY_ACTIONS, buildPlay, playConfig, seatView } from './playground.js';
import { readState } from '../agent/market.js';
import { gateAbi } from './wiring.js';

const MAX_BODY = 64 * 1024;
const swapSelector = toFunctionSelector('swap(uint256,bool,uint128,uint128,uint64)');
const escSelector = toFunctionSelector('swapEscalated(uint256,bool,uint128,uint128,uint64)');
const resultAbi = parseAbi(['event TxExecutionResult(uint256 indexed txId, bytes result)']);
const errAbi = parseAbi(['error NotEnrolled()', 'error NoConsent()', 'error SuspendedSeat()', 'error ZeroAmount()', 'error Expired()', 'error OverCeiling()',
  'error MinOutNotMet(uint256 out, uint256 minOut)', 'error NotAdmin()', 'error NotEscalated()']);
// owner-signed config batches (guard / role) on the account itself: [account method, wrapper class, execution selector]
const BATCH = { [GCSEL.GUARD_CONFIG_BATCH_META_SELECTOR.toLowerCase()]: ['guardConfigBatchRequestAndApprove', GuardController, GCSEL.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR],
  [RRS.ROLE_CONFIG_BATCH_META_SELECTOR.toLowerCase()]: ['roleConfigBatchRequestAndApprove', RuntimeRBAC, RRS.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR] };
const decodeInner = (data) => { try { return decodeErrorResult({ abi: errAbi, data }).errorName; } catch { return data; } };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a ?? '');

/**
 * @param {{ relayer: {publicClient, walletClient, address}, chainId: number, gate: string, accounts: string[], codeHash?: string (keccak of the deployment accounts' runtime code; unlisted accounts must match it),
 *   db?: DatabaseSync (outbox for /v1/intent and /v1/play), origins?: string[], killed?: () => boolean, gasBudget?: bigint, rateLimit?: number,
 *   play?: { cfg: readState config + poolKey, sign: (intent) => signed meta-tx, gasBudget?: bigint, perMinute?: number } (the public playground agent) }} o
 */
export function createRelayerServer(o) {
  const { relayer, gate, origins = ['http://localhost:5173'], killed = () => false, gasBudget = 2n ** 64n, rateLimit = 10 } = o;
  const pub = relayer.publicClient;
  const known = new Set(o.accounts.map((a) => a.toLowerCase()));
  const hits = new Map(); // ip -> request timestamps (shortcut: in-memory, one process)
  let gasUsed = 0n, lock = Promise.resolve(), playQueue = 0, playGas = 0n, playHits = [];
  // the playground has its own gas budget and a global per-minute cap: spam can stop it, never the launcher or Owner console
  const playBudget = o.play?.gasBudget ?? 2n ** 64n, playPerMinute = o.play?.perMinute || 6;
  // its own outbox too: drain sends every open row in a DB, so a shared one would mix the two paths' rows, gas and failures
  const playDb = o.play ? (o.play.db ?? openOutbox(':memory:')) : null; // shortcut: in memory, a restart forgets an in-flight press (its meta-tx nonce still stops a second run); use a file if presses must survive restarts

  const reply = (res, status, body, cors) => {
    res.writeHead(status, { 'content-type': 'application/json', ...cors });
    res.end(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  };
  const fail = (status, error, extra) => Object.assign(new Error(error), { status, extra, ours: true }); // only these statuses reach the client

  const abiOf = (account) => new GuardController(null, null, account).abi;
  async function authorizeAccount(account) {
    if (known.has(account.toLowerCase())) return;
    // a contract that fakes hasRole must not get our gas: same runtime code as the admin account (46-byte factory proxy)
    if (!o.codeHash || keccak256(await pub.getCode({ address: account }).then((c) => c ?? '0x')) !== o.codeHash) throw fail(403, 'account is not served by this relayer');
    const ok = await pub.readContract({ address: account, abi: abiOf(account), functionName: 'hasRole', args: [BROADCASTER_ROLE, relayer.address], account: relayer.address }).catch(() => false);
    if (!ok) throw fail(403, 'account is not served by this relayer');
  }
  async function authorizeCall(account, target, selector) {
    if (same(selector, swapSelector)) throw fail(403, 'gate.swap goes through the outbox, not here');
    if (same(target, gate)) return;
    const allowed = await pub.readContract({ address: account, abi: abiOf(account), functionName: 'getFunctionWhitelistTargets', args: [selector], account: relayer.address }).catch(() => []);
    if (!allowed.some((t) => same(t, target))) throw fail(403, 'target is neither the gate nor allowlisted for that function');
  }

  async function meta(body) {
    const { account } = body;
    if (!isAddr(account) || typeof body.signed !== 'object' || !body.signed) throw fail(400, 'body must be { account, signed }');
    let signed;
    try { signed = parseMeta(body.signed); } catch (e) { throw fail(400, e.message); }
    const sel = String(signed.params.handlerSelector).toLowerCase();
    const approve = sel === GCS.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR.toLowerCase();
    const cancel = sel === GCS.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR.toLowerCase();
    const batch = BATCH[sel];
    if (!approve && !cancel && !batch && sel !== GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR.toLowerCase()) throw fail(400, 'unsupported handlerSelector');
    await authorizeAccount(account);
    if (!same(signed.params.handlerContract, account)) throw fail(400, 'handlerContract is not the account');
    if (signed.params.chainId !== BigInt(o.chainId)) throw fail(400, 'wrong chainId');

    const g = new GuardController(pub, null, account);
    // approve path: the contract executes the STORED record for txId, so that is what we vet (not what the client sent)
    const p = approve || cancel ? (await g.getTransaction(signed.txRecord.txId, relayer.address)).params : signed.txRecord.params;
    if (batch) { if (!same(p.target, account) || !same(p.executionSelector, batch[2])) throw fail(403, 'config batch must target the account itself'); }
    else await authorizeCall(account, p.target, p.executionSelector);

    if (cancel && !(same(p.target, gate) && same(p.executionSelector, escSelector))) throw fail(403, 'only a pending swapEscalated on the gate can be cancelled here');
    const data = approve || cancel
      ? encodeFunctionData({ abi: g.abi, functionName: approve ? 'approveTimeLockExecutionWithMetaTx' : 'cancelTimeLockExecutionWithMetaTx', args: [signed] })
      : batch ? encodeFunctionData({ abi: new batch[1](null, null, account).abi, functionName: batch[0], args: [signed] }) : requestAndApproveData(account, signed);
    try { await pub.call({ account: relayer.address, to: account, data, gas: SEND_GAS }); }
    catch (e) { throw fail(422, 'simulation reverted, nothing broadcast', { errorName: explainError(e)?.errorName ?? 'Unknown' }); }

    return (lock = lock.catch(() => {}).then(async () => { // one broadcast at a time: relayer nonce + budget accounting
      if (gasUsed >= gasBudget) throw fail(503, 'gas budget spent');
      const hash = await relayer.walletClient.sendTransaction({ to: account, data, gas: SEND_GAS });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      gasUsed += receipt.gasUsed;
      const out = { hash, gasUsed: receipt.gasUsed, receiptStatus: receipt.status };
      if (receipt.status !== 'success') return { ...out, txStatus: 'REVERTED' };
      const txId = approve || cancel ? signed.txRecord.txId : txIdFromReceipt(receipt, { address: account });
      out.txStatus = txStatusName((await g.getTransaction(txId, relayer.address)).status);
      if (out.txStatus === 'FAILED') {
        const [r] = parseEventLogs({ abi: resultAbi, logs: receipt.logs.filter((l) => same(l.address, account)) });
        out.error = r ? decodeInner(r.args.result) : 'unknown';
      }
      return out;
    }));
  }

  async function intent(body) {
    if (!o.db) throw fail(404, 'intent endpoint disabled');
    if (!isAddr(body.account) || typeof body.meta !== 'object' || !body.meta || typeof body.signature !== 'string') throw fail(400, 'body must be { account, meta, signature }');
    const account = getAddress(body.account); // one spelling per account: the outbox runs one lane per account string
    let meta;
    try { meta = parseMeta(body.meta); } catch (e) { throw fail(400, e.message); }
    await authorizeAccount(account);
    let v;
    try { v = await verifySignedSwap(pub, { gate, account, meta, signature: body.signature }); } catch (e) { throw fail(403, e.message); }
    const agent = await pub.readContract({ address: account, abi: abiOf(account), functionName: 'hasRole', args: [AGENT_ROLE, v.signer], account: relayer.address }).catch(() => false);
    if (!agent) throw fail(403, 'signer does not hold AGENT on the account');
    const m = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [BigInt(v.swap.mandateId)] });
    const { row, fresh } = enqueue(o.db, { ...v.swap, account }, policyOf(m), { ...meta, signature: body.signature });
    return (lock = lock.catch(() => {}).then(async () => { // one drain at a time: one broadcaster, relayer nonce + budget accounting
      if (killed()) throw fail(503, 'killed');
      if (gasUsed >= gasBudget) throw fail(503, 'gas budget spent');
      const r = await drain(o.db, { relayer, sign: () => { throw new Error('external intents arrive signed'); }, gasBudget: gasBudget - gasUsed, killed });
      gasUsed += r.gasUsed;
      const done = r.rows.find((x) => x.id === row.id);
      return { status: done.status, duplicate: !fresh, hash: done.tx_hash, outcome: done.payload.outcome ?? null };
    }));
  }

  async function play(body) {
    if (!o.play) throw fail(404, 'playground disabled');
    if (!PLAY_ACTIONS.includes(body.action)) throw fail(400, `action must be one of ${PLAY_ACTIONS.join(', ')}`);
    const now = Date.now();
    playHits = playHits.filter((t) => now - t < 60_000);
    if (playHits.length >= playPerMinute) throw fail(429, `the playground took ${playHits.length} trades in the last minute, try again shortly`);
    if (playQueue >= 3) throw fail(429, 'the playground agent is busy, try again in a few seconds');
    playHits.push(now);
    playQueue++;
    return (lock = lock.catch(() => {}).then(async () => { // built inside the lock: fresh state, one trade per block (COOLDOWN is an agent fault)
      if (killed()) throw fail(503, 'killed');
      if (playGas >= playBudget) throw fail(503, 'the playground gas budget is spent');
      const b = await buildPlay(pub, o.play.cfg, body.action);
      if (b.refused) return { action: body.action, refused: b.refused, before: b.seat };
      const { row } = enqueue(playDb, b.intent, b.policy);
      const r = await drain(playDb, { relayer, sign: o.play.sign, gasBudget: playBudget - playGas, killed });
      playGas += r.gasUsed;
      const done = r.rows.find((x) => x.id === row.id);
      return { action: body.action, status: done.status, hash: done.tx_hash, outcome: done.payload.outcome ?? null, before: b.seat, after: seatView(await readState(pub, o.play.cfg)) };
    }).finally(() => { playQueue--; }));
  }

  return createServer(async (req, res) => {
    const origin = req.headers.origin;
    const cors = origin && origins.includes(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type' } : {};
    try {
      if (origin && !cors['access-control-allow-origin']) throw fail(403, 'origin not allowed');
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      const path = new URL(req.url, 'http://x').pathname;
      if (req.method === 'GET' && path === '/v1/health') return reply(res, 200, { ok: true, relayer: relayer.address, chainId: o.chainId, killed: killed() }, cors);
      if (req.method !== 'POST' || !['/v1/meta', '/v1/intent', '/v1/play'].includes(path)) throw fail(404, 'not found');
      if (killed()) throw fail(503, 'killed');
      const now = Date.now(), ip = req.socket.remoteAddress, recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
      hits.set(ip, [...recent, now]);
      if (recent.length >= rateLimit) throw fail(429, 'rate limit');
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw fail(400, 'JSON only');
      let raw = '', size = 0;
      for await (const chunk of req) { size += chunk.length; if (size <= MAX_BODY) raw += chunk; } // oversize: keep draining (no buffering), answer 413
      if (size > MAX_BODY) throw fail(413, 'body too large');
      let body;
      try { body = JSON.parse(raw); } catch { throw fail(400, 'invalid JSON'); }
      reply(res, 200, await (path === '/v1/intent' ? intent(body) : path === '/v1/play' ? play(body) : meta(body)), cors);
    } catch (e) {
      // an RPC error carries its own .status and the RPC URL (which may hold a key): never pass those through
      const msg = String(e.message).replace(/https?:\/\/[^ )]+/g, '<url>');
      if (!e.ours) console.error('relayer error:', msg);
      reply(res, e.ours ? e.status : 500, e.ours ? { error: msg, ...e.extra } : { error: 'internal error' }, cors);
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { readFileSync } = await import('node:fs');
  const env = process.env;
  const dep = JSON.parse(readFileSync(new URL('../deployments/sepolia.json', import.meta.url), 'utf8'));
  const relayer = clients(env.SEPOLIA_RPC_URL, env.RELAYER_PK);
  const chainId = await relayer.publicClient.getChainId();
  const { mkdirSync } = await import('node:fs');
  const dbPath = env.RELAYER_OUTBOX_DB ?? new URL('../runs/relayer-outbox.sqlite', import.meta.url).pathname;
  mkdirSync(new URL('.', pathToFileURL(dbPath)), { recursive: true });
  const play = playConfig(dep, env.SEPOLIA_RPC_URL, env.PLAYGROUND_PK); // the public playground agent, once scripts/playground.js ran
  if (play) Object.assign(play, { gasBudget: env.PLAYGROUND_GAS_BUDGET ? BigInt(env.PLAYGROUND_GAS_BUDGET) : undefined, perMinute: Number(env.PLAYGROUND_RATE) || 6 });
  const server = createRelayerServer({
    relayer, chainId, db: openOutbox(dbPath), gate: dep.core.deploy.gate, codeHash: keccak256(await relayer.publicClient.getCode({ address: dep.core.admin.address })),
    accounts: [dep.core.admin.address, dep.spike.account.address, dep.core.slicerAccount.address, dep.core.llmAccount.address],
    origins: (env.WEB_ORIGIN ?? 'http://localhost:5173').split(',').map((s) => s.trim()),
    killed: () => Boolean(env.RELAYER_KILL && existsSync(env.RELAYER_KILL)),
    gasBudget: env.RELAYER_GAS_BUDGET ? BigInt(env.RELAYER_GAS_BUDGET) : undefined, rateLimit: Number(env.RELAYER_RATE ?? 10), play,
  });
  const host = env.RELAYER_HOST ?? '127.0.0.1'; // 0.0.0.0 only when hosted (App Service), behind WEB_ORIGIN, the rate limit and the gas budget
  server.listen(Number(env.RELAYER_PORT ?? env.PORT ?? 8787), host, () => console.log(`relayer ${relayer.address} chain ${chainId} on ${host}:${server.address().port}${play ? `, playground ${play.cfg.account}` : ''}`));
}
