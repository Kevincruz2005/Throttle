// Injected EIP-1193 wallet (window.ethereum): chain check + whether the connected address owns the admin account.
import { createWalletClient, custom } from 'viem';
import { sepolia } from 'viem/chains';
import { accountAbi } from './chain.js';
import { same } from './ui.js';

/** state: { signer, address, chainOk, isOwner, owner, note }; signer = { publicClient, walletClient, address, chain } as the SDK helpers expect. */
export function createWallet(pub, cfg) {
  const w = { signer: null, address: null, chainOk: false, isOwner: false, owner: null, note: 'wallet not connected: read-only', listeners: [] };
  const emit = () => w.listeners.forEach((f) => f(w));
  w.on = (f) => { w.listeners.push(f); f(w); };

  async function refresh() {
    const eth = window.ethereum;
    w.owner = await pub.readContract({ address: cfg.admin, abi: accountAbi, functionName: 'owner' });
    const chainId = Number(await eth.request({ method: 'eth_chainId' }));
    w.chainOk = chainId === cfg.chainId;
    w.isOwner = Boolean(w.address) && same(w.address, w.owner);
    w.signer = w.address && w.chainOk ? { publicClient: pub, walletClient: createWalletClient({ account: w.address, chain: sepolia, transport: custom(eth) }), address: w.address, chain: sepolia } : null;
    w.note = !w.chainOk ? `wallet is on chain ${chainId}, not Sepolia (${cfg.chainId}): read-only until you switch`
      : !w.isOwner ? `${w.address} is not the owner of the admin account (${w.owner}): read-only` : `connected as the Owner ${w.address}`;
    emit();
  }
  w.connect = async () => {
    if (!window.ethereum) { w.note = 'no injected wallet (EIP-1193) found: read-only'; return emit(); }
    [w.address] = await window.ethereum.request({ method: 'eth_requestAccounts' });
    window.ethereum.on?.('accountsChanged', ([a]) => { w.address = a ?? null; refresh(); });
    window.ethereum.on?.('chainChanged', refresh);
    await refresh();
  };
  w.switchChain = async () => {
    await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: `0x${cfg.chainId.toString(16)}` }] });
    await refresh();
  };
  return w;
}
