// Public playground: each button is one real gate.swap by the agent whose key the relayer holds (relayer/playground.js).
import { readState } from '../../agent/market.js';
import { seatView } from '../../agent/precheck.js';
import { RELAYER_URL } from './bx.js';
import { $, el, txLink } from './ui.js';

const usd = (v) => `${(Number(v) / 1e6).toFixed(2)} tUSD`;
const REASON = ['', 'OVER_WINDOW', 'POOL_NOT_ALLOWED', 'DEADLINE', 'COOLDOWN', 'SUSPENDED', 'SPOT_DEVIATES', 'IMPACT_EXCEEDED', 'MIN_OUT'];
const FAULT = ['', 'agent fault', 'market fault'];

export function startPlayground(pub, cfg) {
  if (!cfg.play) { $('play').hidden = true; return; }
  const c = { gate: cfg.gate, hook: cfg.hook, stateView: cfg.stateView, mandateId: BigInt(cfg.play.mandateId), account: cfg.play.account,
    poolId: cfg.poolId, tUSD: cfg.tokens.tUSD, tWETH: cfg.tokens.tWETH };
  const show = (v) => $('pseat').replaceChildren(el('div', 'seat', `Window ${usd(v.W)} · used this epoch ${usd(v.used)} · strikes ${v.strikes} of ${v.strikesMax}`
    + ` (${v.strikesMax} suspends) · fills ${v.fills} · agent faults ${v.agentFaults} · market faults ${v.marketFaults}${v.suspended ? ' · SUSPENDED' : ''}`));
  const buttons = [...document.querySelectorAll('#play [data-a]')];
  for (const b of buttons) b.addEventListener('click', async () => {
    buttons.forEach((x) => { x.disabled = true; });
    const row = el('div', 'act pending');
    row.append(el('strong', '', b.textContent), ' … sending a real Sepolia transaction (about 15 s)');
    $('plog').prepend(row);
    try {
      const r = await fetch(`${RELAYER_URL}/v1/play`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: b.dataset.a }) });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
      const o = body.outcome ?? {};
      row.className = `act ${body.refused ? 'pending' : o.event ? 'ok' : 'fail'}`;
      row.replaceChildren(el('strong', '', b.textContent), ' ');
      if (body.refused) row.append(`not sent: ${body.refused}`);
      else {
        row.append(o.event === 'Filled' ? 'Filled' : o.event ? `Refused ${REASON[o.reason]} (${FAULT[o.fault]})` : `failed: ${o.error}`,
          ` · window ${usd(body.before.W)} → ${usd(body.after.W)} · strikes ${body.after.strikes} · `, txLink(body.hash));
        show(body.after);
      }
    } catch (e) {
      row.className = 'act fail';
      row.replaceChildren(el('strong', '', b.textContent), ` failed: ${e.message}`);
    } finally { buttons.forEach((x) => { x.disabled = false; }); }
  });
  readState(pub, c).then((s) => show(seatView(s))).catch((e) => { $('pseat').textContent = `could not read the seat: ${e.shortMessage ?? e.message}`; });
}
