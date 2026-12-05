// Small DOM helpers shared by the owner console and the launcher.
import { explainError } from '@bloxchain/sdk';

export const $ = (id) => document.getElementById(id);
export const el = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls ?? '', textContent: text ?? '' });
export const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
export const EXPLORER = 'https://sepolia.etherscan.io/tx/';
export const txLink = (hash) => Object.assign(el('a', 'tx', `${hash.slice(0, 10)}…${hash.slice(-6)}`), { href: EXPLORER + hash, target: '_blank', rel: 'noopener' });
/** Seat status word (gate.seatOf) and its tag: never colour alone, always the word. */
export const statusOf = (s) => (!s.active ? 'unenrolled' : s.suspended ? (s.W === 0n ? 'paused' : 'suspended') : 'active');
export const tagFor = (status) => el('span', `tag ${status}`, status[0].toUpperCase() + status.slice(1));
export const tagEl = (s) => tagFor(statusOf(s));
export const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Decoded Bloxchain / contract error name when the SDK knows it, else the wallet or viem message. */
export const errText = (e) => {
  const name = explainError(e)?.errorName;
  return name && name !== 'Unknown' ? `${name} (${e.shortMessage ?? e.message})` : (e.shortMessage ?? e.message ?? String(e));
};

/** One result line: tx link, gas, Bloxchain status, decoded error. r = { hash, gasUsed, txStatus?, error? }. */
export function resultLine(r) {
  const d = el('span', 'res');
  if (r.hash) d.append(txLink(r.hash));
  if (r.gasUsed != null) d.append(` gas ${r.gasUsed}`);
  if (r.txStatus) d.append(` · Bloxchain ${r.txStatus}`);
  if (r.error) d.append(` · ${r.error}`);
  return d;
}

/** Activity log: run(label, fn) shows a pending row, then the returned result or the thrown error. */
export function activityLog(box) {
  return async function run(label, work) {
    const row = el('div', 'act pending'); row.append(el('strong', '', label), ' …');
    box.prepend(row);
    try {
      const r = await work();
      const bad = r && (r.receiptStatus === 'reverted' || (r.txStatus && r.txStatus !== 'COMPLETED'));
      row.className = `act ${bad ? 'fail' : 'ok'}`;
      row.replaceChildren(el('strong', '', label), ' ', r ? resultLine(r) : '');
      return r;
    } catch (e) {
      row.className = 'act fail';
      row.replaceChildren(el('strong', '', label), ' failed: ', e.hash ? resultLine({ hash: e.hash }) : '', ` ${errText(e)}`);
      throw e;
    }
  };
}
