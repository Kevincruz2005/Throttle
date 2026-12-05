import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { redirectFor } from '../src/redirect.js';

const at = (u) => new URL(u, 'https://throttle-ruddy.vercel.app');

test('/?name= opens that agent (the URL stored on-chain in ENS)', () => {
  assert.equal(redirectFor(at('/?name=steady.throttle-kevin.eth')), '/agents/?name=steady.throttle-kevin.eth');
  assert.equal(redirectFor(at('/?name=a%20b')), '/agents/?name=a%20b');
  assert.equal(redirectFor(at('/')), null);
  assert.equal(redirectFor(at('/#play')), null, '#play stays on the landing page');
});

test('every old anchor goes to its new page', () => {
  const want = { verify: '/agents/', chart: '/fleet/', policy: '/fleet/#policy', router: '/fleet/#router', replay: '/replay/', owner: '/console/#owner', launcher: '/console/#launcher' };
  for (const [h, to] of Object.entries(want)) assert.equal(redirectFor(at(`/#${h}`)), to, h);
});

test('no value from the root .env appears in the built site', { skip: !existsSync(new URL('../dist/', import.meta.url)) && 'run vite build first' }, () => {
  const env = new URL('../../.env', import.meta.url);
  if (!existsSync(env)) return;
  // private values only: keys, API keys and the RPC URL (public addresses such as *_ADDR are meant to be on the site)
  const secrets = readFileSync(env, 'utf8').split('\n').filter((l) => /^\w*(_PK|_KEY|RPC_URL|BASE_URL)\s*=/.test(l))
    .map((l) => l.replace(/^[^=]*=/, '').trim().replace(/^["']|["']$/g, '')).filter((v) => v.length >= 12);
  assert.ok(secrets.length > 0);
  const walk = (d) => readdirSync(d).flatMap((f) => (statSync(new URL(f, d)).isDirectory() ? walk(new URL(`${f}/`, d)) : [new URL(f, d)]));
  for (const f of walk(new URL('../dist/', import.meta.url))) {
    const body = readFileSync(f, 'latin1');
    for (const s of secrets) assert.ok(!body.includes(s), `${f.pathname} contains a value from .env`);
  }
});
