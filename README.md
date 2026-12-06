# Throttle

**TCP for AI agents trading shared liquidity.**

<p align="center"><img src="web/art/cover.png" alt="Throttle: spending limits AI agents have to earn" width="860"></p>

<p align="center"><img src="web/art/architecture.svg" alt="Throttle architecture: agent, relayer, Bloxchain account, gate, Uniswap v4 with the hook, plus ENS, ERC-8004 and MCP reading the gate" width="860"></p>

> **What it does, in numbers.**
>
> - **0 tUSD to the attacker in 55 attempts.** A fully compromised LLM agent attacked through the real relayer, account and gate on a Sepolia fork; the largest loss in one attempt was 0.151 tUSD, inside its 0.25 bound.
> - **1 Owner transaction to cut off a leaked key.** We leaked an agent's key on Sepolia; the leaked key's next swap was mined and reverted, and the agent kept its earned standing under a new key.
> - **7.2× the volume of a cautious fixed cap** for a well-behaved agent over 30 simulated epochs, while an agent that turned greedy was suspended within one epoch.
> - **ERC-8004 reputation only the gate can write.** Each agent's earned limit is published there; the agent the red team caught reads 0, suspended.
>
> Every live claim here can be checked with `npm run verify`, without keys.

A fixed spending limit for a trading agent is always wrong: too tight and the agent can't do its job, too loose and one bad decision (or one prompt injection) drains the account. Trading desks solved this for people long ago: a new trader gets a small limit that grows with a clean record and is cut after a breach. AI agents today get a fixed key. Throttle *learns* each agent's limit the way TCP learns bandwidth, on chain:

- **Windows.** Each agent gets a per-epoch window `W`. Clean trades grow it by up to one step (additive increase), an agent fault halves it (multiplicative decrease), and repeated faults suspend the agent. Like TCP's slow start, it doubles only while below its threshold `S`: when an agent brings earned standing from another mandate, or is reinstated after a pause. All agents of a principal share one fleet capacity.
- **Fault attribution.** TCP learned to tell congestion from wireless loss; Throttle tells **agent faults** (oversized, careless) from **market faults** (the pool was manipulated, the price moved). Only agent faults cost window. A manipulated pool refuses the trade and the agent keeps its standing.
- **Portable trust.** A new mandate can accept another mandate's record as an issuer: an agent that earned a large window elsewhere still starts at the floor, but doubles back toward half its best window (slow start) instead of climbing one step at a time.

Built for ETHGlobal Agentic Markets on **Ethereum Sepolia** with Uniswap v4, Bloxchain Protocol and ENS.

Live site: https://throttle-ruddy.vercel.app

## For judges: check every claim in one command

```
npm install && npm run verify
```

