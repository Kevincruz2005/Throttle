// Mandate launcher: the same sequence as scripts/setup-mandate.js + scripts/enroll-fleet.js, one wallet signature per step, resumable.
// Wallet txs: account mints, test-token funding, ENS. Owner-signed meta-txs (relayer broadcasts): config batches, createMandate, approvals, consent, enroll.
import { maxUint256, parseAbi, parseEventLogs } from 'viem';
import { DEFAULTS, parseInputs } from './lib.js';
import { accountAbi, erc20Abi, gateAbi } from './chain.js';
import { mintAccount, ownerCall, registerFunctions, grantRoles, relay, relayerHealth, RELAYER_URL } from './bx.js';
import { canHire, ensGetText, POLICY_KEYS } from '../../agent/steward.js';
import { adminWiring, agentWiring } from '../../relayer/wiring.js';
import { AGENT_ROLE, GCS, TxAction } from '../../relayer/bloxchain.js';
import { $, el, errText, resultLine, same } from './ui.js';

const regAbi = parseAbi(['function findOwner(string) view returns (address)', 'function findTokenId(string) view returns (uint256)', 'function getState(uint256) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource))']);
const userRegAbi = parseAbi(['function register(string label, address owner, address registry, address resolver, uint256 roles, uint64 expiry) returns (uint256)']);
const bindAbi = parseAbi(['function setBinding(string label, uint256 mandateId, address account, address agentWallet)']);
const ROLE_SET_RESOLVER = 1n << 24n, ZERO = '0x0000000000000000000000000000000000000000';
const FUND = [['tUSD', 600_000_000n], ['tWETH', 133_333_333_333_333_333n]]; // as scripts/enroll-fleet.js

