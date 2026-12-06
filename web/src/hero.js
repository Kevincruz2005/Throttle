// Landing hero: steady, a fleet agent on mandate 1 that signs its own trades (how Throttle is used for real), read live from the gate.
import { readState } from '../../agent/market.js';
import { seatView } from '../../agent/precheck.js';
import { loadHistory } from './history.js';
import { mountFlow } from './tcpflow.js';
import { el } from './ui.js';
import { mountWindowChart, toSteps, usd } from './wchart.js';

export function startHero(pub, cfg) {
  const $ = (id) => document.getElementById(id);
  const account = cfg.accounts.steady, acct = account.toLowerCase(), m = String(cfg.mandateId);
  const c = { gate: cfg.gate, hook: cfg.hook, stateView: cfg.stateView, mandateId: BigInt(m), account, poolId: cfg.poolId, tUSD: cfg.tokens.tUSD, tWETH: cfg.tokens.tWETH };
  const hero = mountWindowChart($('horizon'), { size: 'hero', name: 'steady.throttle-kevin.eth', uid: 'h', tcp: true });
  // seat and history load in parallel (the public RPC is slow); the floor line appears once the mandate is read
  const seat = readState(pub, c).then((s) => {
    const v = seatView(s);
    $('hW').textContent = usd(v.W);
    $('hNote').textContent = v.suspended ? 'Suspended: only the mandate\'s owner can reinstate it.' : `What it may trade this epoch, read from Sepolia at ${new Date().toLocaleTimeString()}.`;
    return { floor: Number(s.mandate.floor), step: Number(s.mandate.step) };
  }).catch((e) => { $('hNote').textContent = `Couldn't reach Sepolia: ${e.shortMessage ?? e.message}`; return { floor: 0, step: 0 }; });
  loadHistory(pub, cfg)
    .then(async ({ events }) => {
      const data = toSteps(events.filter((e) => e.m === m && e.acct === acct)); hero.update(data, { animate: false });
      const { floor, step } = await seat; if (floor) hero.setFloor(floor);
      mountFlow($('gate'), data, step); // to go back to the one-gate animation: mountGate($('gate'), data) from ./gate.js
    })
    .catch((e) => { $('horizon').append(el('p', 'empty', `Couldn't load the history: ${e.shortMessage ?? e.message}`)); });
}
