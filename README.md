# Throttle

**TCP for AI agents trading shared liquidity.**

A fixed spending limit for a trading agent is always wrong: too tight and the agent can't do its job, too loose and one bad decision (or one prompt injection) drains the account. Throttle *learns* each agent's limit the way TCP learns bandwidth, on chain:

- **Windows.** Each agent gets a per-epoch window `W` that grows after clean trades (slow start, then additive increase) and halves on an agent fault (multiplicative decrease). Repeated faults suspend the agent. All agents of a principal share one fleet capacity.
- **Fault attribution.** TCP learned to tell congestion from wireless loss; Throttle tells **agent faults** (oversized, careless) from **market faults** (the pool was manipulated, the price moved). Only agent faults cost window. A manipulated pool refuses the trade and the agent keeps its standing.
- **Portable trust.** A new mandate can accept another mandate's record as an issuer: an agent that earned a large window elsewhere starts above the floor instead of at zero.

Built for ETHGlobal Agentic Markets on **Ethereum Sepolia** with Uniswap v4, Bloxchain Protocol and ENS.

Live site: https://throttle-ruddy.vercel.app

## How it fits together

```
 agent (LLM or rule-based)                         principal (Owner)
   │ signs a meta-tx (no gas)                         │ sets mandate, approves or cancels held trades
   ▼                                                  ▼
 Bloxchain account ── only gate.swap / swapEscalated allowed ──►  ThrottleGate ──► Uniswap v4 pool + ThrottleHook
   ▲   (relayer broadcasts; Owner-only approve/cancel)              │  windows, faults        TWAP deviation + price impact
   │                                                                ▼
   └──────────── live state published by ThrottleResolver on ENS (window, status, faults, worst-case loss)
```

| Component | What it does | Where |
|---|---|---|
| `ThrottleGate` | Mandates, seats, AIMD windows, fleet capacity, fault classification, refunds on market faults, portability | `contracts/src/ThrottleGate.sol` |
| `ThrottleHook` | v4 hook: refuses swaps when spot deviates from its TWAP, or when one swap moves the price more than the mandate allows | `contracts/src/ThrottleHook.sol` |
| `ThrottleResolver` | ENS resolver: every agent's subname answers live `throttle.*` text records read straight from the gate | `contracts/src/ThrottleResolver.sol` |
| Agents | Rule-based (`steady`, `slicer`) and an LLM agent with an injectable news feed | `agent/` |
| Relayer | Pays gas for Bloxchain meta-txs, only for genuine Bloxchain accounts; exactly-once outbox | `relayer/` |
| MCP server | Outside agents read a mandate by ENS name, quote, build and submit a signed intent (holds no keys) | `mcp/server.js` |
| Web | Fleet dashboard, Owner console (approve / cancel held trades), launcher | `web/` |

## Sponsor integrations

### Uniswap v4
- **Hook as a market-fault detector.** `_beforeSwap` (`ThrottleHook.sol:64`) refuses with `SpotDeviatesFromTwap` when spot is more than `devBps` ticks from the hook's own TWAP (`twapTick`, `ThrottleHook.sol:120`); `_afterSwap` (`ThrottleHook.sol:96`) refuses with `ImpactExceeded` when a single swap moves the price more than `maxImpactBps`.
- **The gate swaps through `PoolManager.unlock`** (`ThrottleGate.sol:303`, callback `:364`) inside a `try`, and `_classify` (`ThrottleGate.sol:430`) unwraps v4's `WrappedError` to decide market vs agent fault. Market faults refund the input and charge no strike (`_marketFault`, `:421`).
- **Live on Sepolia:** an outside wallet pushed the price 201 ticks from the TWAP through the official `PoolSwapTest`; the steady agent's next swap was refused `SPOT_DEVIATES / MARKET_FAULT` with no strike and no window change, then the price was restored. See [Live proofs](#live-proofs-on-sepolia).

### Bloxchain Protocol
- **Each agent trades from its own Bloxchain `BasicAccount`.** The agent key can only sign `gate.swap` (fast path) or *request* `gate.swapEscalated` (held path); every other selector and target is rejected by the account (`relayer/wiring.js`).
- **Review before settle.** A trade above the agent's window but within the ceiling is held as a time-locked request; only the Owner can approve it (meta-tx, relayed) or **cancel** it. Admin changes such as raising a ceiling go through a 24 h time lock.
- **Relayer safety.** The relayer only pays for accounts whose runtime code hash equals the official Bloxchain clone and that hold the BROADCASTER role (`relayer/server.js`).

