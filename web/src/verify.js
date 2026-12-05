// Live verifier: resolves a name through the Universal Resolver and checks every claim against the chain, not the records.
import { getEnsAddress, getEnsResolver, getEnsText } from 'viem/actions';
import { keccak256, toBytes, zeroAddress } from 'viem';
import { GuardController } from '@bloxchain/sdk';
import { gateAbi, registryAbi, reputationAbi } from './chain.js';
import { AGENT_KEYS, MANDATE_KEYS, ensip25Key, erc7930, parseContext, parseRegistration, policyHash } from './lib.js';

const AGENT_ROLE = keccak256(toBytes('AGENT')); // role name used by scripts/lib.js agentWiring
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const R = (status, label, reason) => ({ status, label, reason }); // status: pass | fail | warn | na

/** Names in this site's /agents/*.json whose registration lists `name` as its ENS service. */
async function findAgentIds(name, cfg, fetchFn, base) {
  const out = [];
  for (const label of cfg.agents) {
    try {
      const { ens, regs } = parseRegistration(await (await fetchFn(`${base}agents/${label}.json`)).json());
      if (ens === name) out.push(...regs.filter((r) => same(r.registry, cfg.erc8004Registry)));
    } catch { /* unreadable file: skip */ }
  }
  return out.map((r) => r.agentId);
}

