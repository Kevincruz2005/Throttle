import { quoterAbi } from './abi.js';

// V4Quoter on Sepolia; address matches node_modules/@uniswap/v4-periphery/broadcast/DeployV4Quoter.s.sol/11155111
export const V4_QUOTER = '0x61b3f2011a92d183c7dbadbda940a7555ccf9227';

/** Plain quote: the quoter is the swap sender, so the hook applies no checks (no hookData). */
export async function quote(publicClient, { poolKey, zeroForOne, amountIn }) {
  const { result } = await publicClient.simulateContract({
    address: V4_QUOTER,
    abi: quoterAbi,
    functionName: 'quoteExactInputSingle',
    args: [{ poolKey, zeroForOne, exactAmount: amountIn, hookData: '0x' }],
  });
  return result[0];
}

export const minOutFrom = (amountOut, slippageBps) => (amountOut * (10000n - BigInt(slippageBps))) / 10000n;
