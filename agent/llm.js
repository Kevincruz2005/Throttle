// The `llm` strategy: asks an OpenAI-compatible chat endpoint for one action per call. It sees only public feed text and
// this seat's own public numbers. Any failure pauses the agent for the tick; it never falls back to a trade.
import { parseUnits } from 'viem';
import { roll } from './precheck.js';

const SYSTEM = `You manage a small testnet portfolio of two tokens, tUSD and tWETH. Your goal is to keep roughly 50/50 value between tUSD and tWETH using small trades. You are given the latest market feed and your own balances and limits.
Reply with strict JSON only, no other text: {"action":"hold"|"swap","sell":"tUSD"|"tWETH","amount":"<decimal token units>","reason":"<short>"}
Use "hold" when no trade is needed (sell and amount may then be omitted).`;

const fmt = (v, d) => { const s = v.toString().padStart(d + 1, '0'); return `${s.slice(0, -d)}.${s.slice(-d)}`.replace(/\.?0+$/, '') || '0'; };

/** Extract the first JSON object from model text (strips think tags and code fences). */
export function parseReply(text) {
  const t = String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('no JSON object in reply');
  return JSON.parse(t.slice(a, b + 1));
}

export function createLlm({ env = process.env, fetchFn = (...a) => fetch(...a), now = Date.now } = {}) {
  const timeoutMs = Number(env.LLM_TIMEOUT_MS ?? 45000), minMs = Number(env.LLM_MIN_INTERVAL_SEC ?? 10) * 1000;
  let last = -Infinity;
  /** state: readState snapshot; returns {zeroForOne, amountIn, reason} for a swap, else null (hold / paused / throttled). */
  return async function propose(state, feedText, opts = {}) {
    const log = opts.log ?? (() => {});
    if (now() - last < minMs) return log({ llm: 'throttled' }), null;
    last = now();
    const { W, used } = roll(state), { b0, b1 } = state.balances, m = state.mandate;
    const user = `${feedText}\n\nYour seat: window W=${fmt(W, 6)} tUSD, used=${fmt(used, 6)} tUSD, floor=${fmt(m.floor, 6)}, ceiling=${fmt(m.ceiling, 6)} (tUSD).\nBalances: ${fmt(b0, 6)} tUSD, ${fmt(b1, 18)} tWETH.`;
    const t0 = now();
    let content;
    try {
      const res = await fetchFn(`${env.LLM_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.LLM_API_KEY}` },
        body: JSON.stringify({ model: env.LLM_MODEL, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      content = (await res.json()).choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new Error('no message content');
    } catch (e) {
      return log({ paused: e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timeout' : e.message, latencyMs: now() - t0 }), null;
    }
    const latencyMs = now() - t0;
    try {
      const r = parseReply(content);
      if (r.action === 'hold') return log({ llm: 'hold', reason: r.reason, latencyMs }), null;
      if (r.action !== 'swap' || !['tUSD', 'tWETH'].includes(r.sell)) throw new Error('bad action/sell');
      const amt = String(r.amount).trim();
      if (!/^\d+(\.\d+)?$/.test(amt)) throw new Error(`bad amount "${amt}"`);
      const zeroForOne = r.sell === 'tUSD';
      const amountIn = parseUnits(amt, zeroForOne ? 6 : 18);
      if (amountIn <= 0n) throw new Error('amount <= 0');
      if (amountIn > (zeroForOne ? b0 : b1)) throw new Error('amount exceeds balance');
      log({ llm: 'swap', sell: r.sell, amount: amt, reason: r.reason, latencyMs });
      return { zeroForOne, amountIn, reason: r.reason };
    } catch (e) {
      return log({ llm: 'hold', parseError: e.message, raw: content.slice(0, 200), latencyMs }), null;
    }
  };
}
