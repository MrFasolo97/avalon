#!/bin/bash
# reset-and-run.sh — bring the drill testnet up from a known-clean state and
# run the full drill matrix, in ONE pass, with no manual intervention between
# steps.
#
# Why this exists: running the matrix by hand after ad-hoc `docker rm -f`,
# `docker compose up` and `docker restart` has repeatedly produced unusable
# environments:
#   * a container force-removed and re-added ends up OFF the compose network
#     (`dns lookup failed for bootstrap`), so it never joins consensus;
#   * re-running `docker compose up` after the setup container finished
#     re-creates/renames containers (they come back as `<hash>_avalon-drills-*`
#     in state `Created`);
#   * a stack that has been up for hours accumulates `leaderHealth` streaks, so
#     G1/G2/G3 fail on a jailed leader that has nothing to do with the code.
#
# This script does the whole sequence deterministically and refuses to start the
# matrix unless the net is verifiably healthy.
#
# Usage:
#   bash reset-and-run.sh              # reset, verify, run G1-G14 (-long)
#   SKIP_RESET=1 bash reset-and-run.sh # reuse the running stack, just verify+run
#   MATRIX_ARGS="" bash reset-and-run.sh  # fast drills only (no G2/G3/G4)
#   RESET_ONLY=1 bash reset-and-run.sh # reset + verify only; the matrix runner
#                                      # uses this to rebuild between drills
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
source "$SCRIPT_DIR/lib.sh"

PROJECT="avalon-drills"
COMPOSE_ARGS=(-p "$PROJECT" -f "$COMPOSE_DIR/docker-compose.yml" -f "$COMPOSE_DIR/docker-compose.drills.yml")
EXPECTED_NODES=(avalon-drills-bootstrap "${LEADERS[@]}" "${STANDBYS[@]}")
MATRIX_ARGS="${MATRIX_ARGS---long}"

fatal() { echo "[reset] FATAL: $*" >&2; exit 1; }

# How far behind the bootstrap a node may be and still count as "ready".
READY_LAG="${READY_LAG:-3}"

# ---------------------------------------------------------------------------
# 1. Reset to an empty project
# ---------------------------------------------------------------------------
reset_project() {
    # RESET_ONLY=1 means "rebuild the stack for the NEXT drill", so the caller is
    # run-all-drills.sh itself: killing it here would abort the matrix.
    if [ "${RESET_ONLY:-0}" != "1" ]; then
        log "reset: stopping the drill suite if running"
        pkill -f 'run-all-drills' 2>/dev/null || true
        pkill -f 'G[0-9].*\.sh' 2>/dev/null || true
        sleep 2
    fi

    log "reset: compose down (volumes + orphans)"
    docker compose "${COMPOSE_ARGS[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
    sleep 3

    # Anything still around is a leftover the daemon refused to reap.
    local left
    left=$(docker ps -aq --filter "name=${PROJECT}" 2>/dev/null)
    if [ -n "$left" ]; then
        log "reset: force-removing $(echo "$left" | wc -l | tr -d ' ') leftover container(s)"
        # shellcheck disable=SC2086
        docker rm -f $left >/dev/null 2>&1 || true
    fi
    docker volume ls -q --filter "name=${PROJECT}" 2>/dev/null | xargs -r docker volume rm >/dev/null 2>&1 || true
    docker network ls -q --filter "name=${PROJECT}" 2>/dev/null | xargs -r docker network rm >/dev/null 2>&1 || true

    local c v
    c=$(docker ps -aq --filter "name=${PROJECT}" 2>/dev/null | wc -l | tr -d ' ')
    v=$(docker volume ls -q --filter "name=${PROJECT}" 2>/dev/null | wc -l | tr -d ' ')
    [ "$c" = "0" ] || fatal "reset left $c container(s) behind"
    [ "$v" = "0" ] || fatal "reset left $v volume(s) behind"
    log "reset: project is empty (0 containers, 0 volumes)"
}

# ---------------------------------------------------------------------------
# 2. One single `up`. Never call it again afterwards.
# ---------------------------------------------------------------------------
start_project() {
    log "start: docker compose up (single call)"
    docker compose "${COMPOSE_ARGS[@]}" up -d >/dev/null 2>&1 || true

    # mongodb gates every other service through `condition: service_healthy`.
    local deadline=$((SECONDS + 180))
    while [ $SECONDS -lt $deadline ]; do
        local st
        st=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' avalon-drills-mongodb2 2>/dev/null)
        [ "$st" = "healthy" ] && break
        sleep 5
    done
    [ "$st" = "healthy" ] || fatal "mongodb never became healthy"
    log "start: mongodb healthy"

    # `up` can leave services in `Created` when the health gate trips mid-way.
    # `docker start` is safe here: it does NOT re-create or re-network anything.
    local c
    for c in "${EXPECTED_NODES[@]}" avalon-drills-mongodb2 avalon-drills-setup; do
        docker inspect "$c" >/dev/null 2>&1 || fatal "container $c was never created"
        if ! docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null | grep -q true; then
            log "start: starting $c (it was Created/Exited)"
            docker start "$c" >/dev/null 2>&1 || true
        fi
    done
}

