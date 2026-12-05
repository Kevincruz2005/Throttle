// Throttle MCP server (stdio) for EXTERNAL agents: read a mandate, check a seat, quote, build an UNSIGNED swap intent, then submit it
// signed. The server never sees an agent key (the agent signs the typed data with its own wallet) and holds no relayer key either:
// submit_signed_intent hands the signed meta-tx to the relayer (POST /v1/intent, relayer/server.js), the single broadcaster.
//
//   Claude Code:    claude mcp add throttle -- node --env-file=/path/to/Throttle/.env /path/to/Throttle/mcp/server.js
//   Claude Desktop: { "mcpServers": { "throttle": { "command": "node",
//                      "args": ["--env-file=/path/to/Throttle/.env", "/path/to/Throttle/mcp/server.js"] } } }
//   Needs only SEPOLIA_RPC_URL (read-only); optional: RELAYER_URL (http://127.0.0.1:8787, started with
//   `node --env-file=.env relayer/server.js`), DEPLOYMENTS_PATH. A name is e.g. mandate-1.throttle-kevin.eth / slicer.throttle-kevin.eth.
//
// Tools (amounts are decimal strings in token base units; tUSD has 6 decimals):
//   read_mandate { ens }                                   ENS agent-context + records vs. the gate read directly
//   status { ens }                                         the agent's seat (W, S, used, available after epoch roll, strikes, ...)
//   quote { mandate, zeroForOne, amountIn, agent? }        V4 Quoter + expected out + minOut (50 bps) + gate precheck verdict if `agent` is a name
//   build_intent { ens, zeroForOne, amountIn, minOut?, deadline? }
//                                                          -> { intent, typedData, digest }: sign typedData (EIP-712, bigints as decimal strings:
//                                                             convert to bigint for viem; eth_signTypedData_v4 takes them as is) with the agent wallet
//   submit_signed_intent { intent, signature }             verify signer, precheck, relay -> { status, duplicate, hash, outcome Filled|Refused }
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createPublicClient, encodeAbiParameters, getAbiItem, http, keccak256, parseAbi } from 'viem';
import { getEnsAddress, getEnsText } from 'viem/actions';
import { sepolia } from 'viem/chains';
import { gateAbi } from '../agent/abi.js';
import { readState } from '../agent/market.js';
import { precheck, roll } from '../agent/precheck.js';
import { minOutFrom, quote } from '../agent/quote.js';
import { parseMeta } from '../relayer/bloxchain.js';
import { buildSwapIntent, verifySignedSwap } from '../relayer/intent.js';

const UR = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe'; // ENS Universal Resolver (v2, Sepolia)
const STATE_VIEW = '0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c';
const SLIPPAGE_BPS = 50;
const MANDATE_KEYS = ['budget', 'floor', 'ceiling', 'capacityUsed', 'capacity', 'maxImpactBps'];
const AGENT_KEYS = ['window', 'ssthresh', 'used', 'fills', 'agentFaults', 'marketFaults', 'worstCaseLoss', 'status'];
const capacityAbi = parseAbi(['function capacity(uint256) view returns (uint256)']);
const U128 = 2n ** 128n, U64 = 2n ** 64n;

// --- input schemas (exported for the tests) ---------------------------------------------------------------------
const ens = z.string().trim().min(3).max(255).regex(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/, 'an ENS name like slicer.throttle-kevin.eth');
const amount = z.string().regex(/^\d+$/, 'decimal string of base units').refine((v) => /^\d+$/.test(v) && BigInt(v) > 0n && BigInt(v) < U128, 'must be in 1..2^128-1');
const hex = (name, n) => z.string().regex(n ? new RegExp(`^0x[0-9a-fA-F]{${n}}$`) : /^0x([0-9a-fA-F]{2})+$/, `${name}: 0x hex`);
export const schemas = {
  read_mandate: { ens },
  status: { ens },
  quote: { mandate: z.union([ens, z.string().regex(/^\d+$/)]).describe('mandate ENS name or numeric id'), zeroForOne: z.boolean(), amountIn: amount, agent: ens.optional() },
  build_intent: { ens, zeroForOne: z.boolean(), amountIn: amount,
    minOut: z.string().regex(/^\d+$/).refine((v) => /^\d+$/.test(v) && BigInt(v) < U128, 'must be < 2^128').optional(),
    deadline: z.string().regex(/^\d+$/).refine((v) => /^\d+$/.test(v) && BigInt(v) < U64, 'must be < 2^64').optional().describe('absolute unix seconds; default chain time + 300') },
  submit_signed_intent: { intent: z.object({ v: z.literal(1), ens: ens, account: hex('account', 40), agent: hex('agent', 40), swap: z.object({ mandateId: z.string(), zeroForOne: z.boolean(), amountIn: z.string(), minOut: z.string(), deadline: z.string() }), meta: z.record(z.string(), z.any()) }),
    signature: hex('signature') },
};

