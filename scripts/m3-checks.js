// M3 live acceptance (BUILD.md §8 M3): in-window fill, oversize refusal, agent-signed direct transfer rejected by the Account.
//   node --env-file=.env scripts/m3-checks.js     (needs setup-mandate.js done). Resumable; verdicts come from gate events and balances.
import { parseEventLogs } from 'viem';
import { agentCall } from '../relayer/bloxchain.js';
import { env, agent, relayer, pub, dep, step, log, gateAbi, erc20Abi, fn, encodeParams, opType } from './m3-lib.js';

const { gate, tUSD, tWETH } = dep.m3.deploy;
const acct = dep.spike.account.address;
const mid = BigInt(dep.m3.mandate.id);
const bal = (t, a) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
const snap = async () => ({ usd: await bal(tUSD, acct), weth: await bal(tWETH, acct), pmUsd: await bal(tUSD, '0xE03A1074c86CFeDd5C142C4F04F1a1536e203543'), gate: (await bal(tUSD, gate)) + (await bal(tWETH, gate)) });
const gateEvents = async (hash) => parseEventLogs({ abi: gateAbi, logs: (await pub.getTransactionReceipt({ hash })).logs.filter((l) => l.address.toLowerCase() === gate.toLowerCase()) });
const seat = () => pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [mid, acct] });
const swapCall = async (amountIn) => {
  const f = fn(gateAbi, 'swap', [1n, true, 1n, 1n, 1n]);
  const deadline = (await pub.getBlock()).timestamp + 3600n;
  return agentCall(agent, relayer, acct, { target: gate, selector: f.selector, params: encodeParams(gateAbi, 'swap', [mid, true, amountIn, 1n, deadline]), operationType: opType(f.op), gasLimit: 3_000_000n });
};
const must = (c, m) => { if (!c) throw new Error(`CHECK FAILED: ${m}`); };

await step('inWindow', async () => {
  const b = await snap();
  const { hash, gasUsed } = await swapCall(20_000_000n); // 20 tUSD -> tWETH
  const a = await snap();
  const filled = (await gateEvents(hash)).find((e) => e.eventName === 'Filled');
  must(filled, 'no Filled event');
  must(b.usd - a.usd === 20_000_000n, 'account did not pay 20 tUSD');
  must(a.weth - b.weth === filled.args.amountOut && filled.args.amountOut > 0n, 'account did not receive the output');
  must(a.pmUsd - b.pmUsd === 20_000_000n, 'PoolManager did not receive the input');
  must(a.gate === 0n, 'gate holds tokens');
  log(`ALLOWED: agent-signed in-window swap 20 tUSD -> ${filled.args.amountOut} wei tWETH, Filled impact ${filled.args.impactBps} bps (account -> PoolManager -> account)`, 'RELAYER → account → gate', hash);
  return { tx: hash, gasUsed, amountOut: filled.args.amountOut, impactBps: filled.args.impactBps };
});

await step('overWindow', async () => {
  const b = await snap(), s0 = await seat();
  const { hash, gasUsed } = await swapCall(100_000_000n); // 100 tUSD > W (50): inner call COMPLETES, the gate refuses
  const a = await snap(), s1 = await seat(), ev = await gateEvents(hash);
  const refused = ev.find((e) => e.eventName === 'Refused'), win = ev.find((e) => e.eventName === 'WindowChanged');
  must(refused && refused.args.reason === 1 && refused.args.fault === 1, 'expected Refused(OVER_WINDOW, AGENT_FAULT)');
  must(win && win.args.why === 'halve', 'expected WindowChanged halve');
  must(a.usd === b.usd && a.weth === (await bal(tWETH, acct)) && a.pmUsd === b.pmUsd, 'balances moved');
  must(s1.strikes === s0.strikes + 1 && s1.agentFaults === s0.agentFaults + 1, 'strike not recorded');
  log(`REFUSED: agent-signed oversize swap 100 tUSD, Refused(OVER_WINDOW, AGENT_FAULT), WindowChanged halve ${win.args.oldW} -> ${win.args.newW} (S ${win.args.S}), no funds moved`, 'RELAYER → account → gate', hash);
  return { tx: hash, gasUsed, oldW: win.args.oldW, newW: win.args.newW, S: win.args.S };
});

await step('directTransfer', async () => {
  const f = fn(erc20Abi, 'transfer', [acct, 1n]);
  const before = await bal(tUSD, env.ATTACKER_ADDR);
  let hash;
  try {
    await agentCall(agent, relayer, acct, { target: tUSD, selector: f.selector, params: encodeParams(erc20Abi, 'transfer', [env.ATTACKER_ADDR, 1n]), operationType: opType('TRANSFER'), simulationMode: 'skip' });
  } catch (e) { hash = e.hash ?? e.message.match(/0x[0-9a-fA-F]{64}/)?.[0]; if (!hash) throw e; }
  must(hash, 'direct transfer was not rejected');
  const rc = await pub.getTransactionReceipt({ hash });
  must(rc.status === 'reverted', 'tx did not revert in the account');
  must((await bal(tUSD, env.ATTACKER_ADDR)) === before, 'attacker balance changed');
  log('REJECTED: agent-signed tUSD.transfer(attacker, 1) (unregistered selector, ResourceNotFound), mined and reverted in the Account', 'RELAYER → account', hash);
  return { tx: hash, gasUsed: rc.gasUsed };
});
console.log('m3 checks done');
