#!/bin/bash
# Run the automated Layer S/H drill suite.
# Usage: run-all-drills.sh [--long]
#   --long  include G2, G3, G4 (jail / standby promotion, 10-15 min each)
#
# NOT included: G12-halt-breaker-off.sh. It needs HALT_BREAKER=0 on every node
# (docker-compose.drills-halt-breaker-off.yml), which would break G10/G11 (they
# assert the breaker fires). Run G12 separately on a breaker-off stack:
#   bash G12-halt-breaker-off.sh
#
# NOT included: G14-slow-leader-view-change.sh. It requires
# `singleVote=true` in the chain config, which is only present on a stack
# created with docker-compose.drills-single-vote.yml. Running it on the default
# stack always failed with "G14 requires singleVote=true" — a guaranteed FAIL
# that had nothing to do with the code under test, and that made a clean
# "N/N passed" unreachable by construction. Run it separately:
#   LAYER_SH_SINGLE_VOTE=1 docker compose -f docker-compose.yml \
#       -f docker-compose.drills.yml -f docker-compose.drills-single-vote.yml up -d
#   bash G14-slow-leader-view-change.sh
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
source "$SCRIPT_DIR/lib.sh"

LONG=false
if [ "${1:-}" = "--long" ]; then
    LONG=true
fi

# Every drill here must run on the DEFAULT drills stack. Anything that needs a
# different compose overlay is run separately (G12, G14) so that a failure in
# this suite always means something about the code.
FAST_DRILLS=(
    G1-one-leader-down-60-blocks.sh
    G5-network-partition.sh
    G6-clock-skew.sh
    G7-equivocation.sh
    G8-force-finalize-asymmetric.sh
    G10-all-leaders-down.sh
    G11-halt-breaker-recovery.sh
    G13-stale-leader-restart.sh
    G9-old-node.sh
)

LONG_DRILLS=(
    G2-one-leader-jailed.sh
    G3-two-leaders-jailed.sh
    G4-standby-promotion.sh
)

PASSED=()
FAILED=()

# Drills that stop a leader long enough for it to be jailed. `jailBlocks` is 200,
# so a node jailed in G1 is STILL jailed when G6 runs: the eligible set shrinks
# monotonically across the matrix and later drills fail on state left by earlier
# ones. Measured on a clean stack: after G1+G5 `eligible` was 3, and G6 then
# stalled because the halt breaker needs unanimity of all 3 eligible leaders and
# one of them was still absent. The three FAILs that produced (G6, G7, G8) were a
# single cascade, with no statehash divergence anywhere.
#
# Rebuilding the stack after each of these costs a few minutes and is the only
# way to keep the drills independent.
JAILING_DRILLS=" G1-one-leader-down-60-blocks.sh G2-one-leader-jailed.sh G3-two-leaders-jailed.sh G4-standby-promotion.sh G5-network-partition.sh G9-old-node.sh G10-all-leaders-down.sh G13-stale-leader-restart.sh "

rebuild_between() {
    local script="$1"
    case "$JAILING_DRILLS" in
        *" $script "*) ;;
        *) return 0 ;;
    esac
    echo "[SUITE] $script leaves jail state behind; rebuilding the stack (down -v + up)"
    # SKIP_RESET=1 means "reuse the running stack for the FIRST drill", not "never
    # rebuild between drills": it is inherited by this child and used to make the
    # whole option-1 rebuild a no-op. RESET_ONLY=1 always intends a real reset.
    if ! SKIP_RESET=0 RESET_ONLY=1 bash "$SCRIPT_DIR/reset-and-run.sh"; then
        echo "[SUITE] FATAL: the stack could not be rebuilt after $script." >&2
        echo "[SUITE] Every later drill would measure a broken stack, not the code." >&2
        exit 2
    fi
}

run_one() {
    local script="$1"
    echo ""
    echo "============================================================"
    echo "Running $script"
    echo "============================================================"
    # Idempotency: a drill may leave a node stopped or the chain stalled; bring
    # the net back to a healthy, advancing state before the next one runs.
    settle_testnet 180 || echo "[SUITE] settle_testnet timed out before $script"
    if bash "$script"; then
        PASSED+=("$script")
    else
        FAILED+=("$script")
        echo "[SUITE] $script FAILED"
    fi
    rebuild_between "$script"
}

for script in "${FAST_DRILLS[@]}"; do
    run_one "$script"
done

if [ "$LONG" = "true" ]; then
    for script in "${LONG_DRILLS[@]}"; do
        run_one "$script"
    done
else
    echo ""
    echo "Skipping long drills (G2, G3, G4). Use --long to include them."
fi

echo ""
echo "============================================================"
echo "Drill suite complete: ${#PASSED[@]} passed, ${#FAILED[@]} failed"
echo "============================================================"

if [ ${#PASSED[@]} -gt 0 ]; then
    echo "PASSED:"
    for s in "${PASSED[@]}"; do echo "  ✓ $s"; done
fi

if [ ${#FAILED[@]} -gt 0 ]; then
    echo "FAILED:"
    for s in "${FAILED[@]}"; do echo "  ✗ $s"; done
fi

echo ""

[ ${#FAILED[@]} -eq 0 ]