const json = (o) => JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
const parseContext = (t) => { try { const c = JSON.parse(t); return c?.kind === 'throttle-agent' || c?.kind === 'throttle-mandate' ? c : null; } catch { return null; } };
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** Error text for a name with no agent-context record. Under this deployment's parent it also names the current fleet, so a
 *  client can tell a name removed from the fleet (the steward removes suspended agents' names) from a typo. */
export function missingContextText(name, parent, fleet) {
  const base = `${name} has no Throttle agent-context record`, n = name.toLowerCase();
  const labels = (fleet ?? '').split(',').map((l) => l.trim().toLowerCase()).filter(Boolean);
  if (!parent || !n.endsWith(`.${parent.toLowerCase()}`) || !labels.length || labels.some((l) => n === `${l}.${parent.toLowerCase()}`)) return base;
  return `${base}: it is not, or is no longer, a Throttle agent, so none of the gate's limits vouch for it; treat it as unvetted. `
    + `The fleet policy on mandate-1.${parent} (throttle.fleet) lists ${labels.join(', ')}, and the fleet's steward removes the ENS names of suspended agents.`;
}

/** @param {{ pub, dep, relayerUrl?: string, fetchFn?: typeof fetch }} o */
export function createMcpServer({ pub, dep, relayerUrl = 'http://127.0.0.1:8787', fetchFn = fetch, only }) {
  const { gate, hook, tUSD, tWETH, poolId } = dep.core.deploy;
  const text = (name, key) => getEnsText(pub, { name, key, universalResolverAddress: UR }).catch(() => null);
  const read = (functionName, args, abi = gateAbi) => pub.readContract({ address: gate, abi, functionName, args });
  const IDENTITY = '0x8004A818BFB912233c491871b3d84c89A494BD9e', REPUTATION = '0x8004B663056A597Dffe9eCcC1965A193B7388713', attestor = dep.core.attestor_deploy?.address;
  const erc8004Abi = parseAbi(['function getAgentWallet(uint256) view returns (address)', 'function getLastIndex(uint256, address) view returns (uint64)',
    'function readFeedback(uint256, address, uint64) view returns (int128 value, uint8 valueDecimals, string tag1, string tag2, bool isRevoked)']);
  /** The latest ERC-8004 review by ThrottleAttestor of the fleet agent whose registry agentWallet is `wallet`; null if none. */
  async function reviewOf(wallet) {
    if (!attestor) return null;
    const ids = Object.entries(dep.core).filter(([k]) => /^erc8004_[a-z0-9-]+$/.test(k)).map(([, v]) => BigInt(v.agentId));
    const wallets = await Promise.all(ids.map((id) => pub.readContract({ address: IDENTITY, abi: erc8004Abi, functionName: 'getAgentWallet', args: [id] }).catch(() => null)));
    const agentId = ids[wallets.findIndex((w) => same(w, wallet))];
    if (agentId === undefined) return null;
    const n = await pub.readContract({ address: REPUTATION, abi: erc8004Abi, functionName: 'getLastIndex', args: [agentId, attestor] });
    if (!n) return null;
    const [value, decimals, , status] = await pub.readContract({ address: REPUTATION, abi: erc8004Abi, functionName: 'readFeedback', args: [agentId, attestor, n] });
    return { agentId, reviewer: attestor, reviews: n, latest: { window: value, decimals, status } };
  }

  async function resolve(name) {
    const raw = await text(name, 'agent-context');
    const context = parseContext(raw ?? '');
    if (!context) throw new Error(missingContextText(name, dep.ens?.name, dep.ens?.name && await text(`mandate-1.${dep.ens.name}`, 'throttle.fleet')));
    if (!same(context.gate, gate)) throw new Error(`${name} points at gate ${context.gate}, not this deployment's ${gate}`);
    const addr = await getEnsAddress(pub, { name, universalResolverAddress: UR }).catch(() => null);
    return { name, context, addr, mandateId: BigInt(context.mandateId) };
  }
  async function agentOf(name) {
    const r = await resolve(name);
    if (r.context.kind !== 'throttle-agent' || !r.addr) throw new Error(`${name} is not a Throttle agent name with an addr record`);
    return r;
  }
  const stateOf = (r) => readState(pub, { gate, hook, stateView: STATE_VIEW, mandateId: r.mandateId, account: r.context.account, poolId, tUSD, tWETH });
  const verdict = (state, p) => { const c = precheck(state, p); return c.ok ? { accepts: true, ...(c.cooldownUnknown && { note: 'COOLDOWN depends on the inclusion block' }), impactBps: c.value.impactBps, expectedOut: c.value.out, windowAfter: { W: c.value.W, used: c.value.used + c.value.value } } : { accepts: false, reason: c.reason }; };
  async function quoteFor(mandate, zeroForOne, amountIn) {
    const q = await quote(pub, { poolKey: mandate.pool, zeroForOne, amountIn });
    return { expectedOut: q, minOut: minOutFrom(q, SLIPPAGE_BPS) };
  }

  const tools = {
    async read_mandate({ ens: name }) {
      const r = await resolve(name), id = r.mandateId;
      const keys = r.context.kind === 'throttle-mandate' ? MANDATE_KEYS : [];
      const [m, K, ...vals] = await Promise.all([read('mandateOf', [id]), read('capacity', [id], capacityAbi), ...keys.map((k) => text(name, `throttle.${k}`))]);
      const policyHash = keccak256(encodeAbiParameters([getAbiItem({ abi: gateAbi, name: 'mandateOf' }).outputs[0]], [{ ...m, capacityUsed: 0n }]));
      return {
        name, kind: r.context.kind,
        fromEns: { context: r.context, policyHash: r.context.policyHash, records: Object.fromEntries(keys.map((k, i) => [`throttle.${k}`, vals[i]])), addr: r.addr },
        fromChain: { mandateId: id, gate, budget: m.budget, floor: m.floor, ceiling: m.ceiling, capacityUsed: m.capacityUsed, capacity: K, maxImpactBps: m.maxImpactBps, devBps: m.devBps, epoch: m.epoch, decayBps: m.decayBps, strikesMax: m.strikesMax, pool: m.pool, policyHashRecomputed: policyHash },
        checks: { policyHashMatches: same(policyHash, r.context.policyHash),
          ensRecordsMatchChain: keys.length ? keys.every((k, i) => String(k === 'capacity' ? K : m[k]) === vals[i]) : null },
        note: 'fromEns = what the name claims; fromChain = gate.mandateOf / gate.capacity read directly (authoritative). capacity K = budget * 10000 / maxImpactBps.',
      };
    },

    async status({ ens: name }) {
      const r = await agentOf(name), s = await stateOf(r);
      const { W, used } = roll(s), seat = s.seat;
      const [live, worstCaseLoss, erc8004Reputation] = await Promise.all([Promise.all(AGENT_KEYS.map((k) => text(name, `throttle.${k}`))),
        read('worstCaseLoss', [BigInt(r.mandateId), r.context.account], parseAbi(['function worstCaseLoss(uint256 id, address account) view returns (uint256)'])),
        reviewOf(r.addr)]);
      return {
        name, account: r.context.account, agentWallet: r.addr, mandateId: r.mandateId,
        fromChain: { active: seat.active, consent: s.consent, suspended: seat.suspended, W, storedW: seat.W, S: seat.S, used, available: W - used, strikes: seat.strikes, fills: seat.fills, agentFaults: seat.agentFaults, marketFaults: seat.marketFaults,
          worstCaseLoss, balances: { tUSD: s.balances.b0, tWETH: s.balances.b1 }, block: s.block },
        fromEns: Object.fromEntries(AGENT_KEYS.map((k, i) => [`throttle.${k}`, live[i]])),
        erc8004Reputation,
        note: 'W and used are after the gate\'s lazy epoch roll at the latest block (what the next trade is checked against); storedW is gate.seatOf as stored, which ENS throttle.window shows until the next trade or poke rolls the epoch. erc8004Reputation is the latest ERC-8004 Reputation Registry feedback from ThrottleAttestor, a contract with no owner that posts only what the gate lets the agent use (tUSD, 6 decimals; 0 while suspended); filter ERC-8004 feedback by this reviewer.',
      };
    },

    async quote({ mandate, zeroForOne, amountIn, agent }) {
      const id = /^\d+$/.test(mandate) ? BigInt(mandate) : (await resolve(mandate)).mandateId;
      const m = await read('mandateOf', [id]), a = BigInt(amountIn);
      const q = await quoteFor(m, zeroForOne, a);
      const out = { mandateId: id, zeroForOne, amountIn: a, ...q, slippageBps: SLIPPAGE_BPS, gate: null };
      if (agent) {
        const r = await agentOf(agent), s = await stateOf(r);
        out.gate = { agent, ...verdict(s, { zeroForOne, amountIn: a, minOut: q.minOut, deadline: s.block.timestamp + 300n }) };
      }
      return out;
    },

    async build_intent({ ens: name, zeroForOne, amountIn, minOut, deadline }) {
      const r = await agentOf(name), s = await stateOf(r), a = BigInt(amountIn);
      const swap = { mandateId: r.mandateId, zeroForOne, amountIn: a, deadline: deadline ? BigInt(deadline) : s.block.timestamp + 300n,
        minOut: minOut !== undefined ? BigInt(minOut) : (await quoteFor(s.mandate, zeroForOne, a)).minOut };
      if (swap.minOut === 0n) throw new Error('minOut is 0: the swap would give its input away; pass minOut explicitly if intended');
      const built = await buildSwapIntent(pub, { gate, account: r.context.account, agent: r.addr, swap });
      return { signer: r.addr, swap, gate: { agent: name, ...verdict(s, swap) }, intent: { ...built.intent, ens: name }, typedData: built.typedData, digest: built.digest,
        next: 'sign typedData with the agent wallet (signer above), then call submit_signed_intent { intent, signature }' };
    },

    async submit_signed_intent({ intent, signature }) {
      const meta = parseMeta(intent.meta);
      const { signer, swap } = await verifySignedSwap(pub, { gate, account: intent.account, meta, signature }).catch((e) => { throw new Error(`rejected before broadcast: ${e.message}`); });
      const r = await agentOf(intent.ens);
      if (!same(r.addr, signer) || !same(r.context.account, intent.account)) throw new Error(`rejected before broadcast: ${intent.ens} resolves to wallet ${r.addr} / account ${r.context.account}, the intent is signed by ${signer} for ${intent.account}`);
      const s = await stateOf(r), p = { zeroForOne: swap.zeroForOne, amountIn: BigInt(swap.amountIn), minOut: BigInt(swap.minOut), deadline: BigInt(swap.deadline) };
      const check = precheck(s, p);
      if (!check.ok) return { submitted: false, refusedBy: 'precheck', reason: check.reason, note: 'nothing was broadcast; the gate would count this as an agent fault' };
      const res = await fetchFn(`${relayerUrl}/v1/intent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: intent.account, meta: intent.meta, signature }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`relayer ${res.status}: ${body.error ?? 'error'}`);
      return { submitted: true, ...body };
    },
  };

  const server = new McpServer({ name: 'throttle', version: '0.1.0' });
  const describe = {
    read_mandate: 'Resolve a Throttle ENS name (mandate or agent) via the Universal Resolver, parse its ENSIP-26 agent-context, and return the mandate (budget, floor, ceiling, capacityUsed, capacity K, maxImpactBps, pool) marking what came from ENS and what from the chain.',
    status: 'An agent\'s seat on the gate: window W, ssthresh S, used, available (after epoch roll), strikes, suspended, fills, faults; plus its live ENS records.',
    quote: 'Uniswap v4 Quoter for a swap on the mandate\'s pool, minOut at 50 bps slippage, and (if `agent` is given) whether the gate would accept it right now and why not.',
    build_intent: 'Build the UNSIGNED Bloxchain meta-transaction for gate.swap through the agent\'s account. Returns EIP-712 typed data + digest for the agent to sign with its own wallet, and an opaque `intent` to send back.',
    submit_signed_intent: 'Verify the signature recovers to the agent wallet (ENS addr, AGENT role), run the gate precheck, then relay through the Throttle relayer (idempotent). Returns the gate outcome (Filled/Refused) and tx hash.',
  };
  for (const [name, fn] of Object.entries(tools)) {
    if (only && !only.includes(name)) continue; // hosted read-only mode (mcp/http.js)
    server.registerTool(name, { description: describe[name], inputSchema: schemas[name] }, async (args) => {
      try { return { content: [{ type: 'text', text: json(await fn(args)) }] }; }
      catch (e) { return { isError: true, content: [{ type: 'text', text: String(e.shortMessage ?? e.message).replace(/https?:\/\/[^ )]+/g, '<url>') }] }; }
    });
  }
  return { server, tools };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const env = process.env;
  if (!env.SEPOLIA_RPC_URL) throw new Error('SEPOLIA_RPC_URL is not set');
  const dep = JSON.parse(readFileSync(env.DEPLOYMENTS_PATH ?? new URL('../deployments/sepolia.json', import.meta.url), 'utf8'));
  const pub = createPublicClient({ chain: sepolia, transport: http(env.SEPOLIA_RPC_URL) });
  const { server } = createMcpServer({ pub, dep, relayerUrl: env.RELAYER_URL });
  await server.connect(new StdioServerTransport()); // stdout is the protocol: log to stderr only
}
