// /agents/ and /agents/?name=<ens> (the URL each agent's ENS agent-endpoint[web] record points to).
import cfg from 'virtual:throttle-config';
import { getEnsText } from 'viem/actions';
import '../shell.js';
import { gateAbi } from '../chain.js';
import { loadHistory } from '../history.js';
import { pub } from '../rpc.js';
import { EXPLORER, el, statusOf, tagFor } from '../ui.js';
import { verify } from '../verify.js';
import { mountWindowChart, toSteps, usd } from '../wchart.js';

const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search), asked = q.get('name')?.trim();
const STEWARD_REMOVED_LLM = '0x9265771600e5605794babe8e87026e74f1b51d842ad2b8f1f098135911a2e6a9'; // README, Live proofs
const MARK = { pass: '✓', fail: '✗', warn: '⚠', na: '–' };
const agentIds = Object.fromEntries(await Promise.all(cfg.agents.map(async (l) => {
  try { return [l, String((await (await fetch(`/agents/${l}.json`)).json()).registrations?.[0]?.agentId ?? '')]; } catch { return [l, '']; }
})));

$('vname').value = asked || `${cfg.labels[0]}.${cfg.parent}`;
if (q.get('agentId')) $('vid').value = q.get('agentId');
for (const l of [...cfg.labels, 'top']) $('chips').append(Object.assign(el('a', '', l), { href: `/agents/?name=${l}.${cfg.parent}` }));

// ---- the fleet table (always shown, below the agent when one is open)
(async () => {
  const id = BigInt(cfg.mandateId);
  const seats = await Promise.all(cfg.labels.map((l) => pub.readContract({ address: cfg.gate, abi: gateAbi, functionName: 'seatOf', args: [id, cfg.accounts[l]] })));
  const rows = cfg.labels.map((l, i) => ({ l, s: seats[i] })).sort((a, b) => Number(b.s.W - a.s.W));
  $('listRows').replaceChildren(...rows.map(({ l, s }) => {
    const tr = el('tr'), name = el('td'), st = el('td');
    name.append(Object.assign(el('a', 'mono', `${l}.${cfg.parent}`), { href: `/agents/?name=${l}.${cfg.parent}` }));
    st.append(tagFor(statusOf(s)));
    tr.append(name, st, el('td', 'n', usd(s.W)), el('td', 'n', String(s.agentFaults)), el('td', 'n', String(s.marketFaults)), el('td', 'n', agentIds[l] || '–'));
    return tr;
  }));
})().catch((e) => { $('listRows').replaceChildren(Object.assign(el('tr'), { innerHTML: `<td colspan="6">Couldn't read the gate: ${e.shortMessage ?? e.message}</td>` })); });

if (asked) showAgent(asked).catch((e) => {
  $('agent').hidden = false;
  $('aName').textContent = asked;
  $('aBanner').replaceChildren(banner(false, `Couldn't reach Sepolia: ${e.shortMessage ?? e.message}. Check again.`));
});

function banner(ok, text) {
  const b = el('div', `banner ${ok ? 'ok' : 'no'}`); b.append(el('span', 'm', ok ? '✓' : '✗'), el('span', '', text)); return b;
}
const gauge = (label, value, unit = '') => { const g = el('div', 'gauge'); g.append(el('small', '', label), el('span', 'num', value)); if (unit) g.append(el('span', 'unit', unit)); return g; };

