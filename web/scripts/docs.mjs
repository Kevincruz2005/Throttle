// Docs pages, generated from README.md at build time (vite.config.js runs this), so the README stays the one source.
// Each page lists the README sections it shows; links are rewritten: repo paths to GitHub, README anchors to the docs page holding them.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Marked } from 'marked';

const ROOT = new URL('../../', import.meta.url), OUT = new URL('../docs/', import.meta.url);
const REPO = 'https://github.com/Kevincruz2005/Throttle/blob/main/', SITE = 'https://throttle-ruddy.vercel.app';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const slugify = (t) => t.toLowerCase().replace(/<[^>]+>|`/g, '').replace(/[^\w\s-]/g, '').trim().replace(/\s/g, '-'); // GitHub's heading ids

export const DOCS = [
  { slug: '', title: 'Overview', group: 'Start', from: ['(intro)', 'How it fits together'] },
  { slug: 'judges', title: 'For judges', group: 'Start', from: ['For judges: check every claim in one command', 'Try it in your browser', 'Try it in Claude'] },
  { slug: 'uniswap', title: 'Uniswap v4', group: 'Sponsors', h1: 'Throttle × Uniswap v4', from: ['Uniswap v4', 'Router pool: congestion fee vs a static fee (`contracts/test/experiments/CongestionFee.t.sol`)'],
    lead: 'Every agent trade is a Uniswap v4 swap. A hook on the pool tells the gate when the market, not the agent, is at fault, and a second hook prices congestion on the router pool.',
    live: ['Send a slipped trade on the landing page: the gate refunds it as the market\'s fault.', '/#play', 'Then see the router pool\'s live congestion price.', '/fleet/#router'],
    proofs: /TWAP|SPOT_DEVIATES|SwapPriced|router pool|swap filled through the gate|Over-window/, feedback: true },
  { slug: 'ens', title: 'ENS', group: 'Sponsors', h1: 'Throttle × ENS', from: ['ENS'],
    lead: 'Every agent\'s ENS name answers live from the gate, so anyone who knows the name can read what the agent may trade, find its MCP endpoint and check its ERC-8004 reputation.',
    live: ['Look up steady.throttle-kevin.eth: every record is checked against the chain.', '/agents/?name=steady.throttle-kevin.eth', 'top.throttle-kevin.eth always answers as the best agent.', '/agents/?name=top.throttle-kevin.eth'],
    proofs: /ENS|top\.throttle|primary name|ERC-8004|ThrottleAttestor|policy|steward|Subnames|MCP endpoint/ },
  { slug: 'bloxchain', title: 'Bloxchain', group: 'Sponsors', h1: 'Throttle × Bloxchain', from: ['Bloxchain Protocol', 'A fully compromised LLM agent (`agent/redteam-measure.fork.test.js`)'],
    lead: 'Each agent trades from its own Bloxchain account, where its key may only call the gate. Larger trades wait for the owner, and admin changes wait behind a 24-hour time lock.',
    live: ['Each playground trade is an agent-signed meta-transaction through its Bloxchain account.', '/#play', 'The owner console approves or cancels held trades.', '/console/'],
    proofs: /Bloxchain|key|held|cancels|time lock|approve|transfer|ceiling/i, feedback: true },
  { slug: 'proofs', title: 'Live proofs', group: 'Proof', from: ['Live proofs on Sepolia'] },
  { slug: 'experiments', title: 'Experiments', group: 'Proof', from: ['Evidence: adaptive window vs a fixed cap', 'A fully compromised LLM agent (`agent/redteam-measure.fork.test.js`)', 'Fault attribution (`contracts/test/experiments/Attribution.t.sol`)', 'Router pool: congestion fee vs a static fee (`contracts/test/experiments/CongestionFee.t.sol`)'] },
  { slug: 'tests', title: 'Tests', group: 'Proof', from: ['Tests'] },
  { slug: 'gas', title: 'Gas', group: 'Proof', from: ['Gas'] },
  { slug: 'limits', title: 'Limits', group: 'Proof', from: ['Limits'] },
  { slug: 'run', title: 'Run it', group: 'Reference', from: ['Run it', 'What is new and what is reused', 'Feedback', 'License'] },
];

/** README → { '(intro)': md, '<heading text>': md body (up to the next heading of any level) }, plus every heading's anchor. */
function sections(md) {
  const out = { '(intro)': [] }, anchors = [];
  let cur = '(intro)';
  for (const line of md.split('\n')) {
    const h = /^(#{1,4}) (.+)$/.exec(line);
    if (h && h[1].length >= 2) { cur = h[2].trim(); out[cur] = []; anchors.push(cur); continue; }
    if (h) continue; // the README's own title
    out[cur].push(line);
  }
  return { body: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join('\n').trim()])), anchors };
}

export function buildDocs() {
  const readme = readFileSync(new URL('README.md', ROOT), 'utf8'), { body, anchors } = sections(readme);
  for (const p of DOCS) for (const s of p.from) if (!(s in body)) throw new Error(`docs: README has no section "${s}" (page ${p.slug || 'overview'})`);
  const same = (p, s) => p.from.length === 1 && s === p.title; // the page title already names its only section
  const where = {}; // README anchor -> docs URL
  for (const p of DOCS) for (const s of p.from) if (s !== '(intro)') where[slugify(s)] ??= `/docs/${p.slug ? `${p.slug}/` : ''}${same(p, s) ? '' : `#${slugify(s)}`}`;
  const link = (href) => {
    if (href.startsWith('#')) return where[href.slice(1)] ?? `${REPO}README.md${href}`;
    if (href.startsWith(SITE)) return href.slice(SITE.length) || '/';
    if (/^[a-z]+:/i.test(href)) return href;
    return REPO + href.replace(/^\.\//, '');
  };
  const marked = new Marked({ gfm: true });
  marked.use({
    walkTokens(t) { if (t.type === 'link') t.href = link(t.href); },
    renderer: {
      html: ({ text }) => esc(text), // the README is ours, but nothing in it is meant to be raw HTML
      heading({ tokens, depth }) { const text = this.parser.parseInline(tokens); return `<h${depth} id="${slugify(text)}">${text}</h${depth}>\n`; },
      code: ({ text }) => `<div class="code block"><pre><code>${esc(text)}</code></pre><button class="small" type="button" data-copy="${esc(text)}">Copy</button></div>\n`,
      image: ({ href, text }) => { const art = /^web\/art\/([\w-]+)\.svg$/.exec(href); return art ? `<span class="inline-svg doc-art"><!--svg:${art[1]}--></span>` : `<img src="${esc(link(href).replace('/blob/', '/raw/'))}" alt="${esc(text)}">`; },
      link({ href, tokens }) { const text = this.parser.parseInline(tokens), ext = /^https?:/.test(href); return `<a href="${esc(href)}"${ext ? ' target="_blank" rel="noopener"' : ''}>${text}</a>`; },
    },
  });
  const render = (md) => marked.parse(md).replace(/<table>/g, '<div class="table"><table>').replace(/<\/table>/g, '</table></div>');
  const proofRows = body['Live proofs on Sepolia'].split('\n').filter((l) => /^\| [^-|]/.test(l) && !/^\| What \|/.test(l));

  rmSync(OUT, { recursive: true, force: true });
  const groups = [...new Set(DOCS.map((p) => p.group))], url = (p) => `/docs/${p.slug ? `${p.slug}/` : ''}`;
  const pages = [];
  DOCS.forEach((p, i) => {
    let md = p.from.map((s) => (s === '(intro)' || same(p, s) ? body[s] : `## ${s}\n\n${body[s]}`)).join('\n\n');
    if (p.slug === '') md = md.replace(/^> \*\*What it does, in numbers\.\*\*/m, '> **In numbers.**');
    if (p.proofs) {
      const rows = proofRows.filter((r) => p.proofs.test(r.split('|')[1]));
      if (rows.length) md += `\n\n## Transactions on Sepolia\n\n| What | Transaction |\n|---|---|\n${rows.join('\n')}`;
    }
    if (p.feedback) md += '\n\n## Feedback\n\nBuilder feedback, including what fought back: [FEEDBACK.md](FEEDBACK.md).';
    const html = render(md), toc = [...html.matchAll(/<h2 id="([^"]+)">(.*?)<\/h2>/g)];
    const side = groups.map((g) => `<p class="side-g">${g}</p><ul>${DOCS.filter((d) => d.group === g).map((d) => `<li><a href="${url(d)}"${d === p ? ' aria-current="page"' : ''}>${d.title}</a></li>`).join('')}</ul>`).join('');
    const prev = DOCS[i - 1], next = DOCS[i + 1];
    const live = p.live ? `<div class="callout try"><strong>Try it live.</strong> ${esc(p.live[0])} <a href="${p.live[1]}">Open it</a>. ${esc(p.live[2])} <a href="${p.live[3]}">Open it</a>.</div>` : '';
    const page = `<!doctype html>
<html lang="en">
<head>
  <!--shell:head-->
  <title>${esc(p.h1 ?? p.title)}: Throttle docs</title>
  <meta name="description" content="${esc(p.lead ?? 'Throttle documentation: spending limits AI agents have to earn, enforced on Ethereum Sepolia.')}">
  <link rel="stylesheet" href="/src/style.css">
</head>
<body>
<!--shell:nav-->
<main id="main" class="wrap docs">
  <nav class="side" aria-label="Documentation">${side}</nav>
  <article class="doc">
    <h1>${esc(p.h1 ?? (p.slug ? p.title : 'Throttle'))}</h1>
    ${p.lead ? `<p class="lead">${esc(p.lead)}</p>` : ''}
    ${live}
    ${html}
    <nav class="pager" aria-label="Pages">${prev ? `<a href="${url(prev)}"><small>Previous</small>${prev.title}</a>` : '<span></span>'}${next ? `<a class="next" href="${url(next)}"><small>Next</small>${next.title}</a>` : ''}</nav>
    <p class="muted edit">This page is generated from the README. <a href="${REPO}README.md">Edit on GitHub</a></p>
  </article>
  <aside class="toc" aria-label="On this page">${toc.length > 1 ? `<p class="side-g">On this page</p><ul>${toc.map(([, id, t]) => `<li><a href="#${id}">${t}</a></li>`).join('')}</ul>` : ''}</aside>
</main>
<!--shell:footer-->
<script type="module" src="/src/pages/docs.js"></script>
</body>
</html>
`;
    const dir = new URL(p.slug ? `${p.slug}/` : '', OUT);
    mkdirSync(dir, { recursive: true });
    writeFileSync(new URL('index.html', dir), page);
    pages.push(`docs/${p.slug ? `${p.slug}/` : ''}index.html`);
  });
  return pages;
}
