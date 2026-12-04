// Relayer outbox: an intent is persisted before anything is signed, so a crash at any point leaves a row
// that can be reconciled from the chain instead of a guess. One in-flight intent per account.
//
//   queued --agent signs--> signed --relayer signs raw tx, stores hash--> sent --receipt/chain--> done | failed
//   queued with a passed deadline --> expired (never broadcast: the gate would count it as an agent fault)
//
// Why retries cannot double-execute: a Bloxchain meta-tx nonce is per signer, strictly sequential and
// consumed before the call runs (EngineBlox.sol:1804,1849). A row is only re-broadcast with the SAME
// signature, and only while the signer's on-chain nonce has not moved past it.
import { DatabaseSync } from 'node:sqlite';
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, parseEventLogs, toBytes, toFunctionSelector } from 'viem';
import { txIdFromReceipt } from '@bloxchain/sdk';
import { requestAndApproveData, SEND_GAS } from './bloxchain.js';

const FINAL = ['done', 'failed', 'expired'];
const DEADLINE_MARGIN = 30n; // s: the gate checks the deadline at inclusion, not at send
const nonceAbi = parseAbi(['function getSignerNonce(address) view returns (uint256)']);
const gateEvents = parseAbi([
  'event Filled(uint256 indexed mandateId, address indexed account, uint256 amountIn, uint256 amountOut, uint16 impactBps, uint256 credited)',
  'event Refused(uint256 indexed mandateId, address indexed account, uint8 reason, uint8 fault, uint256 amountIn)',
]);
const bloxTxId = (receipt, address) => { try { return String(txIdFromReceipt(receipt, { address })); } catch { return null; } };
const toJson = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? { $n: x.toString() } : x));
const fromJson = (s) => JSON.parse(s, (_, x) => (x && typeof x === 'object' && '$n' in x ? BigInt(x.$n) : x));

export function openOutbox(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS intents (
      id INTEGER PRIMARY KEY, idem_key TEXT NOT NULL UNIQUE, mandate_id TEXT NOT NULL, account TEXT NOT NULL,
      payload_json TEXT NOT NULL, policy_version TEXT NOT NULL, status TEXT NOT NULL,
      tx_hash TEXT, blox_tx_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  return db;
}

/** keccak(mandateId, zeroForOne, amountIn, minOut, deadline): a retried intent keeps its deadline, so it hashes the same. */
export const intentHash = (i) =>
  keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'uint64' }],
    [BigInt(i.mandateId), i.zeroForOne, BigInt(i.amountIn), BigInt(i.minOut), BigInt(i.deadline)]));

export const idemKey = (account, iHash, policyVersion) =>
  keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }, { type: 'bytes32' }], [account, iHash, policyVersion]));

export const swapAbi = parseAbi(['function swap(uint256 id, bool zeroForOne, uint128 amountIn, uint128 minOut, uint64 deadline) returns (bool, uint256)']);
/** The call the agent signs for an intent: gate.swap through its account (operation type registered as SWAP). */
export const swapCall = (gate, i) => ({
  target: gate, selector: toFunctionSelector(swapAbi[0]), operationType: keccak256(toBytes('SWAP')), gasLimit: 3_000_000n,
  params: `0x${encodeFunctionData({ abi: swapAbi, functionName: 'swap', args: [BigInt(i.mandateId), i.zeroForOne, BigInt(i.amountIn), BigInt(i.minOut), BigInt(i.deadline)] }).slice(10)}`,
});

/** Policy version: the mandate's configuration (not its live usage), so a config change re-keys every intent. */
export const policyOf = (m) => keccak256(toBytes(JSON.stringify({ ...m, capacityUsed: undefined }, (_, v) => (typeof v === 'bigint' ? String(v) : v))));

/** Persist an intent. A duplicate (same idem key) returns the existing row with fresh = false.
 *  `signed`: an externally signed meta-tx (MCP / external agent): the row starts at 'signed', so drain never calls sign() for it. */