### ENS
- **Live records, not static text.** `ThrottleResolver` (`resolve`, `ThrottleResolver.sol:68`) answers `throttle.window`, `throttle.status`, `throttle.agentFaults`, `throttle.worstCaseLoss` and more for `steady.throttle-kevin.eth`, `slicer.throttle-kevin.eth`, `llm.throttle-kevin.eth` and `mandate-1.throttle-kevin.eth` straight from gate state, on ENSv2 Sepolia.
- **Agent identity.** Each agent is registered in ERC-8004 (agent ids 11598, 11599, 11600) and linked to its ENS name with an ENSIP-25 `agent-registration` record; its web endpoint is published as an ENSIP-26 `agent-endpoint[web]` record.
- **Outside agents use names.** The MCP server's `read_mandate` and `status` tools take an ENS name and resolve everything else.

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
| Ceiling raise requested behind a 24 h time lock | [`0xdab9e28c…`](https://sepolia.etherscan.io/tx/0xdab9e28c157b9154ae2c2fc5b907ebb3f7f97c853ec3f0a0a97a890362fe4b3b) |
| Early approve of that raise, mined and reverted `BeforeReleaseTime` | [`0x1cba2c4b…`](https://sepolia.etherscan.io/tx/0x1cba2c4b7907c4f4d103f4b6279dc7184bf7e077c7c8d6c0553ebb052eccaf37) |
| Second mandate created, accepting the first as an issuer | [`0xc88b6841…`](https://sepolia.etherscan.io/tx/0xc88b68411f91e12cf88a894f8dee0bac4f0f5af308fd65c66aeaee44220cbad7) |
| Steady enrolled there with earned trust (S = half its best window) | [`0x4f1c7521…`](https://sepolia.etherscan.io/tx/0x4f1c752176da7dab701eada22f236327a6a1afca9c747fc033fd7af3ec15513e) |

Contracts (Sepolia): gate `0x5c12f0a0eff4de6f3598810943900a1232842572`, hook `0x2b5140cade6d017ebaee56e81966fe631bbc60c0`, resolver `0x37e881a5b6cc443ccb4312edb6209478c57db9c8`. All addresses and transactions: `deployments/sepolia.json`.

## Evidence: adaptive window vs a fixed cap

`contracts/test/experiments/AdaptiveVsFixed.t.sol` runs good, careless and compromised agents for 30 epochs on the real gate, hook and a local v4 PoolManager, under three fixed caps and under Throttle. It asserts only what the data shows:

- A well-behaved agent trades **7.2×** the volume it gets under a cautious fixed cap, and keeps 83% of what an aggressive fixed cap (set at the ceiling) would allow.
- An agent that turns greedy is **suspended within one epoch** and moves one ceiling's worth (8,000 units) before that; under the aggressive fixed cap it moves 112,000.
- Under a fixed cap, a careless agent loses nothing; under Throttle its own window shrinks.
- Authority never exceeds the ceiling.

What it does **not** show is in [Limits](#limits).

```
cd contracts && forge test --match-path 'test/experiments/*' -vv
```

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
- **Slow start costs volume.** A good agent starts small; against a fixed cap set at the ceiling it trades about 16% less.
- **Epoch boundary.** An agent can use up to 2W across the end of one epoch and the start of the next.
- **Portability ignores suspension.** Earned trust is computed from the best window on the issuer mandate; whoever enrolls the agent must check its status (the ENS `throttle.status` record) first.
- **Impact refusal is rare on a deep pool.** With our pool's depth, a single swap needs far more than any window to exceed `maxImpactBps`, so the TWAP check does the real work.
- **Testnet only.** Test tokens, a pool we seeded, and a fleet we run. Nothing is deployed on mainnet.

## What is new and what is reused

New in this project: `ThrottleGate`, `ThrottleHook`, `ThrottleResolver`, the agents, relayer, MCP server, web app and scripts in this repo.

Reused: Uniswap v4 core and periphery (`BaseHook`, `PoolManager`, `PoolSwapTest`, V4Quoter on Sepolia), Bloxchain Protocol contracts and SDK (`BasicAccount`, `BasicFactory`, `GuardController`, `RuntimeRBAC`), the ENSv2 Sepolia deployment (registry, `UniversalResolver`), the ERC-8004 identity registry, OpenZeppelin, viem, the MCP TypeScript SDK.

## AI usage

Built with Claude Code. Commits that AI helped write carry an `AI-Assisted: Claude Code` trailer. Product decisions, scope, and every live transaction were approved by the human builder.

## Feedback

Builder feedback for Uniswap and Bloxchain: [FEEDBACK.md](FEEDBACK.md).

## License

MIT
