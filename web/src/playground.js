// Landing page demo: the public playground (relayer/playground.js holds this agent's key on purpose; real agents sign their own).
// The trade trace shows only what happened: stop 1 on click, stop 2 while the relayer works, stops 3-6 from the mined transaction's outcome.
import { parseEventLogs } from 'viem';
import { readState } from '../../agent/market.js';
import { seatView } from '../../agent/precheck.js';
import { RELAYER_URL } from './bx.js';
import { REASONS, abi, eventsSince } from './history.js';
import { EXPLORER, el } from './ui.js';
import { REASON_WORDS, mountWindowChart, phaseOf, toSteps, usd } from './wchart.js';

const $ = (id) => document.getElementById(id);
const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms) => new Promise((r) => setTimeout(r, reduce() ? 0 : ms));
const PRE_SWAP = new Set(['OVER_WINDOW', 'POOL_NOT_ALLOWED', 'DEADLINE', 'COOLDOWN', 'SUSPENDED']); // the gate refuses these before the pool is touched
const HOOK = new Set(['SPOT_DEVIATES', 'IMPACT_EXCEEDED']); // refused by the hook inside the swap
const STOPS = ['Sent', 'Relayed', 'Mined', 'Hook checked', 'Gate decided', 'Window updated'];
const NAMES = { clean: 'Clean trade', oversized: 'Oversized trade', slipped: 'Slipped trade' };

/** A number that eases from its old value to the new one (it shows a real change); instant with reduced motion. */
function tweenText(node, to, fmt) {
  const from = Number(node.dataset.v ?? to);
  node.dataset.v = to;
  if (reduce() || from === to) { node.textContent = fmt(to); return; }
  const t0 = performance.now();
  const f = (t) => { const p = Math.min(1, (t - t0) / 600); node.textContent = fmt(from + (to - from) * (1 - (1 - p) ** 3)); if (p < 1) requestAnimationFrame(f); };
  requestAnimationFrame(f);
}

