// Old links keep working. Inlined into / by vite.config.js (runs before first paint); tested in test/redirect.test.js.
// ?name=<ens> is written on-chain in each agent's ENSIP-26 agent-endpoint[web] record and in public/agents/*.json.
const OLD_ANCHORS = { verify: '/agents/', chart: '/fleet/', policy: '/fleet/#policy', router: '/fleet/#router', replay: '/replay/', owner: '/console/#owner', launcher: '/console/#launcher' };
export function redirectFor(loc) {
  const name = new URLSearchParams(loc.search).get('name');
  if (name) return '/agents/?name=' + encodeURIComponent(name);
  return OLD_ANCHORS[loc.hash.slice(1)] ?? null;
}
