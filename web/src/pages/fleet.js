import cfg from 'virtual:throttle-config';
import '../shell.js';
import { startChart } from '../chart.js';
import { startPanels } from '../panels.js';
import { pub } from '../rpc.js';
import { el } from '../ui.js';
import { usd } from '../wchart.js';

const $ = (id) => document.getElementById(id);
const NAMES = { 1: `mandate-1.${cfg.parent}`, 2: 'Mandate 2 (accepts mandate 1\'s record)', 3: 'Mandate 3 (router pool)', 4: 'Mandate 4 (playground)' };
const sel = $('msel');
sel.replaceChildren(...cfg.mandateIds.map((id) => Object.assign(el('option', '', NAMES[id] ?? `Mandate ${id}`), { value: id })));
const fromHash = new URLSearchParams(location.search).get('mandate');
if (cfg.mandateIds.includes(fromHash)) sel.value = fromHash;

let stop;
function open(id) {
  stop?.();
  $('chart-h').textContent = NAMES[id] ?? `Mandate ${id}`;
  const accounts = id === cfg.play?.mandateId ? { playground: cfg.play.account } : cfg.accounts;
  stop = startChart(pub, cfg, { mandateId: id, accounts, canvas: $('wchart'), status: $('cstatus'), seats: $('cseats'), onMandate(m, K) {
    const kv = (k, v) => { const d = el('div'); d.append(el('b', '', v), k); return d; };
    $('mkv').replaceChildren(kv('budget per epoch, tUSD', usd(m.budget, 0)), kv('floor, tUSD', usd(m.floor, 0)), kv('ceiling, tUSD', usd(m.ceiling, 0)), kv('epoch, s', String(m.epoch)), kv('strikes to suspend', String(m.strikesMax)));
    $('mcap').style.width = `${Math.min(100, (Number(m.capacityUsed) / Number(K)) * 100)}%`;
    $('mcapT').textContent = `${usd(m.capacityUsed, 0)} of ${usd(K, 0)} tUSD (K = budget × 10,000 / max impact)`;
  } });
}
sel.onchange = () => { history.replaceState(null, '', `?mandate=${sel.value}${location.hash}`); open(sel.value); };
open(sel.value);
startPanels(pub, cfg);
