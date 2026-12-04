// relayer/bloxchain.js imports node:fs for officialMint (node only); the browser never calls it.
export const readFileSync = () => { throw new Error('node:fs is not available in the browser'); };
