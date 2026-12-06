// Owner console: seat controls, escalation approvals and the ceiling time lock. Reads are public; every write needs the Owner's wallet.
import { decodeAbiParameters, formatUnits, getAbiItem, parseUnits } from 'viem';
import { GuardController, txStatusName } from '@bloxchain/sdk';
import { approveTimeLock, requestTimeLock, signMetaApprove, signMetaCancel } from '../../relayer/bloxchain.js';
import { accountAbi, gateAbi } from './chain.js';
import { ownerCall, relay, relayerHealth, RELAYER_URL } from './bx.js';
import { encodeParams, fn, opType } from '../../relayer/wiring.js';
import { $, activityLog, el, errText, same, shortAddr } from './ui.js';

const fmt = (v, dec) => formatUnits(v, dec);

export function startOwner(pub, cfg, wallet) {
  const mid = BigInt(cfg.mandateId), escSel = fn(gateAbi, 'swapEscalated').selector, ceilSel = fn(gateAbi, 'setCeiling').selector;
  const escInputs = getAbiItem({ abi: gateAbi, name: 'swapEscalated' }).inputs;
  const run = activityLog($('olog'));
  const acctOf = Object.fromEntries(cfg.labels.map((l) => [l, cfg.accounts[l]]));
  let clock = { ts: 0, at: 0 }, pendingCeil = [], busy = false, seats = {}, escs = [];
  const chainNow = () => clock.ts + (Date.now() - clock.at) / 1000;
  const guard = (account) => new GuardController(pub, null, account);
  const canWrite = () => wallet.isOwner && wallet.signer;

  // --- connection banner -------------------------------------------------------------------------------------------
  wallet.on(() => {
    const box = $('oconn'), nav = document.querySelector('.navright');
    let btn = $('navWallet'); // the connect button sits at the top right of the nav, on this page only
    if (!btn) { btn = el('button', 'navwallet', ''); btn.id = 'navWallet'; btn.type = 'button'; nav.prepend(btn); btn.onclick = () => wallet.connect().catch((e) => { wallet.note = errText(e); wallet.listeners.forEach((f) => f(wallet)); }); }
    btn.textContent = wallet.address ? shortAddr(wallet.address) : 'Connect wallet';
    btn.title = wallet.address ? 'Connected. Click to reconnect.' : 'Connect a Sepolia wallet';
    box.replaceChildren(el('p', `wstate${wallet.isOwner && wallet.chainOk ? ' ok' : ''}`, wallet.note));
    if (wallet.address && !wallet.chainOk) { const s = el('button', '', 'Switch to Sepolia'); s.onclick = () => wallet.switchChain(); box.append(' ', s); }
    render();
  });
  relayerHealth().then((h) => $('orelayer').textContent = h ? `relayer ${shortAddr(h.relayer)} online${h.killed ? ' (KILLED)' : ''} at ${RELAYER_URL}` : `relayer offline at ${RELAYER_URL}: Pause, Reinstate, Approve and Cancel need it running on your machine (node --env-file=.env relayer/server.js)`);

  // --- actions -----------------------------------------------------------------------------------------------------
  async function act(label, work) {
    if (!canWrite()) return;
    busy = true; render();
    try { await run(label, work); } catch { /* shown in the log */ } finally { busy = false; await load(); }
  }
  const seatCall = (name, label, account) => act(`${name} ${label}`, () => ownerCall(wallet.signer, cfg.admin, { target: cfg.gate, abi: gateAbi, name, args: [mid, account] }));
  const approveEsc = (label, account, txId) => act(`Approve escalation #${txId} (${label})`, async () => {
    return relay(account, await signMetaApprove(wallet.signer, account, txId));
  });
  const cancelEsc = (label, account, txId) => act(`Cancel escalation #${txId} (${label})`, async () => {
    return relay(account, await signMetaCancel(wallet.signer, account, txId));
  });
  const direct = async (hash, account, txId, gasUsed) => ({ hash, gasUsed, txStatus: txStatusName((await guard(account).getTransaction(txId, wallet.owner)).status) });
  const approveCeil = (txId) => act(`Approve ceiling raise #${txId} (direct wallet tx)`, async () => {
    const r = await approveTimeLock(wallet.signer, cfg.admin, txId);
    return direct(r.hash, cfg.admin, txId, r.gasUsed);
  });
  const startCeil = (value) => act(`Request ceiling raise to ${value} tUSD (direct wallet tx)`, async () => {
    const r = await requestTimeLock(wallet.signer, cfg.admin, { target: cfg.gate, selector: ceilSel, params: encodeParams(gateAbi, 'setCeiling', [mid, parseUnits(value, 6)]), operationType: opType('SETCEILING') });
    return { ...(await direct(r.hash, cfg.admin, r.txId, r.gasUsed)), error: `txId ${r.txId}, releases at ${new Date(Number(r.releaseTime) * 1000).toLocaleString()}` };
  });

  // --- reads ---------------------------------------------------------------------------------------------------------
  async function load() {
    try {
      const block = await pub.getBlock(); clock = { ts: Number(block.timestamp), at: Date.now() };
      const owner = wallet.owner ?? await pub.readContract({ address: cfg.admin, abi: accountAbi, functionName: 'owner' });
      wallet.owner = owner;
      seats = Object.fromEntries(await Promise.all(cfg.labels.map(async (l) => [l, await pub.readContract({ address: cfg.gate, abi: gateAbi, functionName: 'seatOf', args: [mid, acctOf[l]] })])));
      const pending = async (account) => {
        const ids = await guard(account).getPendingTransactions(owner);
        return (await Promise.all(ids.map(async (id) => [id, await guard(account).getTransaction(id, owner)]))).filter(([, t]) => txStatusName(t.status) === 'PENDING');
      };
      escs = (await Promise.all(cfg.labels.map(async (l) => (await pending(acctOf[l])).filter(([, t]) => same(t.params.executionSelector, escSel) && same(t.params.target, cfg.gate)).map(([id, t]) => ({ label: l, account: acctOf[l], id, t }))))).flat();
      pendingCeil = (await pending(cfg.admin)).filter(([, t]) => same(t.params.executionSelector, ceilSel)).map(([id, t]) => ({ id, t }));
      $('oerr').textContent = '';
    } catch (e) { $('oerr').textContent = `read failed: ${errText(e)}`; }
    render();
  }

  // --- rendering -------------------------------------------------------------------------------------------------------
  const btn = (text, on, enabled) => Object.assign(el('button', '', text), { disabled: !enabled || busy, onclick: on });
  function render() {
    const w = canWrite();
    $('oseats').replaceChildren(...cfg.labels.filter((l) => seats[l]).map((l) => {
      const s = seats[l], d = el('div', `seat${s.suspended ? ' susp' : ''}`);
      d.append(el('strong', '', l), ` ${shortAddr(acctOf[l])} · ${!s.active ? 'not enrolled' : s.suspended ? 'SUSPENDED' : 'active'} · W ${fmt(s.W, 6)} · strikes ${s.strikes} `,
        btn('Pause', () => seatCall('pause', l, acctOf[l]), w && s.active && !s.suspended), ' ', btn('Reinstate', () => seatCall('reinstate', l, acctOf[l]), w && s.active && s.suspended));
      return d;
    }));
    $('oesc').replaceChildren(...(escs.length ? escs.map(({ label, account, id, t }) => {
      const [, zfo, amountIn, minOut, deadline] = decodeAbiParameters(escInputs, t.params.executionParams);
      const [inSym, inDec, outSym, outDec] = zfo ? ['tUSD', 6, 'tWETH', 18] : ['tWETH', 18, 'tUSD', 6];
      const d = el('div', 'seat');
      d.append(el('strong', '', `#${id} ${label}`), ` swapEscalated: sell ${fmt(amountIn, inDec)} ${inSym} for at least ${fmt(minOut, outDec)} ${outSym} (zeroForOne ${zfo}, amountIn ${amountIn}, minOut ${minOut}), deadline ${new Date(Number(deadline) * 1000).toLocaleString()} `,
        btn('Approve (signs and relays)', () => approveEsc(label, account, id), w), ' ', btn('Cancel (signs and relays)', () => cancelEsc(label, account, id), w));
      return d;
    }) : [el('p', 'muted', 'No pending escalations.')]));
    $('oceil').replaceChildren(...pendingCeil.map(({ id, t }) => {
      const [, newCeiling] = decodeAbiParameters(getAbiItem({ abi: gateAbi, name: 'setCeiling' }).inputs, t.params.executionParams);
      const left = Number(t.releaseTime) - chainNow(), d = el('div', 'seat');
      const cd = el('span', 'cd', left > 0 ? `releases in ${Math.floor(left / 3600)}h ${Math.floor(left % 3600 / 60)}m ${Math.floor(left % 60)}s` : 'released');
      cd.dataset.release = t.releaseTime;
      d.append(el('strong', '', `#${id}`), ` ceiling → ${fmt(newCeiling, 6)} tUSD · `, cd, ' ', btn('Approve (direct wallet tx)', () => approveCeil(id), w && left <= 0));
      return d;
    }), ...(pendingCeil.length ? [] : [el('p', 'muted', 'No pending ceiling raise.')]));
  }
  setInterval(() => document.querySelectorAll('.cd').forEach((cd) => { // live countdown; the button flips on the next poll
    const left = Number(cd.dataset.release) - chainNow();
    if (left > 0) cd.textContent = `releases in ${Math.floor(left / 3600)}h ${Math.floor(left % 3600 / 60)}m ${Math.floor(left % 60)}s`; else if (cd.textContent !== 'released') load();
  }), 1000);

  $('cform').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('cvalue').value.trim();
    if (!/^\d+(\.\d{1,6})?$/.test(v)) return run('Request ceiling raise', async () => { throw new Error('enter a tUSD amount'); }).catch(() => {});
    startCeil(v);
  });
  load(); setInterval(load, 20_000);
  return { load };
}
