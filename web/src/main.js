import cfg from 'virtual:throttle-config';
import { makePublicClient } from './chain.js';
import { startChart } from './chart.js';
import { verify } from './verify.js';
import { createWallet } from './wallet.js';
import { startOwner } from './owner.js';
import { startLauncher } from './launcher.js';
import { startReplay } from './replay.js';
import { startPanels } from './panels.js';
import { startPlayground } from './playground.js';
import { $, el } from './ui.js';

const RPC = import.meta.env.VITE_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com';
const pub = makePublicClient(RPC);
const MARK = { pass: '✓', fail: '✗', warn: '⚠', na: '–' };

// ?name=<ens> (the agents' ENS web endpoint) opens the verifier on that name and runs it
const asked = new URLSearchParams(location.search).get('name');
$('vname').value = asked || `${cfg.labels[0]}.${cfg.parent}`;
$('vform').addEventListener('submit', async (e) => {
  e.preventDefault();
  const out = $('vout');
  out.replaceChildren(el('p', 'muted', 'Resolving…'));
  let r;
  try { r = await verify($('vname').value, { pub, cfg, base: import.meta.env.BASE_URL, agentId: $('vid').value.trim() || undefined }); }
  catch (err) { out.replaceChildren(el('div', 'banner no', `error: ${err.shortMessage ?? err.message}`)); return; }
  const dl = el('dl');
  const row = (k, v) => { dl.append(el('dt', '', k), el('dd', '', v ?? '(none)')); };
  row('resolver', r.resolver); row('addr', r.addr);
  if (r.rawContext) row('agent-context', r.rawContext);
  for (const [k, v] of Object.entries(r.keys)) row(k, v);
  out.replaceChildren(el('div', `banner ${r.banner.ok ? 'ok' : 'no'}`, r.banner.text), ...r.checks.map((c) => {
    const d = el('div', `check ${c.status}`); const m = el('span', 'm', MARK[c.status]);
    const b = el('div'); b.append(el('strong', '', c.label), el('small', '', c.reason)); d.append(m, b); return d;
  }), dl);
});

if (asked) $('vform').requestSubmit();

startPlayground(pub, cfg);

startChart(pub, cfg, { canvas: $('wchart'), status: $('cstatus'), seats: $('cseats') });

const wallet = createWallet(pub, cfg);
startOwner(pub, cfg, wallet);
startLauncher(pub, cfg, wallet);

startReplay(pub, cfg).catch((e) => { $('rstatus').textContent = `replay failed: ${e.shortMessage ?? e.message}`; });
startPanels(pub, cfg);
