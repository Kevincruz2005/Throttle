// "Ask before you trade": the discovery and MCP calls an outside AI makes, run live in the page.
// ENS name → its agent-endpoint[mcp] record → that server's status and quote tools. Nothing here is scripted.
import { getEnsText } from 'viem/actions';
import { REASON_WORDS, usd } from './wchart.js';

const SITE = 'https://throttle-ruddy.vercel.app'; // the canonical host; the page also calls its own origin
const MARKET = new Set(['SPOT_DEVIATES', 'IMPACT_EXCEEDED', 'MIN_OUT']);
const eth = (v) => (Number(v) / 1e18).toPrecision(3);

/** One MCP tools/call over Streamable HTTP (the hosted server answers JSON or a single SSE event). */
async function callTool(url, name, args) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } }) });
  if (!r.ok) throw new Error(`the MCP server answered HTTP ${r.status}`);
  const line = (await r.text()).split('\n').map((l) => l.replace(/^data: /, '')).find((l) => l.startsWith('{'));
  const j = JSON.parse(line ?? '{}');
  if (j.error || !j.result) throw new Error(j.error?.message ?? 'no result from the MCP server');
  const text = j.result.content.map((c) => c.text ?? '').join('');
  let json = null;
  try { json = JSON.parse(text); } catch { /* a plain-text answer, such as "no agent-context record" */ }
  return { isError: Boolean(j.result.isError) || !json, text, json };
}

export function startAsk(pub, cfg) {
  const $ = (id) => document.getElementById(id);
  if (!$('askForm')) return;
  const steps = Object.fromEntries([...document.querySelectorAll('#askSteps li')].map((li) => [li.dataset.s, li]));
  const base = Object.fromEntries(Object.entries(steps).map(([k, li]) => [k, li.querySelector('.det').innerHTML]));
  const mark = (s, state, det) => { steps[s].className = state; if (det != null) steps[s].querySelector('.det').replaceChildren(...[det].flat()); };
  const code = (t) => Object.assign(document.createElement('code'), { textContent: t });
  const verdict = (text, cls = '') => { const v = $('askVerdict'); v.className = `result ${cls}`; v.textContent = text; };
  const zeroForOne = BigInt(cfg.tokens.tUSD) < BigInt(cfg.tokens.tWETH); // tUSD in

  $('askForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const name = $('askName').value, amt = Number($('askAmt').value), btn = $('askForm').querySelector('button');
    if (!(amt > 0 && amt <= 1e6)) return verdict('Enter an amount between 1 and 1,000,000 tUSD.', 'af');
    const amountIn = String(Math.round(amt * 1e6));
    btn.disabled = true; $('askRaw').hidden = true; $('askMeta').textContent = '';
    for (const k of Object.keys(steps)) { steps[k].className = ''; steps[k].querySelector('.det').innerHTML = base[k]; }
    try {
      mark('name', 'on', [code(name)]);
      mark('find', 'wait', 'Reading its ENS record agent-endpoint[mcp] on Sepolia…');
      verdict('Looking the name up on ENS…');
      const url = await getEnsText(pub, { name, key: 'agent-endpoint[mcp]', universalResolverAddress: cfg.universalResolver }).catch(() => null);
      if (!url) {
        mark('find', 'af', ['No ', code('agent-endpoint[mcp]'), ' record: there is no server to ask.']);
        return verdict(`No Throttle agent answers at ${name}. Its ENS name publishes no MCP endpoint, so an AI has nothing to ask: treat it as an unvetted counterparty.`, 'af');
      }
      const origin = new URL(url).origin;
      if (origin !== location.origin && origin !== SITE) { // never send requests to a host the ENS record names but this site doesn't run
        mark('find', 'on', ['Found ', code(url)]);
        return verdict(`Its endpoint is on another site (${origin}); this page only calls Throttle's own server.`, 'af');
      }
      mark('find', 'on', ['Found ', code(url)]);
      // a preview deployment serves the same /mcp code on its own host; the browser can only call same-origin there
      const target = origin === SITE && location.hostname.endsWith('.vercel.app') ? `${location.origin}/mcp` : url;
      mark('ask', 'wait', ['Calling ', code('status'), '…']);
      verdict('Asking the MCP server…');
      const st = await callTool(target, 'status', { ens: name });
      if (st.isError) {
        mark('ask', 'af', [code('status'), ` answered: ${st.text}`]);
        return verdict(`No Throttle agent answers at ${name}. The server says: ${st.text}.`, 'af');
      }
      mark('ask', 'wait', [code('status'), ' read; calling ', code('quote'), '…']);
      const q = await callTool(target, 'quote', { mandate: String(st.json.mandateId), zeroForOne, amountIn, agent: name });
      if (q.isError) throw new Error(q.text);
      mark('ask', 'on', ['Called ', code('status'), ' and ', code('quote'), '.']);
      const fc = st.json.fromChain, g = q.json.gate, reason = g.reason;
      if (g.accepts) verdict(`Yes. ${amt} tUSD fits: it may trade ${usd(fc.available)} tUSD more this epoch. You'd get about ${eth(q.json.expectedOut)} tWETH, at least ${eth(q.json.minOut)} after 0.5% slippage.`);
      else if (reason === 'OVER_WINDOW') verdict(`No. The gate would refuse it: larger than its window (${usd(fc.available)} tUSD left this epoch). That's the agent's own fault, so its window would halve.`, 'af');
      else if (reason === 'SUSPENDED' || fc.suspended) verdict('No. The agent is suspended; only its mandate\'s owner can reinstate it.', 'af');
      else if (MARKET.has(reason)) verdict(`No. The gate would refuse it: ${REASON_WORDS[reason]}. That's the market's fault, so the input is refunded and the agent takes no strike.`, 'mf');
      else verdict(`No. The gate would refuse it: ${REASON_WORDS[reason] ?? reason}.`, 'af');
      $('askMeta').textContent = `From status and quote, read at block ${Number(fc.block.number).toLocaleString()}.`;
      $('askRawPre').textContent = JSON.stringify({ endpoint: url, status: st.json, quote: q.json }, null, 2);
      $('askRaw').hidden = false;
    } catch (e) {
      for (const k of ['find', 'ask']) if (steps[k].className === 'wait') steps[k].className = 'af';
      verdict(`Couldn't reach Sepolia or the MCP server: ${e.shortMessage ?? e.message}. Press Ask again.`, 'af');
    } finally {
      btn.disabled = false;
    }
  });
}
