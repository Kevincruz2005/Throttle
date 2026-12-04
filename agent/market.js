import { gateAbi, erc20Abi, hookAbi, stateViewAbi } from './abi.js';

// viem returns small ints as number; the gate math wants BigInt everywhere except ticks
const big = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? BigInt(v) : v]));

export async function readState(publicClient, { gate, hook, stateView, mandateId, account, poolId, tUSD, tWETH }) {
  const blk = await publicClient.getBlock();
  // every read pinned to the same block so the snapshot is consistent
  const r = (address, abi, functionName, args) =>
    publicClient.readContract({ address, abi, functionName, args, blockNumber: blk.number });
  const [mandate, seat, consent, slot0, liquidity, twap, b0, b1] = await Promise.all([
    r(gate, gateAbi, 'mandateOf', [mandateId]),
    r(gate, gateAbi, 'seatOf', [mandateId, account]),
    r(gate, gateAbi, 'consent', [mandateId, account]),
    r(stateView, stateViewAbi, 'getSlot0', [poolId]),
    r(stateView, stateViewAbi, 'getLiquidity', [poolId]),
    r(hook, hookAbi, 'twapTick', [poolId]),
    r(tUSD, erc20Abi, 'balanceOf', [account]),
    r(tWETH, erc20Abi, 'balanceOf', [account]),
  ]);
  return {
    mandate: { ...big(mandate), pool: mandate.pool }, // pool.fee / tickSpacing stay numbers
    seat: big(seat),
    consent,
    slot0: { sqrtPriceX96: slot0[0], tick: slot0[1] },
    liquidity,
    twap: { tick: twap[0], ok: twap[1] },
    balances: { b0, b1 },
    block: { number: blk.number, timestamp: blk.timestamp },
  };
}