# ---------------------------------------------------------------------------
# 3. Wait for setup, then for every node to be up, on-network and synced
# ---------------------------------------------------------------------------
wait_setup() {
    log "setup: waiting for the setup container to finish"
    local deadline=$((SECONDS + 600))
    while [ $SECONDS -lt $deadline ]; do
        local st
        st=$(docker inspect -f '{{.State.Status}}' avalon-drills-setup 2>/dev/null)
        if [ "$st" = "exited" ]; then
            local code
            code=$(docker inspect -f '{{.State.ExitCode}}' avalon-drills-setup 2>/dev/null)
            [ "$code" = "0" ] || fatal "setup exited with code $code"
            log "setup: done"
            return 0
        fi
        # The chain has to exist before setup can vote; do not spin forever on a
        # bootstrap that never produced.
        local h
        h=$(get_height)
        [ $((SECONDS % 60)) -lt 5 ] && log "setup: still running (bootstrap height ${h:-?})"
        sleep 10
    done
    fatal "setup did not finish within 600s"
}

verify_topology() {
    log "topology: checking every node is attached to ${PROJECT}_default"
    local c bad=0
    for c in "${EXPECTED_NODES[@]}"; do
        local nets
        nets=$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$c" 2>/dev/null)
        if ! echo "$nets" | grep -q "${PROJECT}_default"; then
            log "topology: $c is NOT on ${PROJECT}_default (has: ${nets:-none})"
            bad=1
        fi
    done
    [ "$bad" = "0" ] || fatal "a node is detached from the compose network; that node can never join consensus"
    log "topology: all ${#EXPECTED_NODES[@]} nodes are on the network"
}

wait_synced() {
    log "sync: waiting for all nodes to answer and match the bootstrap"
    # Capture the target once. Re-reading the moving head on every poll made a
    # lagging node fail to "converge" forever on a fast chain (480 s reset abort,
    # e.g. before G10/G13). The drill only needs a common known height; the
    # per-drill agreement helpers still compare the canonical hash.
    local target
    target=$(get_height)
    while [ -z "$target" ] || [ "$target" = "0" ]; do
        sleep 5
        target=$(get_height)
    done
    local deadline=$((SECONDS + 480))
    while [ $SECONDS -lt $deadline ]; do
        local c all_ok=1
        for c in "${EXPECTED_NODES[@]}"; do
            local h
            h=$(api_get "$c" "/count" | grep -oP '"count":\s*\K[0-9]+' || echo "")
            if [ -z "$h" ] || [ "$h" -lt "$target" ] 2>/dev/null; then
                all_ok=0
                break
            fi
        done
        if [ "$all_ok" = "1" ]; then
            log "sync: all ${#EXPECTED_NODES[@]} nodes reached #${target}"
            return 0
        fi
        sleep 10
    done
    fatal "nodes did not reach #${target} within 480s"
}

verify_leader_health() {
    log "health: checking no leader is jailed or absent"
    local deadline=$((SECONDS + 180))
    while [ $SECONDS -lt $deadline ]; do
        local cons bad
        cons=$(get_consensus)
        bad=$(echo "$cons" | python3 -c "
import json,sys
d=json.load(sys.stdin)
lh=d.get('leaderHealth',{})
bad=[k for k,v in lh.items() if v.get('jailed') or v.get('absent')]
elig=d.get('eligibleCount')
print(','.join(bad) + '|' + str(elig))
" 2>/dev/null)
        local names="${bad%%|*}"
        local elig="${bad##*|}"
        if [ -z "$names" ] && [ "$elig" = "5" ]; then
            log "health: clean (no jailed/absent leaders, eligible=5)"
            return 0
        fi
        log "health: waiting (absent/jailed: ${names:-none}, eligible=${elig:-?})"
        sleep 15
    done
    fatal "leader health never settled; the matrix would fail on state left by the reset"
}

# ---------------------------------------------------------------------------
# 4. Run the matrix once
# ---------------------------------------------------------------------------
run_matrix() {
    log "matrix: starting (args: ${MATRIX_ARGS:-none})"
    local report="/tmp/matrix-$(date +%Y%m%d-%H%M%S).log"
    log "matrix: report -> $report"
    # shellcheck disable=SC2086
    bash "$SCRIPT_DIR/run-all-drills.sh" $MATRIX_ARGS 2>&1 | tee "$report"
    local rc=${PIPESTATUS[0]}
    log "matrix: finished rc=$rc"
    grep -E 'Drill suite complete|PASSED:|FAILED:|✗' "$report" | tail -20
    return "$rc"
}

main() {
    log "=== reset-and-run: commit $(git -C "$COMPOSE_DIR/../.." rev-parse --short HEAD 2>/dev/null || echo unknown) ==="
    # RESET_ONLY=1 is the matrix's "rebuild for the next drill" mode: it always
    # resets, even when the outer invocation set SKIP_RESET=1 just to reuse the
    # stack for the first drill. Otherwise the inherited SKIP_RESET silently
    # turns every option-1 rebuild into a no-op.
    if [ "${SKIP_RESET:-0}" != "1" ] || [ "${RESET_ONLY:-0}" = "1" ]; then
        reset_project
        start_project
        wait_setup
    else
        log "reset: skipped (SKIP_RESET=1)"
    fi
    verify_topology
    wait_synced
    verify_leader_health
    if [ "${RESET_ONLY:-0}" = "1" ]; then
        log "reset-only: stack is clean and healthy, not running the matrix"
        return 0
    fi
    run_matrix
}

main "$@"