export async function verify(rawName, { pub, cfg, fetchFn = fetch, base = '/', agentId } = {}) {
  const name = rawName.trim().toLowerCase();
  const ur = { universalResolverAddress: cfg.universalResolver };
  const text = (key) => getEnsText(pub, { name, key, ...ur }).catch(() => null);
  const out = { name, resolver: null, addr: null, context: null, keys: {}, checks: [], banner: null, isThrottle: false };

  try {
    [out.resolver, out.addr] = await Promise.all([getEnsResolver(pub, { name, ...ur }).catch(() => null), getEnsAddress(pub, { name, ...ur }).catch(() => null)]);
  } catch (e) { /* handled below */ }
  // top.<parent> is served by the pinned ThrottleTopResolver: verify the agent it answers as right now, and that the two agree
  if (cfg.topResolver && same(out.resolver, cfg.topResolver)) {
    const label = await text('throttle.top');
    if (!label) { out.banner = { ok: false, text: 'top: no eligible agent in the fleet right now' }; return out; }
    const r = await verify(`${label}.${cfg.parent}`, { pub, cfg, fetchFn, base, agentId });
    r.checks.unshift(same(out.addr, r.addr) ? R('pass', 'top is the best agent', `${name} answers as ${r.name} (largest live window in the fleet policy); same address ${r.addr}`)
      : R('fail', 'top is the best agent', `${name} addr ${out.addr} != ${r.name} addr ${r.addr}`));
    r.banner = { ...r.banner, text: `${name} → ${r.name}: ${r.banner.text}` };
    return r;
  }
  const ctxText = out.resolver ? await text('agent-context') : null;
  out.context = parseContext(ctxText ?? '');
  out.rawContext = ctxText;
  if (!out.resolver) { out.banner = { ok: false, text: 'name does not resolve (no resolver found)' }; return out; }
  if (!out.context) { out.banner = { ok: false, text: 'not a Throttle agent (no Throttle agent-context record)' }; return out; }

  out.isThrottle = true;
  const ctx = out.context, isAgent = ctx.kind === 'throttle-agent';
  const keyNames = isAgent ? AGENT_KEYS : MANDATE_KEYS;
  const vals = await Promise.all(keyNames.map((k) => text(`throttle.${k}`)));
  keyNames.forEach((k, i) => (out.keys[`throttle.${k}`] = vals[i]));

  const gate = cfg.gate, id = BigInt(ctx.mandateId ?? 0);
  const read = (functionName, args) => pub.readContract({ address: gate, abi: gateAbi, functionName, args });

  // b. context matches the deployment; policy hash recomputed from the gate; served by the Throttle resolver
  const checks = out.checks;
  try {
    const m = await read('mandateOf', [id]);
    const want = policyHash(m), why = [];
    if (!same(ctx.gate, gate)) why.push(`gate ${ctx.gate} is not ${gate}`);
    if (Number(ctx.chainId) !== cfg.chainId) why.push(`chainId ${ctx.chainId} is not ${cfg.chainId}`);
    if (!same(ctx.policyHash, want)) why.push(`policyHash ${ctx.policyHash} != recomputed ${want}`);
    if (!same(out.resolver, cfg.resolver)) why.push(`resolver ${out.resolver} is not the Throttle resolver ${cfg.resolver}`);
    checks.push(why.length ? R('fail', 'context matches deployment', why.join('; ')) : R('pass', 'context matches deployment', `gate, chainId and policyHash ${want.slice(0, 10)}… recomputed from gate.mandateOf(${id}); resolver is the Throttle resolver`));
    out.mandate = m;
  } catch (e) { checks.push(R('fail', 'context matches deployment', `gate read failed: ${e.shortMessage ?? e.message}`)); }

  if (!isAgent) {
    try {
      const cap = await read('capacity', [id]);
      const t = out.keys['throttle.capacity'];
      checks.push(String(cap) === t ? R('pass', 'live mandate record', `throttle.capacity ${t} equals gate.capacity(${id})`) : R('fail', 'live mandate record', `ENS ${t} vs gate ${cap}`));
    } catch (e) { checks.push(R('fail', 'live mandate record', e.shortMessage ?? e.message)); }
    const bad = checks.find((c) => c.status === 'fail');
    out.banner = bad ? { ok: false, text: `✗ ${bad.label}: ${bad.reason}` } : { ok: true, text: 'mandate record verified on-chain ✓ (a mandate name has no agent authority to check)' };
    return out;
  }

  const account = ctx.account;
  let seat;
  // a. window equals the seat read directly
  try {
    seat = await read('seatOf', [id, account]);
    const t = out.keys['throttle.window'];
    checks.unshift(String(seat.W) === t ? R('pass', 'throttle.window is live', `ENS text ${t} equals gate.seatOf(${id}, account).W`) : R('fail', 'throttle.window is live', `ENS text ${t} but gate says ${seat.W}`));
  } catch (e) { checks.unshift(R('fail', 'throttle.window is live', `seat read failed: ${e.shortMessage ?? e.message}`)); }

  // c. consent + enrolled
  try {
    const consent = await read('consent', [id, account]);
    const state = !seat?.active ? 'not enrolled' : seat.suspended ? (seat.W === 0n ? 'paused' : 'suspended') : 'active';
    out.status = state;
    const ok = consent && seat?.active;
    checks.push(ok ? R('pass', 'consented and enrolled', `consent=true, seat.active=true, status ${state}${state === 'active' ? '' : ' (the agent cannot trade; its authority is still enforced)'}`)
      : R('fail', 'consented and enrolled', `consent=${consent}, seat.active=${seat?.active}`));
  } catch (e) { checks.push(R('fail', 'consented and enrolled', e.shortMessage ?? e.message)); }

  // d. authority enforced on the Bloxchain account
  try {
    if (!out.addr || out.addr === zeroAddress) throw new Error('name has no agent wallet (addr)');
    const g = new GuardController(pub, undefined, account, pub.chain);
    g.setReadSender(await g.owner()); // role-gated reads: send as the account's owner
    const [roles, perms, holders] = await Promise.all([g.getWalletRoles(out.addr), g.getActiveRolePermissions(AGENT_ROLE), g.getAuthorizedWallets(AGENT_ROLE)]);
    const targets = await Promise.all(perms.map(async (p) => ({ sel: p.functionSelector, t: await g.getFunctionWhitelistTargets(p.functionSelector) })));
    const reach = [...new Set(targets.flatMap((x) => x.t.map((a) => a.toLowerCase())))];
    const stray = reach.filter((a) => a !== gate.toLowerCase());
    const why = [];
    if (!roles.some((r) => same(r, AGENT_ROLE))) why.push(`${out.addr} does not hold the AGENT role`);
    if (roles.length > 1) why.push(`wallet holds ${roles.length} roles, expected only AGENT`);
    if (!holders.some((h) => same(h, out.addr))) why.push('wallet is not listed under the AGENT role');
    if (!reach.length) why.push('AGENT role reaches no target');
    if (stray.length) why.push(`AGENT role can also reach ${stray.join(', ')} (not the gate)`);
    out.authority = { roles, reach, selectors: targets };
    checks.push(why.length ? R('fail', 'authority enforced by the account', why.join('; '))
      : R('pass', 'authority enforced by the account', `${out.addr} holds only the AGENT role on ${account}; ${perms.length} permitted selectors, every whitelisted target is the gate`));
  } catch (e) { checks.push(R('fail', 'authority enforced by the account', e.shortMessage ?? e.message)); }

  // e. ENSIP-25 both ways. No ENSIP defines name -> agentId discovery, so: optional input, else this site's /agents files.
  try {
    const ids = agentId ? [String(agentId)] : await findAgentIds(name, cfg, fetchFn, base);
    if (!ids.length) { checks.push(R('fail', 'ENSIP-25 (ERC-8004 both ways)', 'no agentId given and none of this site\'s /agents registration files names this ENS name')); }
    else {
      const id8 = ids[0], key = ensip25Key(erc7930(cfg.chainId, cfg.erc8004Registry), id8);
      const [rec, wallet, uri] = await Promise.all([text(key), pub.readContract({ address: cfg.erc8004Registry, abi: registryAbi, functionName: 'getAgentWallet', args: [BigInt(id8)] }).catch(() => null),
        pub.readContract({ address: cfg.erc8004Registry, abi: registryAbi, functionName: 'tokenURI', args: [BigInt(id8)] }).catch(() => null)]);
      out.ensip25 = { agentId: id8, key, record: rec, wallet, uri };
      const why = [];
      if (!rec) why.push(`text ${key} is empty`);
      if (wallet && !same(wallet, out.addr)) why.push(`registry agentWallet ${wallet} differs from the name's addr`);
      if (!uri) why.push(`registry has no tokenURI for agent ${id8}`);
      let warn = null;
      if (uri && !why.length) {
        try {
          const res = await fetchFn(uri);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const { ens } = parseRegistration(await res.json());
          if (ens !== name) why.push(`registration file at ${uri} names ENS service "${ens}"`);
        } catch (e) { warn = `could not fetch tokenURI ${uri} (${e.message}); the name-side record and registry wallet match, the file side is unverified`; }
      }
      checks.push(why.length ? R('fail', 'ENSIP-25 (ERC-8004 both ways)', why.join('; '))
        : warn ? R('warn', 'ENSIP-25 (ERC-8004 both ways)', `agent ${id8}: ${key} = "${rec}"; ${warn}`)
        : R('pass', 'ENSIP-25 (ERC-8004 both ways)', `agent ${id8}: tokenURI file names ${name}, and ${key} = "${rec}"`));
      if (cfg.attestor && seat) { // f. the ERC-8004 reputation ThrottleAttestor posted, against the seat read above
        const n = await pub.readContract({ address: cfg.reputationRegistry, abi: reputationAbi, functionName: 'getLastIndex', args: [BigInt(id8), cfg.attestor] });
        if (n) {
          const [value, , , status] = await pub.readContract({ address: cfg.reputationRegistry, abi: reputationAbi, functionName: 'readFeedback', args: [BigInt(id8), cfg.attestor, n] });
          const usable = seat.active && !seat.suspended ? seat.W : 0n, tUSD = (v) => `${Number(v) / 1e6} tUSD`;
          checks.push(value === usable ? R('pass', 'ERC-8004 reputation earned at the gate', `agent ${id8}, review #${n} by ThrottleAttestor (no owner): ${tUSD(value)}, ${status}; the gate lets it use ${tUSD(usable)} now`)
            : R('warn', 'ERC-8004 reputation earned at the gate', `review #${n} says ${tUSD(value)}, ${status}; the window changed since (now ${tUSD(usable)}). Anyone can post a fresh review: attest("${name.split('.')[0]}", ${id8}) on ${cfg.attestor}, once per epoch`));
        }
      }
    }
  } catch (e) { checks.push(R('fail', 'ENSIP-25 (ERC-8004 both ways)', e.shortMessage ?? e.message)); }

  const bad = checks.find((c) => c.status === 'fail');
  const warns = checks.filter((c) => c.status === 'warn').length;
  out.banner = bad ? { ok: false, text: `✗ ${bad.label}: ${bad.reason}` }
    : { ok: true, text: `authority enforced on-chain ✓${out.status && out.status !== 'active' ? ` (seat ${out.status}: the agent cannot trade)` : ''}${warns ? ` · ${warns} warning` : ''}` };
  return out;
}
