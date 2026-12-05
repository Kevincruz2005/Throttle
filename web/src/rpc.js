import { makePublicClient } from './chain.js';

export const pub = makePublicClient(import.meta.env.VITE_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com');
