// Read-only check of the README's claims against Sepolia. No keys, no .env:  npm run verify
//   1. every transaction in the README's "Live proofs" table: mined with the stated outcome, and the gate/hook event it claims
//   2. live claims read from chain state now (ENS answers computed from the gate, the rotated key, the MCP endpoint found by name,
//      the pruned name, fleet policy)
// RPC: SEPOLIA_RPC_URL if set, else a public endpoint.
import { readFileSync } from 'node:fs';
import { createPublicClient, http, keccak256, parseAbi, parseEventLogs, toHex } from 'viem';
import { sepolia } from 'viem/chains';
import { getEnsAddress, getEnsName, getEnsText } from 'viem/actions';
import { gateAbi } from '../agent/abi.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const dep = JSON.parse(read('../deployments/sepolia.json'));
const pub = createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com', { timeout: 30_000, retryCount: 5 }) });
const abi = parseAbi([
  'event Filled(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut, uint16 impactBps, uint256 credited)',
  'event Refused(uint256 indexed mandateId, address indexed account, uint8 reason, uint8 fault, uint256 amountIn)',
  'event SwapPriced(bytes32 indexed poolId, address indexed sender, uint256 mandateId, address account, bool zeroForOne, int24 preTick, int24 postTick, int24 twapTick, uint24 feePips, uint32 blockTicksUsed, bool restoring)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
  'function getLastIndex(uint256 agentId, address clientAddress) view returns (uint64)',
  'function readFeedback(uint256 agentId, address clientAddress, uint64 feedbackIndex) view returns (int128 value, uint8 valueDecimals, string tag1, string tag2, bool isRevoked)',
  'function bindings(bytes32) view returns (uint256 mandateId, address account, address agentWallet)',
  'function base() view returns (address)',
  'function gate() view returns (address)',
  'function identity() view returns (address)',
  'function reputation() view returns (address)',
]);
const IDENTITY = '0x8004A818BFB912233c491871b3d84c89A494BD9e', REPUTATION = '0x8004B663056A597Dffe9eCcC1965A193B7388713';
const attestor = dep.core.attestor_deploy?.address;
const REASONS = ['NONE', 'OVER_WINDOW', 'POOL_NOT_ALLOWED', 'DEADLINE', 'COOLDOWN', 'SUSPENDED', 'SPOT_DEVIATES', 'IMPACT_EXCEEDED', 'MIN_OUT'];
const FAULTS = ['NONE', 'AGENT_FAULT', 'MARKET_FAULT'];
const { gate } = dep.core.deploy, hook = dep.core.router_hook?.address;
const same = (a, b) => a?.toLowerCase() === b?.toLowerCase();