export function startLauncher(pub, cfg, wallet) {
  const gate = cfg.gate, store = () => `throttle.launcher.${wallet.address?.toLowerCase()}`;
  let state = { inputs: { ...DEFAULTS }, done: {} }, running = false, failed = {};

  // each step: [id, label, run(c) -> result saved as JSON]; c = { signer, p (parsed inputs), done, relayer }
  const need = (r) => { // relayed result must have executed; keep the hash on the error
    if (r.receiptStatus !== 'success' || r.txStatus !== 'COMPLETED') throw Object.assign(new Error(`${r.txStatus}${r.error ? `: ${r.error}` : ''}`), { hash: r.hash });
    return { hash: r.hash, gasUsed: String(r.gasUsed), txStatus: r.txStatus };
  };
  const mint = async (c) => {
    const recovery = await pub.readContract({ address: cfg.admin, abi: accountAbi, functionName: 'getRecovery' });
    const m = await mintAccount(c.signer, cfg, { broadcaster: c.relayer, recovery });
    return { account: m.account, hash: m.hash, gasUsed: String(m.gasUsed) };
  };
  const adminW = adminWiring(gate), agentW = agentWiring(gate, cfg.tokens.tUSD, cfg.tokens.tWETH);
  const mandateId = (c) => BigInt(c.done.mandate.mandateId);
  const ownerOnAgent = (c, target, abi, name, args) => ownerCall(c.signer, c.done.agent.account, { target, abi, name, args });
  const approve = (token) => async (c) => need(await ownerOnAgent(c, token, erc20Abi, 'approve', [gate, maxUint256]));
  const STEPS = [
    ['admin', 'Mint the admin account (wallet tx; relayer becomes its broadcaster)', mint],
    ['adminRegister', 'Admin: register gate functions + allowlist (owner-signed, relayed)', async (c) => need(await relay(c.done.admin.account, await registerFunctions(c.signer, c.done.admin.account, adminW.fns, adminW.allow)))],
    ['adminGrant', 'Admin: role grants (owner-signed, relayed)', async (c) => need(await relay(c.done.admin.account, await grantRoles(c.signer, c.done.admin.account, { grants: adminW.grants })))],
    ['mandate', 'Create the mandate via the admin account (owner-signed, relayed)', async (c) => {
      const admin = c.done.admin.account, { p } = c;
      const m = { admin, pool: cfg.pool, targetBps0: p.targetBps0, budget: p.budget, maxImpactBps: 50, devBps: 100, floor: p.floor, ceiling: p.ceiling, step: p.step, epoch: 600, decayBps: 500, strikesMax: 3, capacityUsed: 0n };
      const out = need(await ownerCall(c.signer, admin, { target: gate, abi: gateAbi, name: 'createMandate', args: [m] }));
      const rc = await pub.getTransactionReceipt({ hash: out.hash });
      const [ev] = parseEventLogs({ abi: gateAbi, eventName: 'MandateCreated', logs: rc.logs.filter((l) => same(l.address, gate)) });
      if (!ev) throw new Error('no MandateCreated event');
      if (!same((await pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [ev.args.mandateId] })).admin, admin)) throw new Error('mandate admin is not the new admin account');
      return { ...out, mandateId: String(ev.args.mandateId) };
    }],
    ['agent', 'Mint the agent account (wallet tx)', mint],
    ['agentRegister', 'Agent account: register swap / escalation / approve / consent (owner-signed, relayed)', async (c) => need(await relay(c.done.agent.account, await registerFunctions(c.signer, c.done.agent.account, agentW.fns, agentW.allow)))],
    ['agentGrant', 'Agent account: AGENT role for your agent wallet + grants (owner-signed, relayed)', async (c) => need(await relay(c.done.agent.account, await grantRoles(c.signer, c.done.agent.account, { createRole: { name: 'AGENT', wallet: c.p.agent },
      grants: [...agentW.grants, { role: AGENT_ROLE, selector: GCS.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE] }] })))],
    ['fund', 'Fund the agent account with test tokens (2 wallet txs; needs the token owner)', async (c) => {
      const hashes = [];
      for (const [sym, amount] of FUND) {
        const token = cfg.tokens[sym];
        if (!same(await pub.readContract({ address: token, abi: erc20Abi, functionName: 'owner' }), c.signer.address)) return { skipped: `wallet is not the ${sym} owner: send test tokens to ${c.done.agent.account} yourself` };
        const hash = await c.signer.walletClient.writeContract({ address: token, abi: erc20Abi, functionName: 'mint', args: [c.done.agent.account, amount] });
        if ((await pub.waitForTransactionReceipt({ hash })).status !== 'success') throw Object.assign(new Error(`mint ${sym} reverted`), { hash });
        hashes.push(hash);
      }
      return { hash: hashes[0], hashes };
    }],
    ['approveTUSD', 'Agent account: approve tUSD to the gate (owner-signed, relayed)', approve(cfg.tokens.tUSD)],
    ['approveTWETH', 'Agent account: approve tWETH to the gate (owner-signed, relayed)', approve(cfg.tokens.tWETH)],
    ['consent', 'Consent: agent account accepts the mandate (owner-signed, relayed)', async (c) => need(await ownerOnAgent(c, gate, gateAbi, 'setConsent', [mandateId(c), true]))],
    ['enroll', 'Enroll the agent account via the admin account (owner-signed, relayed)', async (c) => {
      const out = need(await ownerCall(c.signer, c.done.admin.account, { target: gate, abi: gateAbi, name: 'enroll', args: [mandateId(c), c.done.agent.account] }));
      const s = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [mandateId(c), c.done.agent.account] });
      if (!s.active || s.W !== c.p.floor) throw new Error(`unexpected seat W=${s.W}`);
      return { ...out, W: String(s.W) };
    }],
    ['ens', 'ENS name for the agent (optional; needs the parent name owner)', async (c) => {
      if (!c.p.ens) return { skipped: 'no label given' };
      const parent = cfg.parent.replace(/\.eth$/, ''), { registry, subregistry } = cfg.ens;
      if (!same(await pub.readContract({ address: registry, abi: regAbi, functionName: 'findOwner', args: [parent] }), c.signer.address)) return { skipped: `wallet does not own ${cfg.parent}: ask its owner to register ${c.p.ens}.${cfg.parent}` };
      const tokenId = await pub.readContract({ address: registry, abi: regAbi, functionName: 'findTokenId', args: [parent] });
      const { expiry } = await pub.readContract({ address: registry, abi: regAbi, functionName: 'getState', args: [tokenId] });
      const w = c.signer.walletClient, send = async (req) => {
        const hash = await w.writeContract(req);
        if ((await pub.waitForTransactionReceipt({ hash })).status !== 'success') throw Object.assign(new Error(`${req.functionName} reverted`), { hash });
        return hash;
      };
      await send({ address: subregistry, abi: userRegAbi, functionName: 'register', args: [c.p.ens, c.signer.address, ZERO, cfg.resolver, ROLE_SET_RESOLVER | (ROLE_SET_RESOLVER << 128n), expiry] });
      return { hash: await send({ address: cfg.resolver, abi: bindAbi, functionName: 'setBinding', args: [c.p.ens, mandateId(c), c.done.agent.account, c.p.agent] }) };
    }],
  ];

  // --- persistence + rendering ---------------------------------------------------------------------------------------
  const save = () => localStorage.setItem(store(), JSON.stringify(state));
  const started = () => Object.keys(state.done).length > 0;
  const readForm = () => Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, $(`l-${k}`).value]));
  function render() {
    for (const k of Object.keys(DEFAULTS)) { const f = $(`l-${k}`); f.value = state.inputs[k]; f.disabled = started() || running; }
    $('lsteps').replaceChildren(...STEPS.map(([id, label]) => {
      const r = state.done[id], bad = failed[id], li = el('li', r ? 'done' : bad ? 'bad' : '');
      li.append(el('span', 'm', r ? (r.skipped ? '–' : '✓') : bad ? '✗' : '○'), el('span', '', label));
      const more = el('small'); if (r?.skipped) more.textContent = `skipped: ${r.skipped}`; else if (r) more.append(r.account ? `${r.account} ` : '', r.mandateId ? `mandate ${r.mandateId} ` : '', resultLine(r)); else if (bad) more.textContent = bad;
      li.append(more); return li;
    }));
    const ready = wallet.signer && !running;
    $('lrun').disabled = !ready; $('lrun').textContent = started() ? 'Resume' : 'Start';
    $('lreset').disabled = running || !started();
    $('lnote').textContent = wallet.signer ? '' : 'Connect a wallet on Sepolia in the Owner console above (any wallet can launch its own mandate).';
  }
  function loadState() {
    try { state = { inputs: { ...DEFAULTS }, done: {}, ...JSON.parse(localStorage.getItem(store()) ?? '{}') }; } catch { state = { inputs: { ...DEFAULTS }, done: {} }; }
    failed = {}; render();
  }
  async function go() {
    running = true; failed = {}; $('lerr').textContent = '';
    try {
      if (!started()) { state.inputs = readForm(); }
      const p = parseInputs(state.inputs), h = await relayerHealth();
      if (!h) throw new Error(`relayer is offline at ${RELAYER_URL}: the launcher needs it to broadcast the owner-signed steps; run node --env-file=.env relayer/server.js on your machine`);
      save();
      const c = { signer: wallet.signer, p, relayer: h.relayer, done: state.done };
      for (const [id, , runStep] of STEPS) {
        if (state.done[id]) continue;
        render();
        try { state.done[id] = await runStep(c); save(); }
        catch (e) { failed[id] = errText(e); if (e.hash) failed[id] += ` (tx ${e.hash})`; throw e; }
      }
    } catch (e) { $('lerr').textContent = errText(e); }
    running = false; render();
  }
  $('hcheck').onclick = async () => { // hire-by-ENS: the verdict comes from ENS records only
    const out = $('hout'), name = $('hname').value.trim(), get = ensGetText(pub), mandate = `mandate-1.${cfg.parent}`;
    out.textContent = 'reading ENS …';
    try {
      const policy = {}, records = {};
      await Promise.all([...POLICY_KEYS.map(async (k) => { policy[k] = await get(mandate, `throttle.policy.${k}`); }),
        ...['window', 'status', 'agentFaults'].map(async (k) => { records[k] = await get(name, `throttle.${k}`); })]);
      const v = canHire(policy, records);
      out.textContent = `${v.ok ? 'OK to hire' : 'REFUSED'}: ${v.reason}${v.key ? ` (${v.key})` : ''} · status ${records.status ?? '-'}, window ${records.window ?? '-'}, agentFaults ${records.agentFaults ?? '-'}${POLICY_KEYS.some((k) => policy[k] == null) ? ' · some policy records are unset' : ''}`;
    } catch (e) { out.textContent = errText(e); }
  };
  $('lrun').onclick = go;
  $('lreset').onclick = () => { if (confirm('Forget the saved progress? Accounts already minted stay on chain.')) { localStorage.removeItem(store()); loadState(); } };
  wallet.on(loadState);
}
