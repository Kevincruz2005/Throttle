// relayer/bloxchain.js and agent/steward.js's CLI import node:fs (node only); the browser never calls it.
export const readFileSync = () => { throw new Error('node:fs is not available in the browser'); };
export const appendFileSync = readFileSync, mkdirSync = readFileSync;
