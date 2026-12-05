# Builder feedback

Feedback from building Throttle on Ethereum Sepolia with Uniswap v4 and Bloxchain Protocol. Each item is something we hit while building, with what it cost us and what would have helped.

## Uniswap

### v4 hooks and packages
- **`@uniswap/v4-periphery` 1.0.3 bundles its own `lib/v4-core`, permit2 and solmate inside the npm package.** Foundry's auto-remapping then resolved `v4-core/` to the bundled copy, and v4-core's context remapping pointed `forge-std` at a missing `lib/forge-std`, which broke `test/utils/Deployers.sol`. Workaround: explicit remappings that pin every import to `node_modules/@uniswap/v4-core`. A note in the periphery README on how to consume it from npm with Foundry would save the first hour.
- **`BaseHook` location.** Guides import it from `src/base/hooks/` or from OpenZeppelin's `uniswap-hooks`. In 1.0.3 it lives at `src/utils/BaseHook.sol`. One canonical import path in the hooks docs would help.
- **Two revert shapes reach the caller of `unlock`.** A hook revert arrives wrapped as `CustomRevert.WrappedError(target, selector, reason, details)`, while a revert from the caller's own `unlockCallback` bubbles unwrapped. Any integrator that classifies failures (we refund the input and attribute market vs agent faults) has to decode both. A short "handling hook reverts" section with this example would help.
- **No built-in TWAP in v4.** Every hook that needs manipulation resistance re-implements an observation ring. Getting attribution right is subtle: a forward-weighted ring can lock a hook-gated pool after a lasting price move. We ended up with v3-style backward weighting plus the live spot. A reference oracle hook (or a documented pattern) would prevent this class of bug.

### Uniswap API on Sepolia
- The docs list Ethereum Sepolia (11155111) as supported, and a control quote WETH→USDC on Sepolia returned 200 with a v3 route, so key and chain worked.
- **Our hooked v4 pool could not be quoted.** Every `/v1/quote` for our tUSD/tWETH v4 pool (custom hook, live liquidity, filling through PoolManager all day) returned 404 `NoRouteFoundError`, with `protocols: ["V4"]` plus `V4_HOOKS_INCLUSIVE`, `V4_HOOKS_ONLY`, and all protocols, small amounts in both directions. requestIds: `a2650821e78acb6bf35ea9e5a651f66e`, `46f6a1ce5e324d1ba6f97ed32aa438a8`, `0d100fa116d904e444a18e319a39989f`, `b49cd6dc2d49f1f4157d6ca1470dbec3`, `91ee76b96f4949e74483bdf35387013d`.
- **Rechecked about 1.5 days later (2026-12-05):** the same three variants still returned 404 `NoRouteFoundError` (requestIds `c81ce7b7256bb7c91e1dbfafc6a86327`, `6b82bb035a508ddf5abd9fa8d54f523f`, `43408b265608370aee5fbdef3683ff1b`), while the WETH→USDC control still returned 200. So it is not a delay of a few hours.
- **Cause, found in the router source:** `HOOKS_ADDRESSES_ALLOWLIST[ChainId.SEPOLIA]` in `Uniswap/uniroute-public` (`src/lib/poolCaching/util/hooksAddressesAllowlist.ts`) is `[ADDRESS_ZERO, GRO_PERMISSIONED_HOOK_ON_SEPOLIA]`, so the router skips every other hooked pool on Sepolia, and the help article "Routing for hooked pools" says listing is a manual review. The API's own docs and the 404 don't say this: `NoRouteFoundError` reads like missing liquidity, and `V4_HOOKS_ONLY` reads like it should include any hook.
- **Ask:** return a distinct error (e.g. "pool's hook is not allowlisted for routing") instead of `NoRouteFoundError`; mention the allowlist on the API's v4 and hooks pages; and let testnet hooks be quoted without review, since testnets are where hook builders try the API first. Until then our agents quote with the on-chain V4Quoter.
- The developer dashboard shows the rate limit (6 RPS) and request success rate clearly, which made it easy to confirm the failures were real.

## Bloxchain Protocol

### What worked well
- Per-selector permissions plus target allowlists made "the agent may call `gate.swap` and nothing else" a few lines of configuration, and the rejection errors (`ResourceNotFound`, `TargetNotWhitelisted`, `SignerNotAuthorized`) made allowed vs rejected actions easy to show on Etherscan.
- The meta-transaction split (Owner or agent signs, broadcaster submits) fitted an agent fleet well: agents never hold gas.

### Friction
- **Mint gas guidance conflicts.** `BasicFactory` NatSpec says to send mints with a 16,777,216 gas limit (EIP-7825 cap). The official addresses JSON overlays Sepolia with `sendWithGasLimit` 100,000,000, and a real mint used about 76.7M gas. Please state which one applies, and why, in the factory docs.
- **Time-lock bounds are 1 to 90 days in `BasicAccount`.** Good for treasury safety, but there is no way to configure a short review window (minutes) for agent operations, so the "held" lane in our demo relies on the Owner-signed meta-approve path, which skips the time lock by design. That skip is correct but surprising; it deserves a sentence in the docs.
- **No ERC-1271 on `BasicAccount`** (`isValidSignature` reverts `NotSupported`). A Bloxchain account therefore cannot sign off-chain consents, so it cannot be listed with a verified proof under ENS ENSIP-28 (name-owned accounts), and it cannot use Permit2 or EIP-712 flows that check contract signatures. An optional 1271 that validates an Owner signature would unlock these.
- **Extending `BasicAccount` is awkward.** Its constructor calls `_disableInitializers()`, so a subclass cannot be deployed and initialized directly; it has to be cloned and initialized. A documented extension pattern (or a factory method for custom implementations) would help teams that want to add a capability.
- **`COMPLETED` only means the target call did not revert.** The outer transaction succeeds even when the inner call fails, which is recorded as `FAILED` with the revert in `TxExecutionResult(txId, result)`. Every integrator must check events and balances, not the receipt status. A typed helper in the SDK that returns the decoded inner result would make this safer.
- **Register before grant.** `REGISTER_FUNCTION` (guard batch) must be mined before `ADD_FUNCTION_TO_ROLE` (role batch), otherwise the second batch reverts `ResourceNotFound(bytes32(selector))`. This forces two transactions per configuration change; the docs could say so up front, or the batch could accept both in order.
- **Relayer safety.** A relayer that pays gas for any account that "has BROADCASTER_ROLE" can be drained by a contract that fakes `hasRole`. We check that the account's runtime code hash equals the official clone's. A view on the factory such as `isClone(address)` would make this check standard.
- **SDK gaps.** There is no wrapper for `executeGuardConfigBatch`; we encode it with `guardConfigBatchExecutionParams` by hand. Payments are disabled in `BasicAccount`, which is fine, but the SDK still exposes payment fields that must be zero.
- **Version timing.** `@bloxchain/contracts` 2.0.0 and the SDK 2.0.2 became the install line days before the event, and 1.x does not match the official deployments. A short migration note pinned in the README would help anyone who installed 1.x from older examples.
