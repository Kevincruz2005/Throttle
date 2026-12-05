// Public playground agent (scripts/playground.js). Its key is held by the hosted relayer on purpose, so anyone can make it
// trade from the site; the gate bounds what that costs. Each action is one real gate.swap:
//   clean      fills a trade toward the 60% tUSD target (the steady strategy): credit, and the window grows
//   oversized  asks for more than the window allows: OVER_WINDOW, an agent fault, the window halves and a strike is added
//   slipped    a 1 tUSD trade whose price limit (minOut) is 1% above the quote, as if the price moved before it landed:
//              MIN_OUT, a market fault, the input is refunded and the window is untouched
// The relayer never sends the agent fault that would suspend the seat (only the mandate admin could reinstate it);
// strikes reset when the epoch rolls, so the playground stays usable.
import { readState } from '../agent/market.js';
import { steady } from '../agent/strategies.js';
import { quote, minOutFrom } from '../agent/quote.js';
import { fromNumeraire, seatView, valuationSqrtP } from '../agent/precheck.js';

export { seatView };
import { policyOf, swapCall } from './outbox.js';
import { clients, signAgentCall } from './bloxchain.js';

export const PLAY_ACTIONS = ['clean', 'oversized', 'slipped'];
const STATE_VIEW = '0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c';

/** The server's `play` option from the deployments record and the agent key; undefined until scripts/playground.js finished. */
export function playConfig(dep, rpcUrl, pk) {
  const d = dep.core.deploy, account = dep.core.play_account?.address;
  if (!pk || !account || !dep.core.play_enroll) return undefined;
  const signer = clients(rpcUrl, pk);
  return {
    cfg: { gate: d.gate, hook: d.hook, stateView: STATE_VIEW, mandateId: BigInt(dep.core.play_mandate.id), account, poolId: d.poolId, poolKey: d.pool, tUSD: d.tUSD, tWETH: d.tWETH },
    sign: (i) => signAgentCall(signer, account, swapCall(d.gate, i)),
  };
}
const U = 10n ** 6n; // 1 tUSD

/** -> { intent, policy, seat } to enqueue, or { refused, seat } when the action would not show what it says. */
export async function buildPlay(pub, cfg, action, { read = readState, quoteFn = quote } = {}) {
  const s = await read(pub, cfg);
  const seat = seatView(s);
  const no = (refused) => ({ refused, seat });
  if (!s.seat.active) return no('the playground agent is not enrolled');
  if (seat.suspended) return no('the playground agent is suspended');
  const avail = seat.W > seat.used ? seat.W - seat.used : 0n;
  const resets = `its window resets in ${seat.epochEndsAt - seat.now}s, when the epoch ends`;
  const trade = (p, minOut) => ({
    seat, policy: policyOf(s.mandate),
    intent: { mandateId: String(cfg.mandateId), account: cfg.account, zeroForOne: p.zeroForOne, amountIn: String(p.amountIn), minOut: String(minOut), deadline: String(s.block.timestamp + 300n) },
  });

  if (action === 'clean') {
    if (avail < U) return no(`the window is used up for this epoch: ${resets}`);
    const p = steady(s, { minTradeUsd: U });
    if (!p) return no('the agent is already at its target mix');
    const minOut = minOutFrom(await quoteFn(pub, { poolKey: cfg.poolKey, ...p }), 50);
    return minOut === 0n ? no('the pool quotes 0 for this trade') : trade(p, minOut);
  }
  if (action === 'oversized') {
    if (seat.strikes + 1n >= seat.strikesMax) return no(`one more agent fault would suspend the agent, so the playground stops here: strikes reset in ${seat.epochEndsAt - seat.now}s`);
    // worth the free window plus a whole window, in tWETH: refused before any token moves, so the balance is irrelevant
    return trade({ zeroForOne: false, amountIn: fromNumeraire(avail + seat.W, valuationSqrtP(s)) + 1n }, 0n);
  }
  if (action === 'slipped') {
    if (avail < U) return no(`the window is used up for this epoch, and the gate checks the window first: ${resets}`);
    const p = s.balances.b1 > 0n ? { zeroForOne: false, amountIn: fromNumeraire(U, valuationSqrtP(s)) } : { zeroForOne: true, amountIn: U };
    const out = await quoteFn(pub, { poolKey: cfg.poolKey, ...p });
    return out === 0n ? no('the pool quotes 0 for this trade') : trade(p, out + out / 100n + 1n);
  }
  throw new Error(`unknown action ${action}`);
}
