// Hero gate: steady's real trades on Sepolia replayed one by one at a gate whose opening is its window W.
// Tokens are drawn on the same scale as the opening, so a trade larger than the window visibly can't fit.
import { usd } from './wchart.js';

const OUTCOME = { clean: 'clean, it filled', agent: "the agent's fault, refused and halved", market: "the market's fault, refunded with no strike", susp: 'suspended', change: 'the window adjusted' };
const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// The trade's size in tUSD (6 decimals). A fill's tUSD side is whichever of in/out it is, always the smaller raw integer next to
// 18-decimal tWETH; a refusal only records amountIn, which is tWETH when it is that large.
// shortcut: infers the input token from magnitudes, fine for this pool's price; read the swap direction if more tokens are added.
export const tusdOf = (s) => (s.amountOut != null ? String([BigInt(s.amountIn), BigInt(s.amountOut)].reduce((a, b) => (a < b ? a : b)))
  : s.amountIn != null && BigInt(s.amountIn) < 10n ** 12n ? s.amountIn : null);

export function mountGate(box, data) {
  const steps = data.steps.filter((s) => s.kind !== 'change' || s.W !== s.before);
  if (!box || !steps.length) return;
  const n = data.steps.filter((s) => s.amountIn).length;
  const max = Math.max(Number(data.start), ...steps.map((s) => Math.max(Number(s.W), Number(s.before), Number(tusdOf(s) ?? 0))));
  const k = 128 / max, px = (v) => Number(v) * k;
  box.setAttribute('aria-label', `steady's ${n} real trades on Sepolia, replayed at the gate. The opening is its window, now ${usd(steps.at(-1).W)} tUSD.`);
  box.innerHTML = `<svg viewBox="0 25 440 160" aria-hidden="true">
    <line class="g-track" x1="10" y1="105" x2="430" y2="105"/>
    <g class="g-jaw"><rect x="250" y="-20" width="26" height="125" rx="7"/></g>
    <g class="g-jaw"><rect x="250" y="105" width="26" height="125" rx="7"/></g>
    <g class="g-tok"><circle cx="0" cy="105" r="10"/></g>
  </svg><figcaption><span class="g-now">Loading steady's trades…</span><span class="g-sub">steady's real trades on Sepolia, replayed. The gap is its window.</span></figcaption>`;
  const [top, bot] = box.querySelectorAll('.g-jaw'), tok = box.querySelector('.g-tok'), dot = tok.firstElementChild, now = box.querySelector('.g-now');
  const anim = (el, to, ms, easing = 'cubic-bezier(.2,.7,.2,1)') => el.animate([{ transform: el.dataset.t ?? 'none' }, { transform: (el.dataset.t = to) }], { duration: ms, easing, fill: 'forwards' }).finished;
  const gap = (W, ms) => Promise.all([anim(top, `translateY(${-px(W) / 2}px)`, ms), anim(bot, `translateY(${px(W) / 2}px)`, ms)]);
  const outcome = (s) => {
    if (s.kind === 'agent' && Number(s.W) >= Number(s.before)) return "the agent's fault, refused; the floor holds the window";
    // the fast path refuses anything over the window, so a larger fill went through the owner-approved held lane
    if (s.kind === 'clean' && Number(tusdOf(s) ?? 0) > Number(s.before)) return 'over its window, so held and approved by the owner';
    if (s.kind === 'clean' && Number(s.W) < Number(s.before)) return "clean, it filled after the idle epochs' decay";
    return OUTCOME[s.kind];
  };
  const say = (s, i, done) => { const v = tusdOf(s); now.textContent = `Trade ${i} of ${n}${v ? `: ${usd(v)} tUSD` : ''}${done ? `, ${outcome(s)}. Window ${usd(s.before)} → ${usd(s.W)}` : ''}`; };

  if (reduce()) { gap(steps.at(-1).W, 0); tok.style.display = 'none'; now.textContent = `Window now ${usd(steps.at(-1).W)} tUSD after ${n} trades.`; return; }
  let visible = false;
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; }).observe(box);
  const ready = async () => { while (!visible || document.hidden) await wait(400); };

  (async () => {
    for (;;) {
      await gap(data.start, 600); tok.style.opacity = 0; let i = 0;
      for (const s of steps) {
        await ready();
        if (!s.amountIn) { now.textContent = `Between trades: ${s.phase === 'decay' ? 'idle decay' : OUTCOME[s.kind]}, ${usd(s.before)} → ${usd(s.W)} tUSD`; await gap(s.W, 700); await wait(700); continue; }
        const v = tusdOf(s), r = Math.max(5, (v ? px(v) : px(s.before) * 1.2) / 2), hit = 250 - r;
        tok.getAnimations().forEach((a) => a.cancel()); dot.setAttribute('r', r); tok.setAttribute('class', 'g-tok'); tok.style.opacity = 1; i++;
        tok.dataset.t = `translateX(${-r - 4}px)`; say(s, i, false);
        await anim(tok, `translateX(${hit}px)`, 900, 'cubic-bezier(.4,0,.6,1)');
        say(s, i, true);
        const held = s.kind === 'clean' && Number(v ?? 0) > Number(s.before);
        if (held) await gap(Number(v) * 1.08, 450); // the owner's approval lets it through; the window itself is unchanged
        if (s.kind === 'clean') await Promise.all([anim(tok, `translateX(${450 + r}px)`, 700, 'cubic-bezier(.4,0,1,1)'), gap(s.W, held ? 900 : 700)]);
        else {
          tok.setAttribute('class', `g-tok ${s.kind === 'market' ? 'mf' : 'af'}`);
          await Promise.all([anim(tok, `translateX(${hit - 70}px)`, 650), gap(s.W, 650)]);
          await tok.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 400, fill: 'forwards' }).finished;
        }
        await wait(900);
      }
      await wait(2600);
    }
  })();
}