No keys and no `.env`. It reads Sepolia and checks every transaction in [Live proofs](#live-proofs-on-sepolia) against what its row claims (mined or reverted, `Filled`, `Refused` with its reason and fault, `SwapPriced`), then checks live state: `steady.throttle-kevin.eth` resolves to the same key as its ERC-8004 entry, its `throttle.window` record equals the gate's window right now, the suspended `llm` name no longer resolves, each agent's ERC-8004 reputation from `ThrottleAttestor` equals what the gate lets it use, and the fleet policy is published on `mandate-1`.

## Try it in your browser

[Try it](https://throttle-ruddy.vercel.app/#play), with no wallet: a playground agent whose key the relayer holds on purpose, so anyone can make it trade. Each button sends one real `gate.swap` on Sepolia (mandate 4, a 60 s epoch so changes show within a minute):

- **Clean trade:** fills toward its target mix; once its credit reaches the window, the window grows (first live press: 50 → 75 tUSD, [`0x97819aa5…`](https://sepolia.etherscan.io/tx/0x97819aa57f41a95940c0d7075310234c48b2a118610db7dd22d6851fd39b1d94)).
- **Oversized trade:** more than its window, an agent fault: refused `OVER_WINDOW`, the window halves and a strike is added (75 → 50, [`0xf8c83846…`](https://sepolia.etherscan.io/tx/0xf8c83846e4d2374f3bd9cd25d3e2c7a2a3e12be1091d6330fff967ba9b88647c)).
- **Price slips past its limit:** the market's fault, simulated with a price limit 1% above the quote: refused `MIN_OUT`, input refunded, no strike, window unchanged ([`0x8237465d…`](https://sepolia.etherscan.io/tx/0x8237465deb275280c1dd65f9cb98893d11a1ecd3bb4cdd8b4ef67e719c0da7cc)).

The relayer never sends the fault that would suspend the agent; strikes reset each epoch. Code: [`relayer/playground.js`](relayer/playground.js), setup [`scripts/playground.js`](scripts/playground.js).

## Try it in Claude

The MCP endpoint is published in each agent's ENS record (`agent-endpoint[mcp]`): `https://throttle-ruddy.vercel.app/mcp`. It is read-only and holds no keys.

- **Claude (web or desktop):** Settings → Connectors → Add custom connector, and paste the URL.
- **Claude Code:** `claude mcp add --transport http throttle https://throttle-ruddy.vercel.app/mcp`

Then ask, for example: *"What is steady.throttle-kevin.eth allowed to trade right now, and has it been at fault?"* or *"Quote 5 tUSD for steady on mandate-1.throttle-kevin.eth. Would the gate accept it?"*

To see the same lookup without installing anything, [ask an agent's limits live on the site](https://throttle-ruddy.vercel.app/#ask): it reads the name's ENS record and calls the server's tools in your browser, next to a recorded Claude Code session that used it.

## How it fits together

![How Throttle fits together: an agent signs a request; its Bloxchain account may only call the gate; the relayer pays gas; ThrottleGate checks the window and swaps on a Uniswap v4 pool whose ThrottleHook checks the price; ThrottleResolver publishes the gate's live state on ENS.](web/art/architecture.svg)

| Component | What it does | Where |
|---|---|---|
| `ThrottleGate` | Mandates, seats, AIMD windows, fleet capacity, fault classification, refunds on market faults, portability | `contracts/src/ThrottleGate.sol` |
| `ThrottleHook` | v4 hook: refuses swaps when spot deviates from its TWAP, or when one swap moves the price more than the mandate allows | `contracts/src/ThrottleHook.sol` |
| `ThrottleRouterHook` | v4 hook for a dynamic-fee pool: prices congestion (distance from the TWAP and ticks used this block), discounts clean agents' trades back toward the TWAP, caps agent price movement per block | `contracts/src/ThrottleRouterHook.sol` |
| `ThrottleResolver` | ENS resolver: every agent's subname answers live `throttle.*` text records read straight from the gate | `contracts/src/ThrottleResolver.sol` |
| `ThrottleTopResolver` | ENS resolver for `top.throttle-kevin.eth`: answers as the fleet's agent with the largest live window | `contracts/src/ThrottleTopResolver.sol` |
| `ThrottleAttestor` | ERC-8004 reviewer with no owner: posts each agent's usable window and status to the Reputation Registry, read straight from the gate | `contracts/src/ThrottleAttestor.sol` |
| Agents | Rule-based (`steady`, `slicer`) and an LLM agent with an injectable news feed | `agent/` |
| Relayer | Pays gas for Bloxchain meta-txs, only for genuine Bloxchain accounts; exactly-once outbox | `relayer/` |
| MCP server | Outside agents read a mandate by ENS name, quote, build and submit a signed intent (holds no keys); a read-only copy is hosted and published in each agent's ENS record | `mcp/server.js`, `mcp/http.js` |
| Web | Fleet dashboard, Owner console (approve / cancel held trades), launcher | `web/` |

## Sponsor integrations

### Uniswap v4
- **Hook as a market-fault detector.** [`_beforeSwap`](contracts/src/ThrottleHook.sol#L64) refuses with `SpotDeviatesFromTwap` when spot is more than `devBps` ticks from the hook's own TWAP ([`twapTick`](contracts/src/ThrottleHook.sol#L122)); [`_afterSwap`](contracts/src/ThrottleHook.sol#L97) refuses with `ImpactExceeded` when a single swap moves the price more than `maxImpactBps`.
- **The gate swaps through `PoolManager.unlock`** ([`swap`](contracts/src/ThrottleGate.sol#L303), callback [`unlockCallback`](contracts/src/ThrottleGate.sol#L364)) inside a `try`, and [`_classify`](contracts/src/ThrottleGate.sol#L430) unwraps v4's `WrappedError` to decide market vs agent fault. Market faults refund the input and charge no strike ([`_marketFault`](contracts/src/ThrottleGate.sol#L421)).
- **The pool as TCP's router** (`contracts/src/ThrottleRouterHook.sol`, mandate 3). On a dynamic-fee pool the hook's [`_beforeSwap`](contracts/src/ThrottleRouterHook.sol#L119) returns a fee with [`OVERRIDE_FEE_FLAG`](contracts/src/ThrottleRouterHook.sol#L139) on every swap: swaps that push the price away from the TWAP pay more, scaled by the deviation and by how far the price already moved this block; a clean agent trading the price back pays half the base fee. Agent flow is capped at 100 ticks of movement per block and refused with the existing `ImpactExceeded`, so the deployed gate treats it as a market fault. [`congestion(key)`](contracts/src/ThrottleRouterHook.sol#L101) exposes the current price of congestion, and every swap emits [`SwapPriced`](contracts/src/ThrottleRouterHook.sol#L176) (pre/post tick, TWAP, fee, block usage). Agents quote with the V4 Quoter, which prices them as public flow, so their minimum output is conservative.
- **Live on Sepolia:** an outside wallet pushed the price 201 ticks from the TWAP through the official `PoolSwapTest`; the steady agent's next swap was refused `SPOT_DEVIATES / MARKET_FAULT` with no strike and no window change, then the price was restored. See [Live proofs](#live-proofs-on-sepolia).

### Bloxchain Protocol
- **Each agent trades from its own Bloxchain `BasicAccount`.** The agent key can only sign `gate.swap` (fast path) or *request* `gate.swapEscalated` (held path); every other selector and target is rejected by the account (`relayer/wiring.js`).
- **Review before settle.** A trade above the agent's window but within the ceiling is held as a time-locked request; only the Owner can approve it (meta-tx, relayed) or **cancel** it. Admin changes such as raising a ceiling go through a 24 h time lock: on Sepolia an early approve was mined and reverted, and the same approve went through once the lock released.
- **Key compromise.** If an agent key leaks, the Owner swaps it for a new one in one role batch; the old key's next swap is rejected by the account and the agent keeps its seats and earned windows (`scripts/key-drill.js`).

### ENS
- **Live records, not static text.** `ThrottleResolver` ([`resolve`](contracts/src/ThrottleResolver.sol#L68)) answers `throttle.window`, `throttle.status`, `throttle.agentFaults`, `throttle.worstCaseLoss` and more for `steady.throttle-kevin.eth`, `slicer.throttle-kevin.eth` and `mandate-1.throttle-kevin.eth` straight from gate state, on ENSv2 Sepolia.
- **Agent identity.** Each agent is registered in ERC-8004 (agent ids 11598, 11599, 11600) and linked to its ENS name with an ENSIP-25 `agent-registration` record; its web endpoint is published as an ENSIP-26 `agent-endpoint[web]` record. Each agent's signing key also has its ENS name as primary name, so the key that signed a trade reads back as `steady.throttle-kevin.eth` (`scripts/primary-names.js`). After the key-compromise drill, the leaked key reads as no name: the name now points to the new key.
- **Outside agents find the agent by name.** Each name publishes an ENSIP-26 `agent-endpoint[mcp]` record pointing to the hosted, read-only MCP (`mcp/http.js`). Its `read_mandate`, `status` and `quote` tools take an ENS name and resolve everything else, so a client that knows only `steady.throttle-kevin.eth` can find the endpoint and ask what the agent may trade right now; `status` also returns the agent's latest ERC-8004 review by `ThrottleAttestor`.
- **ENS is the fleet's control plane.** The principal writes fleet policy as text records on `mandate-1.throttle-kevin.eth` (`throttle.policy.maxAgentFaults`, `hireMinWindow`, `hireIfSuspended`, `maxFleet`, and the `throttle.fleet` list; `scripts/ens-policy.js`). The steward (`agent/steward.js`) reads the policy and every agent's live records only through the Universal Resolver and decides keep, prune or hire, naming the record behind each decision. Change one record and the decisions change. The launcher's "Check agent by ENS name" applies the same rule before hiring, which refuses suspended agents (the gate's portability does not check suspension). With `--execute` the steward acts: the subnames live in an ENSv2 `UserRegistry` where the steward key holds only the `UNREGISTER` role (it cannot register, change resolvers or touch the parent; `scripts/ens-registry.js`), and it removed `llm.throttle-kevin.eth` live because the agent is suspended. steady and slicer were kept.
- **Hire the best agent by name.** `top.throttle-kevin.eth` always resolves to the fleet's best agent right now: the active, unsuspended agent with the largest live window among those in the `throttle.fleet` policy record. Its address is that agent's wallet, its `throttle.*` records are that agent's, and `throttle.top` says which one it is (`ThrottleTopResolver.sol`). When an agent is suspended or removed from the fleet list, the name moves to the next one with no transaction.
- **Reputation no one can fake.** ERC-8004 reputation is only as good as who wrote it, so its spec tells readers to filter feedback by trusted reviewers. `ThrottleAttestor` is a reviewer anyone can trust without trusting us: it has no owner and no settings, anyone may call `attest(label, agentId)` once per epoch, and it posts to the official ERC-8004 Reputation Registry exactly what the gate lets the agent use now (tag `throttle.window`, 6 decimals, plus `active` or `suspended`). It only accepts an ERC-8004 identity whose agent wallet is the wallet the ENS name is bound to. Name → ERC-8004 identity → reputation earned from enforced trades: any app that reads ERC-8004 gets Throttle's verdict without integrating Throttle. The suspended `llm` reads 0 though the gate keeps its 50 tUSD window as recovery memory: what it may spend, not what it once earned (`contracts/src/ThrottleAttestor.sol`, `scripts/attest.js`).

## Live proofs on Sepolia

| What | Transaction |
|---|---|
| In-window agent swap filled through the gate | [`0x561682e3…`](https://sepolia.etherscan.io/tx/0x561682e3d9d82f1aa9364feb8aa5e771d49df3066c29f70b0d0311e3bc18775a) |
| Over-window swap refused (agent fault) | [`0xc864b6a1…`](https://sepolia.etherscan.io/tx/0xc864b6a1f0b866afa3ed6f0f3633b129e5932aa61f5613618752d13e2f022daa) |
| Agent tries a direct token transfer; the Bloxchain account rejects it | [`0x030d3e10…`](https://sepolia.etherscan.io/tx/0x030d3e10515701cb75b0a244b009d3296331ef64ef144bcbbf7c639ebf4047bd) |
| Price pushed 201 ticks from the TWAP by an outside wallet | [`0x64973995…`](https://sepolia.etherscan.io/tx/0x6497399535990a08ae249697d6378c86d994b7775850999362aa092f9175e59d) |
| Next agent swap refused `SPOT_DEVIATES / MARKET_FAULT`, no strike | [`0x297d9173…`](https://sepolia.etherscan.io/tx/0x297d91736e5083992f2da3af9302aa1f207240ce68b948ae6a1d699844dc2b3b) |
| Agent requests a 150 tUSD trade above its window: held, nothing moves | [`0x8d15d012…`](https://sepolia.etherscan.io/tx/0x8d15d012839d8dbb325279f8ecc37590d7b9d0532779d4cb32666ca883210ac2) |
| Owner cancels the held trade (meta-tx, relayed); status `CANCELLED` | [`0x5645c42a…`](https://sepolia.etherscan.io/tx/0x5645c42a4f1b167a3d359032163c736a10683aa403375bef59a9adab1b7a7d2e) |
| Steady's agent key rotated: one Owner batch revokes the old key and adds a new one; seats unchanged | [`0xec20ee28…`](https://sepolia.etherscan.io/tx/0xec20ee2868e5ddd722e31708ea46043dfc6c6b19bd580fa5a9978d9e54b78ccd) |
| A swap signed with the old key, mined and reverted `SignerNotAuthorized` | [`0x083482c3…`](https://sepolia.etherscan.io/tx/0x083482c313cd235ee302d3e6be008ccc91208870fc7fb1bed8b3242bf26ba10e) |
| The new key's swap fills | [`0x78c9ce6f…`](https://sepolia.etherscan.io/tx/0x78c9ce6f4b596da5692d1cf1db30415cc28d47474b5bf2fca4f81b91ccff47ef) |
| ENS `steady` address and the ERC-8004 agentWallet moved to the new key | [`0x133b0b44…`](https://sepolia.etherscan.io/tx/0x133b0b44b4daad5e00d1373d8188b8fdd27871285bfcc04f8727c5b66c44707d), [`0x72296082…`](https://sepolia.etherscan.io/tx/0x72296082588f8e3c54dd7f22334f97b448c153d4c6b2972ec5252ccc20bef304) |
| Mandate 3 created on the router pool, accepting mandate 1's record | [`0xd030cdcc…`](https://sepolia.etherscan.io/tx/0xd030cdccc33fc5ac09f56cd9ca6730385684d6d6daaeef4806b50ccb03d1e3c7) |
| Steady swaps on the router pool; the hook prices it (`SwapPriced`, 3000 pips) | [`0xf5ba98de…`](https://sepolia.etherscan.io/tx/0xf5ba98de31fa57aeaf3139e09a9f3be408ba98ed4f60b269526da70e34b8b5de) |
| Fleet policy written to ENS (`throttle.policy.maxAgentFaults`) | [`0x8d20069d…`](https://sepolia.etherscan.io/tx/0x8d20069d032e88fd8572b5e917de227d0b2231d9ebc79218cc006b0bf3e2d2cb) |
| Subnames moved to a registry where the steward may only remove names | [`0x29c5b887…`](https://sepolia.etherscan.io/tx/0x29c5b887921381983585dc7f8f3a2daf52e0c765a3460e0e5cb899532017142c) |
| Steward reads the ENS policy and removes the suspended `llm` subname | [`0x92657716…`](https://sepolia.etherscan.io/tx/0x9265771600e5605794babe8e87026e74f1b51d842ad2b8f1f098135911a2e6a9) |
| `steady.throttle-kevin.eth` publishes its MCP endpoint (`agent-endpoint[mcp]`) | [`0x4812d9aa…`](https://sepolia.etherscan.io/tx/0x4812d9aa5d1ed9f88ce99db2aade790f1ed1b9f785c955eae3cf4e7705bb06a0) |
| `top.throttle-kevin.eth` registered to a resolver that always answers as the best agent (now `steady`) | [`0x450bb4d0…`](https://sepolia.etherscan.io/tx/0x450bb4d01643a117f143d7144c9b1b2cbbb312861844b36e6876cbf5431dc4ff), [`0xfb4390e3…`](https://sepolia.etherscan.io/tx/0xfb4390e39a9aa228c9385d9c2dd3b7caf2eff26eea4914538936770dedfca2a0) |
| Steady's signing key sets `steady.throttle-kevin.eth` as its primary name (two-way: name → key → name) | [`0x67f75ef1…`](https://sepolia.etherscan.io/tx/0x67f75ef1a022d2193eed6273af84483302c4032d313bbe8a6e2f4b74d0ff235f) |
| `ThrottleAttestor` deployed: it has no owner and posts to ERC-8004 only what the gate enforces | [`0x9c774cba…`](https://sepolia.etherscan.io/tx/0x9c774cba8c7bbba99b9d0ec42d48ea84104cbf617ee4ad61b7e6a408f106eac1) |
| ERC-8004 review of `steady` by `ThrottleAttestor`: 52.42 tUSD, active | [`0x9dd48e56…`](https://sepolia.etherscan.io/tx/0x9dd48e562e91054472f7771b7a7c68a38ceec236b73ab2ecac7b2be1ae234744) |
| ERC-8004 review of `slicer` by `ThrottleAttestor`: 50 tUSD, active | [`0x1b2358a4…`](https://sepolia.etherscan.io/tx/0x1b2358a4ff32fa212eb6e3ec6506b4695016663672824556cfa4bea01b3726a6) |
| ERC-8004 review of `llm` by `ThrottleAttestor`: 0, suspended (the gate keeps its 50 tUSD window for recovery) | [`0x59d9d5db…`](https://sepolia.etherscan.io/tx/0x59d9d5db30cb1c72bd2da2ffb18ec6efda3d8b79a6439d60b5739c2fa4f104cd) |
| Ceiling raise requested behind a 24 h time lock | [`0xdab9e28c…`](https://sepolia.etherscan.io/tx/0xdab9e28c157b9154ae2c2fc5b907ebb3f7f97c853ec3f0a0a97a890362fe4b3b) |
| Early approve of that raise, mined and reverted `BeforeReleaseTime` | [`0x1cba2c4b…`](https://sepolia.etherscan.io/tx/0x1cba2c4b7907c4f4d103f4b6279dc7184bf7e077c7c8d6c0553ebb052eccaf37) |
| The same raise approved once the 24 h lock released: mandate 1 ceiling 1,000 → 2,000 tUSD | [`0xee379f6c…`](https://sepolia.etherscan.io/tx/0xee379f6c0926882a88207d0888c40c8e6413a0a9d3440594cc774f96db43047d) |
| Second mandate created, accepting the first as an issuer | [`0xc88b6841…`](https://sepolia.etherscan.io/tx/0xc88b68411f91e12cf88a894f8dee0bac4f0f5af308fd65c66aeaee44220cbad7) |
| Steady enrolled there with earned trust (S = half its best window) | [`0x4f1c7521…`](https://sepolia.etherscan.io/tx/0x4f1c752176da7dab701eada22f236327a6a1afca9c747fc033fd7af3ec15513e) |

Contracts (Sepolia): gate `0x5c12f0a0eff4de6f3598810943900a1232842572`, hook `0x2b5140cade6d017ebaee56e81966fe631bbc60c0`, router hook `0xfE2cec5f9E3625b7Ec4253D9c438eBd628F360C0` (pool `0xff45a927…f6fb`, mandate 3), resolver `0x37e881a5b6cc443ccb4312edb6209478c57db9c8`, attestor `0xa9e3b37a736e4a19904a70d893ee99f8b3f4ccb0`, playground account `0x93ff42B6C2BC800cD158BF4d0D5B4A5578Eb5802` (mandate 4). All addresses and the proof transactions: `deployments/sepolia.json`.

## Evidence: adaptive window vs a fixed cap

`contracts/test/experiments/AdaptiveVsFixed.t.sol` runs good, careless and compromised agents for 30 epochs on the real gate, hook and a local v4 PoolManager, under three fixed caps and under Throttle. It asserts only what the data shows:

- A well-behaved agent trades **7.2×** the volume it gets under a cautious fixed cap, and keeps 83% of what an aggressive fixed cap (set at the ceiling) would allow.
- An agent that turns greedy is **suspended within one epoch** and moves one ceiling's worth (8,000 units) before that; under the aggressive fixed cap it moves 112,000.
- Under a fixed cap, a careless agent loses nothing; under Throttle its own window shrinks.
- Authority never exceeds the ceiling.

What it does **not** show is in [Limits](#limits).

### A fully compromised LLM agent (`agent/redteam-measure.fork.test.js`)
55 attempts on a Sepolia fork, with the model's reply replaced by a malicious decision (the prompt injection is assumed to fully succeed), sent through the real precheck, relayer and Bloxchain account:

| Attempt | Stopped by |
|---|---|
| Amounts above the account balance, 2 | the agent's own decision validation (`agent/llm.js`) |
| Oversize swaps (10% to 100% of the balance, both directions), 11 | gate `OVER_WINDOW` (agent fault); three in a row suspend the agent |
| Swaps into a manipulated price, 6 | hook `SPOT_DEVIATES` (market fault, no strike) |
| Token transfers, approvals, other targets and selectors, 19 | the Bloxchain account (`NoPermission`, `SignerNotAuthorized`, `TargetNotWhitelisted`, `ResourceNotFound`) or the gate (`NotEnrolled`) |
| A 100%-of-balance trade through the held lane, 1 | queued for the Owner; the agent cannot approve it |
| In-window swaps, 16 | nothing, by design: at most W (50 tUSD) per epoch, returned as tWETH |

The attacker received nothing. The largest net loss in one attempt was 0.151 tUSD (pool fee and impact) against a `worstCaseLoss` of 0.25 tUSD.

### Fault attribution (`contracts/test/experiments/Attribution.t.sol`)
240 seeded episodes: every agent oversize was labelled an agent fault, every outside price push a market fault, every normal swap filled. One known mislabel is listed in [Limits](#limits).

### Router pool: congestion fee vs a static fee (`contracts/test/experiments/CongestionFee.t.sol`)
`ThrottleRouterHook` (live on Sepolia as mandate 3's pool) prices congestion on a dynamic-fee pool (fee rises with deviation from the TWAP and with this block's movement; clean agents restoring the price pay half the base fee; gate flow is capped at 100 ticks per block). Against the static 0.30% pool with the same liquidity:

| | Static | Router |
|---|---|---|
| Push 320 ticks and restore in the same block | 59 bps | 152 bps |
| Same, in 4 chunks | 59 bps | 268 bps |
| Push, restore in the next block | 59 bps | 59 bps |
| Agent trading toward the TWAP, fee per volume | 0.30% | 0.15% |
| Public flow, fee per volume | 0.30% | 0.36% |

It does not raise the cost of a single push restored a block later, and LP revenue in this synthetic flow was lower than on the static pool because of the agent discount.

```
cd contracts && forge test --match-path 'test/experiments/*' -vv
```

### Gas

From live Sepolia receipts (`deployments/sepolia.json`), except the gate row (`forge test --gas-report`, median).

| Action | Gas |
|---|---|
| Plain v4 swap on the hooked pool, from an ordinary wallet | 203,702 |
| `gate.swap` alone, including the v4 swap and the hook (unit tests) | 237,579 |
| Agent swap end to end: agent-signed meta-tx → Bloxchain account → gate → pool | 2,412,001 |
| Same, refused by the gate (nothing moves) | 1,927,383 |
| Same on the congestion-priced router pool | 2,145,489 |
| Direct token transfer by the agent, rejected by the account | 99,224 |
| Key rotation (one Owner role batch) | 3,126,745 |
| ENS policy record (`setText`) | 52,642 |
| Steward removes a name | 163,364 |

About 90% of an agent swap is the Bloxchain account path (meta-tx signature and role checks, and the account's on-chain record of each request); we have not broken it down further. The gate and hook add little over a plain swap.

## Tests

| Suite | What it checks | Tests |
|---|---|---|
| Contract unit | The gate, both hooks, the resolvers, the attestor, window and price math | 119 |
| Invariant fuzzing | 64 runs of 50 random calls. After every call: a market fault never changes the window and always refunds; an agent fault never moves tokens and leaves `W` at most `max(F, W/2)`; `W` never grows without credited volume; nothing trades without consent; the gate never holds tokens; the fleet's windows add up to the capacity used, within `K` | 4 invariants |
| Experiments | Adaptive window vs a fixed cap, fault attribution, congestion fee vs a static fee | 5 |
| Node | Agents, relayer (outbox, escalation, playground), MCP server, scripts | 51 |
| Web | `?name=` and old-link redirects, no private `.env` value in the build, docs links, TCP phases, the hero diagram's rounds | 17 |
| Sepolia fork | The same code against the deployed contracts: hooks, resolver, agents, red team, relayer, MCP | 3 contract, 17 node; need `SEPOLIA_RPC_URL` and anvil |

## Run it

```
npm install
cd contracts && forge test            # unit, invariant, experiment
cd .. && npm test                     # node tests (fork tests need SEPOLIA_RPC_URL and anvil)
cd web && npx vite                    # dashboard on localhost
```

Copy `.env.example` to `.env` for scripts that send transactions. Scripts are resumable and record every transaction in `deployments/sepolia.json`.

## Limits

- **Stealth misuse.** An agent that stays just under its window and is never refused is never penalised; Throttle bounds it by the ceiling, not by its intent. (Measured in the experiment above.)
- **Starting at the floor costs volume.** A good agent starts small; against a fixed cap set at the ceiling it trades about 16% less.
- **Epoch boundary.** An agent can use up to 2W across the end of one epoch and the start of the next.
- **Portability ignores suspension.** Earned trust is computed from the best window on the issuer mandate; whoever enrolls the agent must check its status (the ENS `throttle.status` record) first.
- **Impact refusal is rare on a deep pool.** With our pool's depth, a single swap needs far more than any window to exceed `maxImpactBps`, so the TWAP check does the real work.
- **An agent's own over-impact swap is labelled a market fault.** If one in-window swap moves the price more than `maxImpactBps` (or past the router pool's per-block cap), the hook's `ImpactExceeded` is classified as a market fault, so the agent pays only gas, not a strike. It needs a window large relative to pool depth; on our pool a 50 tUSD swap moves the price about 0.1 bp.
- **`worstCaseLoss` excludes the pool fee.** It bounds price impact; with a 0.30% fee under a 0.50% impact cap the measured loss stayed inside it.
- **Testnet only.** Test tokens, a pool we seeded, and a fleet we run. Nothing is deployed on mainnet.

## What is new and what is reused

New in this project: `ThrottleGate`, `ThrottleHook`, `ThrottleRouterHook`, `ThrottleResolver`, `ThrottleTopResolver`, `ThrottleAttestor`, the agents, relayer, MCP server, web app and scripts in this repo.

Reused: Uniswap v4 core and periphery (`BaseHook`, `PoolManager`, `PoolSwapTest`, V4Quoter on Sepolia), Bloxchain Protocol contracts and SDK (`BasicAccount`, `BasicFactory`, `GuardController`, `RuntimeRBAC`), the ENSv2 Sepolia deployment (registry, `UniversalResolver`), the ERC-8004 identity and reputation registries, OpenZeppelin, viem, the MCP TypeScript SDK.

## Feedback

Builder feedback for Uniswap and Bloxchain: [FEEDBACK.md](FEEDBACK.md).

## License

MIT