export function enqueue(db, intent, policyVersion, signed) {
  const key = idemKey(intent.account, intentHash(intent), policyVersion);
  const now = Date.now();
  const r = db.prepare(`INSERT OR IGNORE INTO intents (idem_key, mandate_id, account, payload_json, policy_version, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(key, String(intent.mandateId), intent.account, toJson(signed ? { intent, signed } : { intent }), policyVersion, signed ? 'signed' : 'queued', now, now);
  return { row: rowBy(db, key), fresh: r.changes === 1 };
}

const rowBy = (db, key) => parse(db.prepare('SELECT * FROM intents WHERE idem_key = ?').get(key));
const parse = (r) => r && { ...r, payload: fromJson(r.payload_json) };
export const rows = (db) => db.prepare('SELECT * FROM intents ORDER BY id').all().map(parse);

function update(db, row, fields) {
  const payload = { ...row.payload, ...fields.payload };
  db.prepare(`UPDATE intents SET status = ?, tx_hash = ?, blox_tx_id = ?, payload_json = ?, updated_at = ? WHERE id = ?`)
    .run(fields.status ?? row.status, fields.tx_hash ?? row.tx_hash, fields.blox_tx_id ?? row.blox_tx_id, toJson(payload), Date.now(), row.id);
  return parse(db.prepare('SELECT * FROM intents WHERE id = ?').get(row.id));
}

/**
 * Drive every open intent until it is final, one in flight per account.
 * relayer: { publicClient, walletClient, address }. sign(intent) -> signed meta-tx: called on the AGENT side
 * (the relayer never holds agent keys). gasBudget: stop once receipts used this much. killed(): kill switch.
 * hooks.afterSend(row): test seam to simulate a crash between broadcast and receipt.
 */
export async function drain(db, { relayer, sign, gasBudget = 2n ** 64n, killed = () => false, receiptTimeoutMs = 120_000, hooks = {} }) {
  const { publicClient: pub, walletClient } = relayer;
  let gasUsed = 0n;
  let lock = Promise.resolve(); // relayer EOA nonces are assigned one raw tx at a time
  const serial = (fn) => (lock = lock.then(fn, fn));

  const advance = async (row) => {
    const { intent } = row.payload;
    if (row.status !== 'sent') { // nothing of this row can be on chain yet, so expiring it is safe
      const { timestamp } = await pub.getBlock();
      if (timestamp + DEADLINE_MARGIN > BigInt(intent.deadline)) return update(db, row, { status: 'expired' });
    }
    if (row.status === 'queued') {
      return update(db, row, { status: 'signed', payload: { signed: await sign(intent) } });
    }
    if (row.status === 'signed') {
      return serial(async () => {
        const request = await walletClient.prepareTransactionRequest({
          account: walletClient.account, to: intent.account, data: requestAndApproveData(intent.account, row.payload.signed), gas: SEND_GAS,
        });
        const raw = await walletClient.signTransaction(request);
        const hash = keccak256(raw);
        const sent = update(db, row, { status: 'sent', tx_hash: hash, payload: { raw, relayerNonce: request.nonce } }); // persisted before broadcast
        await broadcast(raw);
        await hooks.afterSend?.(sent);
        return sent;
      });
    }
    return reconcile(row);
  };

  const broadcast = (raw) => pub.sendRawTransaction({ serializedTransaction: raw })
    .catch((e) => { if (!/already known|already imported|known transaction|nonce too low/i.test(e.message)) throw e; });

  const reconcile = async (row) => {
    await broadcast(row.payload.raw); // covers a crash between storing the hash and broadcasting; harmless otherwise
    const receipt = await pub.waitForTransactionReceipt({ hash: row.tx_hash, timeout: receiptTimeoutMs }).catch(() => null);
    if (receipt) return settle(row, receipt);
    const { signed, relayerNonce } = row.payload;
    const metaNonce = await pub.readContract({ address: row.account, abi: nonceAbi, functionName: 'getSignerNonce', args: [signed.params.signer], account: relayer.address }); // reads are role-gated
    if (metaNonce > signed.params.nonce) { // consumed: it ran in some tx, and only once
      const late = await pub.getTransactionReceipt({ hash: row.tx_hash }).catch(() => null);
      return late ? settle(row, late) : update(db, row, { status: 'done', payload: { outcome: { note: 'meta-tx nonce consumed by another tx' } } });
    }
    const chainNonce = await pub.getTransactionCount({ address: relayer.address, blockTag: 'latest' });
    if (chainNonce > relayerNonce) return update(db, row, { status: 'signed' }); // our slot went to another tx: new raw tx, same signature
    return row; // still pending: wait again (the raw tx was re-sent above)
  };

  const settle = async (row, receipt) => {
    gasUsed += receipt.gasUsed;
    if (receipt.status !== 'success') return update(db, row, { status: 'failed', payload: { outcome: { error: 'account rejected the meta-tx' } } });
    const ev = parseEventLogs({ abi: gateEvents, logs: receipt.logs }).find((l) => l.args.account.toLowerCase() === row.account.toLowerCase());
    const outcome = ev ? { event: ev.eventName, ...ev.args } : { error: 'no gate event: inner call failed in the account' };
    return update(db, row, { status: ev ? 'done' : 'failed', tx_hash: receipt.transactionHash, blox_tx_id: bloxTxId(receipt, row.account), payload: { outcome } });
  };

  const lane = async (account) => {
    for (;;) {
      if (killed() || gasUsed >= gasBudget) return;
      const open = rows(db).find((r) => r.account === account && !FINAL.includes(r.status));
      if (!open) return;
      await advance(open);
    }
  };
  const accounts = [...new Set(rows(db).filter((r) => !FINAL.includes(r.status)).map((r) => r.account))];
  await Promise.all(accounts.map(lane));
  return { gasUsed, rows: rows(db) };
}