// public RPCs are load-balanced and some of their nodes have pruned old receipts: ask again before calling a tx missing
const archive = createPublicClient({ chain: sepolia, transport: http('https://sepolia.gateway.tenderly.co', { timeout: 30_000, retryCount: 3 }) });
async function receipt(hash) {
  for (let i = 0; ; i++) {
    try { return await (i % 2 ? archive : pub).getTransactionReceipt({ hash }); } catch (e) {
      if (i === 5 || e.name !== 'TransactionReceiptNotFoundError') throw e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

let failed = 0;
const report = (ok, what, detail) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`); };
const check = async (what, fn) => { try { const [ok, detail] = await fn(); report(ok, what, detail); } catch (e) { report(false, what, e.shortMessage ?? e.message); } };

// 1. README proof table: the row's words say what to expect, so a reworded claim is checked as written
const section = read('../README.md').split('## Live proofs on Sepolia')[1].split('\n## ')[0];
console.log('README proof table');
for (const line of section.split('\n').filter((l) => l.startsWith('| ') && l.includes('/tx/0x'))) {
  const what = line.split('|')[1].trim();
  for (const [, hash] of line.matchAll(/\/tx\/(0x[0-9a-f]{64})/g)) await check(what, async () => {
    const r = await receipt(hash);
    const wantRevert = /revert|rejects/i.test(what);
    if ((r.status === 'reverted') !== wantRevert) return [false, `${hash.slice(0, 10)}… ${r.status}`];
    const ev = parseEventLogs({ abi, logs: r.logs.filter((l) => same(l.address, gate) || same(l.address, hook)) });
    const refused = ev.find((e) => e.eventName === 'Refused'), seen = ev.map((e) => e.eventName).join(',') || r.status;
    if (/refused/i.test(what)) {
      if (!refused) return [false, `no Refused event: ${seen}`];
      const why = `${REASONS[refused.args.reason]}/${FAULTS[refused.args.fault]}`;
      const want = /SPOT_DEVIATES/.test(what) ? 'SPOT_DEVIATES/MARKET_FAULT' : /agent fault/i.test(what) ? '/AGENT_FAULT' : '';
      return [why.includes(want), `${hash.slice(0, 10)}… Refused ${why}`];
    }
    if (/ERC-8004 review/i.test(what)) { // feedback posted by the attestor, with the status the row states
      const fb = parseEventLogs({ abi, logs: r.logs.filter((l) => same(l.address, REPUTATION)) }).find((e) => e.eventName === 'NewFeedback' && same(e.args.clientAddress, attestor));
      return [!!fb && what.includes(fb.args.tag2), `${hash.slice(0, 10)}… ${fb ? `NewFeedback ${Number(fb.args.value) / 1e6} ${fb.args.tag2}` : seen}`];
    }
    if (/SwapPriced/.test(what)) { const p = ev.find((e) => e.eventName === 'SwapPriced'); return [!!p, `${hash.slice(0, 10)}… ${p ? `SwapPriced ${p.args.feePips} pips` : seen}`]; }
    if (/fill/i.test(what)) return [ev.some((e) => e.eventName === 'Filled'), `${hash.slice(0, 10)}… ${seen}`];
    return [true, `${hash.slice(0, 10)}… ${r.status}`];
  });
}

// 2. live claims, read now
const name = dep.ens.name, UR = dep.ens.ensv2.UniversalResolver, ens = { universalResolverAddress: UR };
const account = dep.spike.account.address, mid = BigInt(dep.core.mandate.id);
console.log('\nLive state');
await check(`steady.${name} resolves to the same agent key as its ERC-8004 entry`, async () => {
  const [addr, wallet] = await Promise.all([getEnsAddress(pub, { name: `steady.${name}`, ...ens }),
    pub.readContract({ address: '0x8004A818BFB912233c491871b3d84c89A494BD9e', abi, functionName: 'getAgentWallet', args: [BigInt(dep.core.erc8004_steady.agentId)] })]);
  return [!!addr && same(addr, wallet), `ENS ${addr}, ERC-8004 ${wallet}`];
});
await check(`steady's signing key reads back as steady.${name}; the rotated-out key reads as no name`, async () => {
  const { newWallet, oldWallet } = dep.core.keyDrill_rotate;
  const [now, old] = await Promise.all([newWallet, oldWallet].map((address) => getEnsName(pub, { address, ...ens })));
  return [now === `steady.${name}` && old === null, `${newWallet.slice(0, 8)}… → ${now}, ${oldWallet.slice(0, 8)}… → ${old}`];
});
await check(`steady.${name} text throttle.window is the gate's live window, not a stored value`, async () => {
  const [text, seat] = await Promise.all([getEnsText(pub, { name: `steady.${name}`, key: 'throttle.window', ...ens }),
    pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [mid, account] })]);
  return [text === String(seat.W), `ENS ${text}, gate seat W ${seat.W}`];
});
await check(`steady.${name} names its MCP endpoint, and that endpoint answers with the gate's stored window`, async () => {
  const url = await getEnsText(pub, { name: `steady.${name}`, key: 'agent-endpoint[mcp]', ...ens });
  if (!url) return [false, 'no agent-endpoint[mcp] record'];
  const client = new Client({ name: 'throttle-verify', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  try {
    const r = await client.callTool({ name: 'status', arguments: { ens: `steady.${name}` } });
    const W = JSON.parse(r.content[0].text).fromChain?.storedW, seat = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [mid, account] });
    return [W === String(seat.W), `${url}: W ${W}, gate ${seat.W}`];
  } finally { await client.close(); }
});
await check(`top.${name} resolves to the fleet agent with the largest live window`, async () => {
  const fleet = (await getEnsText(pub, { name: `mandate-1.${name}`, key: 'throttle.fleet', ...ens })).split(',');
  const rows = await Promise.all(fleet.map(async (l) => ({ l, w: BigInt(await getEnsText(pub, { name: `${l}.${name}`, key: 'throttle.window', ...ens }) || 0),
    status: await getEnsText(pub, { name: `${l}.${name}`, key: 'throttle.status', ...ens }), addr: await getEnsAddress(pub, { name: `${l}.${name}`, ...ens }) })));
  const best = rows.filter((r) => r.status === 'active').reduce((a, r) => (!a || r.w > a.w ? r : a), null);
  const [top, addr] = await Promise.all([getEnsText(pub, { name: `top.${name}`, key: 'throttle.top', ...ens }), getEnsAddress(pub, { name: `top.${name}`, ...ens })]);
  return [top === best?.l && same(addr, best?.addr), `top = ${top}; recomputed from records: ${rows.map((r) => `${r.l} ${r.status} ${r.w}`).join(', ')}`];
});
await check(`llm.${name} no longer resolves (removed by the steward)`, async () => {
  const addr = await getEnsAddress(pub, { name: `llm.${name}`, ...ens }).catch(() => null);
  return [!addr, `addr ${addr}`];
});
await check(`mandate-1.${name} publishes the fleet policy`, async () => {
  const [fleet, maxFaults] = await Promise.all(['throttle.fleet', 'throttle.policy.maxAgentFaults'].map((key) => getEnsText(pub, { name: `mandate-1.${name}`, key, ...ens })));
  return [fleet === 'steady,slicer' && !!maxFaults, `fleet ${fleet}, maxAgentFaults ${maxFaults}`];
});
await check('ThrottleAttestor reads the gate through our resolver and writes to the official ERC-8004 registries', async () => {
  const [b, g, i, rep] = await Promise.all(['base', 'gate', 'identity', 'reputation'].map((functionName) => pub.readContract({ address: attestor, abi, functionName })));
  return [same(b, dep.core.ensResolver.address) && same(g, gate) && same(i, IDENTITY) && same(rep, REPUTATION), attestor];
});
// shortcut: compares the latest review with the window now (public RPCs drop old state); if an agent trades after its last
// review this fails until anyone calls attest(label, agentId) again, at most once per epoch
await check('ERC-8004 reputation from ThrottleAttestor is what the gate lets each agent use (steady, slicer, suspended llm)', async () => {
  const out = [];
  for (const l of ['steady', 'slicer', 'llm']) {
    const agentId = BigInt(dep.core[`erc8004_${l}`].agentId);
    const [[mandateId, acct], n] = await Promise.all([
      pub.readContract({ address: dep.core.ensResolver.address, abi, functionName: 'bindings', args: [keccak256(toHex(l))] }),
      pub.readContract({ address: REPUTATION, abi, functionName: 'getLastIndex', args: [agentId, attestor] })]);
    const [[value, , tag1, tag2], seat] = await Promise.all([
      pub.readContract({ address: REPUTATION, abi, functionName: 'readFeedback', args: [agentId, attestor, n] }),
      pub.readContract({ address: gate, abi: gateAbi, functionName: 'seatOf', args: [mandateId, acct] })]);
    const usable = seat.active && !seat.suspended ? seat.W : 0n;
    if (value !== usable || tag1 !== 'throttle.window') return [false, `${l}: review ${value} vs gate ${usable}; refresh with attest("${l}", ${agentId})`];
    out.push(`${l} ${Number(value) / 1e6} tUSD ${tag2}`);
  }
  return [true, out.join(', ')];
});
await check('mandate 1 ceiling (raised from 1000 to 2000 tUSD only after the 24 h lock)', async () => {
  const { ceiling } = await pub.readContract({ address: gate, abi: gateAbi, functionName: 'mandateOf', args: [mid] });
  return [ceiling === 2_000_000_000n, `${Number(ceiling) / 1e6} tUSD`];
});

console.log(`\n${failed ? `${failed} FAILED` : 'all claims hold'} (read from Sepolia, no keys used)`);
process.exit(failed ? 1 : 0);
