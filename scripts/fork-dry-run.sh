#!/usr/bin/env bash
# One-command dry run of deploy, setup and live checks on a LOCAL anvil fork of Sepolia. No live txs; writes only under $SCRATCH.
#   SCRATCH=/some/dir bash scripts/fork-dry-run.sh        (run twice to see it resume)
set -euo pipefail
cd "$(dirname "$0")/.."
SCRATCH=${SCRATCH:?set SCRATCH to a scratch directory}; PORT=${PORT:-8599}
set -a; . ./.env; set +a
mkdir -p "$SCRATCH/state"
export DEPLOYMENTS_PATH=$SCRATCH/state/sepolia.json TX_LOG_PATH=$SCRATCH/state/tx-log.md FOUNDRY_BROADCAST=$SCRATCH/broadcast
export BROADCAST_JSON=$SCRATCH/broadcast/Deploy.s.sol/11155111/run-latest.json
[ -f "$DEPLOYMENTS_PATH" ] || { cp deployments/sepolia.json "$DEPLOYMENTS_PATH"; cp docs/tx-log.md "$TX_LOG_PATH"; } # start from the real M1 spike record
export SEPOLIA_RPC_URL=http://127.0.0.1:$PORT   # overrides .env for this process tree only
scrub() { sed -E 's#https?://[^ )]+#<url>#g'; }
(set -a; . ./.env; set +a; exec anvil --fork-url "$(grep '^SEPOLIA_RPC_URL=' .env | cut -d= -f2-)" --gas-limit 200000000 --port "$PORT" --silent) >"$SCRATCH/anvil.log" 2>&1 &
ANVIL=$!; trap 'kill $ANVIL 2>/dev/null' EXIT
for i in $(seq 60); do cast chain-id --rpc-url "$SEPOLIA_RPC_URL" >/dev/null 2>&1 && break; sleep 0.5; done
for a in "$PRINCIPAL_ADDR" "$RELAYER_ADDR" "$AGENT_STEADY_ADDR"; do cast rpc anvil_setBalance "$a" 0x56BC75E2D63100000 --rpc-url "$SEPOLIA_RPC_URL" >/dev/null; done  # fork only
export STEADY_ACCOUNT=$(node -p "require('$DEPLOYMENTS_PATH').spike.account.address")
if grep -q '"deploy"' "$DEPLOYMENTS_PATH"; then echo "skip forge deploy (recorded)"; else
  (cd contracts && forge script script/Deploy.s.sol --rpc-url "$SEPOLIA_RPC_URL" --broadcast --slow 2>&1 | scrub | tail -12)
fi
node scripts/setup-mandate.js 2>&1 | scrub | tail -${TAIL:-40}
node scripts/live-checks.js 2>&1 | scrub | tail -20
node scripts/enroll-fleet.js 2>&1 | scrub | tail -20
node scripts/fork-timelock-check.js 2>&1 | scrub | tail -10