async function showAgent(name) {
  $('agent').hidden = false;
  $('aName').textContent = name;
  $('aBanner').replaceChildren(el('p', 'muted', 'Resolving through ENS and reading the gate…'));
  $('list').before($('agent'));
  const r = await verify(name, { pub, cfg, base: '/', agentId: $('vid').value.trim() || undefined });
  const label = r.name.split('.')[0], k = r.keys, ctx = r.context;
  if (name.toLowerCase() !== r.name) note(`top always answers as the fleet's active agent with the largest live window. Right now: ${r.name}.`);
  if (!ctx) {
    $('aBanner').replaceChildren(banner(false, `No Throttle agent at ${name}. Check the spelling, or try steady.throttle-kevin.eth.`));
    if (label === 'llm') {
      const p = note("llm was suspended after its agent faults, so the fleet's steward, which reads policy from ENS, removed its name: ");
      p.append(Object.assign(el('a', 'tx', `${STEWARD_REMOVED_LLM.slice(0, 10)}…`), { href: EXPLORER + STEWARD_REMOVED_LLM, target: '_blank', rel: 'noopener' }), '. The gate still holds its seat; see the fleet table below.');
    }
    $('aChecks').replaceChildren(...r.checks.map(checkRow));
    $('aChecks').hidden = !r.checks.length;
    $('aRecords').closest('.stack').hidden = true;
    // the name is gone but the gate may still hold the seat: show it from the gate
    if (!cfg.accounts[label]) { $('aChart').closest('.plate').hidden = true; return; }
    const seat = await pub.readContract({ address: cfg.gate, abi: gateAbi, functionName: 'seatOf', args: [BigInt(cfg.mandateId), cfg.accounts[label]] });
    $('aTag').replaceChildren(tagFor(statusOf(seat)));
    if (agentIds[label]) $('aId').textContent = `ERC-8004 #${agentIds[label]}`;
    $('aFacts').replaceChildren(gauge('Window held by the gate', usd(seat.W), 'tUSD'), gauge('Agent faults', String(seat.agentFaults)), gauge('Clean trades', String(seat.fills)), gauge('Mandate', String(cfg.mandateId)));
    $('aChartHead').textContent = `${label}, mandate ${cfg.mandateId}, read from the gate`;
    await drawChart(cfg.mandateId, cfg.accounts[label], name);
    return;
  }
  const status = k['throttle.status'] ?? 'unknown';
  $('aTag').replaceChildren(tagFor(status === 'suspended' || status === 'paused' || status === 'active' ? status : 'unenrolled'));
  if (agentIds[label]) $('aId').textContent = `ERC-8004 #${agentIds[label]}`;
  if (ctx.kind === 'throttle-agent') {
    $('aFacts').replaceChildren(gauge('Window', usd(k['throttle.window'] ?? 0), 'tUSD'), gauge('Used this epoch', usd(k['throttle.used'] ?? 0), 'tUSD'),
      gauge('Worst-case loss', usd(k['throttle.worstCaseLoss'] ?? 0, 3), 'tUSD'), gauge('Clean trades', k['throttle.fills'] ?? '0'), gauge('Mandate', String(ctx.mandateId)));
    $('aPill').hidden = false; $('aPill').replaceChildren(usd(k['throttle.window'] ?? 0), el('small', '', 'tUSD'));
    $('aChartHead').textContent = `${r.name}, mandate ${ctx.mandateId}`;
  } else $('aFacts').replaceChildren(...Object.entries(k).slice(0, 4).map(([key, v]) => gauge(key.replace('throttle.', ''), v ?? '–')));
  const okText = r.banner.text.replace(/\s*✓\s*$/, '').replace(/^✗\s*/, '');
  $('aBanner').replaceChildren(banner(r.banner.ok, r.banner.ok ? `All checks pass: ${okText}.` : okText));
  $('aChecks').replaceChildren(...r.checks.map(checkRow));

  // records: throttle.* are computed by ThrottleResolver from the gate on every lookup; the rest are stored text
  const ur = { universalResolverAddress: cfg.universalResolver };
  const [mcp, web] = await Promise.all(['agent-endpoint[mcp]', 'agent-endpoint[web]'].map((key) => getEnsText(pub, { name: r.name, key, ...ur }).catch(() => null)));
  const rec = (key, v, src) => { const tr = el('tr'); tr.append(el('td', '', key), el('td', '', v ?? '(none)'), el('td', 'src', src)); return tr; };
  $('aRecords').replaceChildren(rec('address', r.addr, 'stored'), ...Object.entries(k).map(([key, v]) => rec(key, v, 'live from the gate')),
    rec('agent-endpoint[web]', web, 'stored'), rec('agent-endpoint[mcp]', mcp, 'stored'), rec('resolver', r.resolver, 'registry'));
  const find = $('aFind');
  find.replaceChildren(el('h3', '', 'Find this agent from anywhere'), el('p', 'muted', 'Any agent that knows only the name can read its MCP endpoint from ENS and ask what it may trade.'));
  if (mcp) { const c = el('div', 'code'); const b = Object.assign(el('button', 'small', 'Copy'), { type: 'button' }); b.dataset.copy = mcp; c.append(el('code', '', mcp), b); find.append(c); }
  if (r.rawContext) { const d = el('details'); d.style.marginTop = '14px'; d.append(el('summary', '', 'agent-context record (JSON)'), el('pre', '', JSON.stringify(JSON.parse(r.rawContext), null, 2))); find.append(d); }

  if (ctx.kind !== 'throttle-agent') { $('aChart').closest('.plate').hidden = true; return; }
  await drawChart(ctx.mandateId, ctx.account, r.name);
}

async function drawChart(mandateId, account, name) {
  $('aChart').replaceChildren(el('p', 'muted', 'Loading the gate\'s history (cached in this browser after the first visit)…'));
  const { events } = await loadHistory(pub, cfg);
  const mine = events.filter((e) => e.m === String(mandateId) && e.acct === account.toLowerCase());
  $('aChart').replaceChildren();
  mountWindowChart($('aChart'), { size: 'standard', name, table: true, uid: 'a', tcp: true }).update(toSteps(mine));
}

function note(text) { const p = $('aNote'); p.hidden = false; p.textContent = text; return p; }
function checkRow(c) {
  const d = el('div', `check ${c.status}`), b = el('div');
  d.append(el('span', 'm', MARK[c.status]));
  b.append(el('strong', '', /^\w+\./.test(c.label) ? c.label : c.label[0].toUpperCase() + c.label.slice(1)), el('small', '', c.reason));
  d.append(b); return d;
}