export function startPlayground(pub, cfg) {
  if (!cfg.play) { $('play').hidden = true; return; }
  const c = { gate: cfg.gate, hook: cfg.hook, stateView: cfg.stateView, mandateId: BigInt(cfg.play.mandateId), account: cfg.play.account, poolId: cfg.poolId, tUSD: cfg.tokens.tUSD, tWETH: cfg.tokens.tWETH };
  const acct = cfg.play.account.toLowerCase();
  let floor = 0, mini, epochEnd = 0, rolled = false, busy = false;

  // ---- seat gauges
  function showSeat(v) {
    const W = Number(v.W), used = Number(v.used), strikes = Number(v.strikes), max = Number(v.strikesMax);
    tweenText($('gW'), W / 1e6, (x) => x.toFixed(2));
    $('pW').textContent = usd(W);
    [...$('gS').children].forEach((p, i) => p.classList.toggle('on', i < strikes));
    $('gSt').textContent = `${strikes} of ${max}`;
    $('gU').style.width = `${W ? Math.min(100, (used / W) * 100) : 0}%`;
    $('gUt').textContent = `${usd(used)} of ${usd(W)} tUSD this epoch`;
    epochEnd = Date.now() + (Number(v.epochEndsAt) - Number(v.now)) * 1000; rolled = false;
  }
  const readSeat = () => readState(pub, c).then((s) => { floor ||= Number(s.mandate.floor); showSeat(seatView(s)); });
  setInterval(() => {
    if (!epochEnd) return;
    const left = Math.max(0, Math.ceil((epochEnd - Date.now()) / 1000));
    $('gE').textContent = left;
    if (!left && !rolled && !busy) { rolled = true; setTimeout(() => readSeat().catch(() => {}), 2500); } // strikes and usage reset with the epoch
  }, 1000);

  // ---- history (the plate chart)
  const loadHistory = async (animate) => {
    const evs = (await eventsSince(pub, cfg, [cfg.play.mandateId], cfg.play.block)).filter((e) => e.acct === acct);
    const all = toSteps(evs, floor);
    const recent = all.steps.slice(-14), cut = all.steps.length - recent.length;
    mini.update({ start: cut ? all.steps[cut - 1].W : all.start, startS: cut ? all.steps[cut - 1].S : all.startS, steps: recent }, { animate });
  };
    mini = mountWindowChart($('pchart'), { size: 'standard', name: 'Playground agent, last 14 trades', table: true, uid: 'p', reveal: false, tcp: true });
  const seat = readSeat().catch((e) => { $('result').textContent = `Couldn't reach Sepolia: ${e.shortMessage ?? e.message}`; });
  loadHistory(false).then(() => seat).then(() => { if (floor) mini.setFloor(floor); })
    .catch((e) => { $('pchart').append(el('p', 'empty', `Couldn't load the history: ${e.shortMessage ?? e.message}`)); });

  // ---- the trace
  const rail = $('rail'), stops = STOPS.map((name) => {
    const s = el('div', 'stop'); s.setAttribute('role', 'listitem');
    s.append(el('span', 'dot'), el('b', '', name), el('span', 'det', ''));
    rail.append(s); return s;
  });
  const set = (i, cls, det) => { stops[i].className = `stop ${cls}`; const d = stops[i].querySelector('.det'); typeof det === 'string' ? (d.textContent = det) : d.replaceChildren(det ?? ''); };
  const move = (i) => { rail.classList.add('live'); $('railToken').style.left = `calc(${((i + 0.5) / 6) * 100}%)`; $('railFill').style.width = `${(i / 6) * 100}%`; };
  const result = (text, cls = '', note = '') => { const r = $('result'); r.className = `result ${cls}`; r.replaceChildren(text); if (note) r.append(el('small', '', note)); };
  const link = (hash) => Object.assign(el('a', 'tx', `${hash.slice(0, 8)}…${hash.slice(-4)}`), { href: EXPLORER + hash, target: '_blank', rel: 'noopener' });

  const buttons = [...document.querySelectorAll('#play [data-a]')];
  for (const b of buttons) b.addEventListener('click', () => press(b));

  async function press(b) {
    if (busy) return;
    busy = true; buttons.forEach((x) => { x.disabled = true; }); b.disabled = false; b.classList.add('busy'); b.setAttribute('aria-disabled', 'true');
    const action = b.dataset.a;
    stops.forEach((_, i) => set(i, '', '')); rail.classList.remove('live');
    set(0, 'on', NAMES[action]); move(0);
    set(1, 'wait', 'Waiting for Sepolia…');
    result('Sending a real Sepolia transaction (about 15 s)…');
    const cold = setTimeout(() => result('Waking the relayer. The first trade after a quiet spell can take up to 30 seconds.'), 20000);
    try {
      const r = await fetch(`${RELAYER_URL}/v1/play`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
      const body = await r.json().catch(() => ({}));
      clearTimeout(cold);
      if (!r.ok) {
        set(1, '', ''); set(0, '', 'not sent');
        return r.status === 429 || r.status === 503 ? result(`Not sent: ${body.error ?? `HTTP ${r.status}`}.`) : result(`Couldn't reach Sepolia: ${body.error ?? `HTTP ${r.status}`}. Press the button again.`, 'af');
      }
      if (body.refused) { set(1, '', ''); set(0, '', 'not sent'); result(`Not sent: ${body.refused}.`); if (body.before) showSeat(body.before); return; }
      await walk(body, action);
    } catch (e) {
      clearTimeout(cold);
      set(1, '', '');
      result(`Couldn't reach Sepolia: ${e.message}. Press the button again.`, 'af');
    } finally {
      busy = false; b.classList.remove('busy'); b.removeAttribute('aria-disabled'); buttons.forEach((x) => { x.disabled = false; });
    }
  }

  async function walk(body, action) {
    const o = body.outcome ?? {}, before = Number(body.before.W), after = Number(body.after.W), strikes = Number(body.after.strikes);
    const code = o.reason != null ? REASONS[Number(o.reason)] : null, fault = Number(o.fault ?? 0);
    const rc = await pub.getTransactionReceipt({ hash: body.hash }).catch(() => null), block = rc ? `block ${rc.blockNumber.toLocaleString()}` : 'mined';
    // the TCP phase, from the gate's own WindowChanged events in this receipt
    const phase = rc ? phaseOf(parseEventLogs({ abi, logs: rc.logs, eventName: 'WindowChanged' }).filter((l) => l.address.toLowerCase() === cfg.gate.toLowerCase())
      .map((l) => ({ why: l.args.why, oldW: Number(l.args.oldW), S: Number(l.args.S) }))) : null;
    set(1, 'on', link(body.hash)); move(1);
    await wait(250); set(2, 'on', block); move(2);
    if (o.error || !o.event) {
      result(`Couldn't reach Sepolia: ${o.error ?? 'no gate event in the receipt'}. Press the button again.`, 'af', 'From the mined receipt.');
      return;
    }
    await wait(250);
    if (o.event === 'Filled') set(3, 'on', 'passed');
    else if (PRE_SWAP.has(code)) set(3, 'skipped', 'not reached');
    else if (HOOK.has(code)) set(3, 'mf', 'refused');
    else set(3, 'on', 'passed');
    move(3);
    await wait(250);
    if (o.event === 'Filled') set(4, 'on', 'filled');
    else set(4, fault === 1 ? 'af' : HOOK.has(code) ? 'on' : 'mf', `${fault === 1 ? '▼ agent' : '◯ market'}: ${code}`);
    move(4);
    await wait(250);
    const sign = { ss: '×2 ', ai: '+ ', md: '×½ ', decay: '' }[phase] ?? '';
    if (after !== before) { set(5, 'on', `${sign}${usd(before)} → ${usd(after)}`); move(5); } else set(5, 'skipped', 'unchanged');
    showSeat(body.after);
    setTimeout(() => rail.classList.remove('live'), 600); // the token leaves so the decisive stop's colour shows
    const words = REASON_WORDS[code] ?? code;
    const grew = phase === 'ss' ? 'Slow start: below the threshold S, the window doubled' : phase === 'ai' ? 'Additive increase: the window grew by up to one step, scaled by trade quality,' : 'The window went';
    if (o.event === 'Filled') result(after > before ? `Filled. ${grew} from ${usd(before)} to ${usd(after)} tUSD.` : `Filled. The window stays at ${usd(after)} tUSD until its credit reaches the window.`, '', 'From the mined receipt.');
    else if (fault === 1 && body.after.suspended) result('Suspended after 3 agent faults this epoch. Only the mandate\'s owner can reinstate it.', 'af', 'From the mined receipt.');
    else if (fault === 1) result(after < before ? `Refused: ${words}. That's the agent's fault: multiplicative decrease halved the window from ${usd(before)} to ${usd(after)} tUSD, and a strike was added (${strikes} of 3).`
      : `Refused: ${words}. That's the agent's fault, so a strike was added (${strikes} of 3); the window is already at its floor of ${usd(after)} tUSD.`, 'af', 'From the mined receipt.');
    else result(`Refused: ${words}. That's the market's fault, so the input was refunded and the window stays at ${usd(after)} tUSD.`, 'mf', 'From the mined receipt.');
    const tr = el('tr');
    tr.append(el('td', '', NAMES[action]), el('td', '', o.event === 'Filled' ? 'Filled' : `${fault === 1 ? "Agent's" : "Market's"} fault`), el('td', 'n', `${usd(before)} → ${usd(after)}`));
    const td = el('td'); td.append(link(body.hash)); tr.append(td);
    $('pressRows').prepend(tr); $('presses').hidden = false;
    loadHistory(true).catch(() => {});
  }
}
