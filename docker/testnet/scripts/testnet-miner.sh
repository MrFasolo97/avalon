#!/bin/bash
# miner.sh - Leader node entrypoint for testnet
set -euo pipefail

MINER_NAME="${NODE_OWNER}"
echo "=== Avalon Testnet - Miner: ${MINER_NAME} ==="

# Wait for config file from setup container.
#
# The per-miner JSON is written BEFORE the setup container sends its
# vote-leader transactions (setup-testnet.js writes it in the account loop, then
# votes). Starting the node as soon as the JSON exists races the election: the
# node comes up while the leader set is still the bootstrap master, caches that
# view in its schedule, and then cannot follow the rotation — the chain stalls
# with colliding possBlocks once the master steps out.
#
# `setup.env` is the last file the setup writes, after every vote has been
# mined, so it is the real completion marker.
CONFIG_FILE="/avalon/config/testnet-keys/${MINER_NAME}.json"
DONE_MARKER="/avalon/config/testnet-keys/.env"
echo "Waiting for config at $CONFIG_FILE and the setup completion marker..."
for i in $(seq 1 900); do
    if [ -f "$CONFIG_FILE" ] && [ -f "$DONE_MARKER" ]; then
        echo "Config found (setup complete)"
        export NODE_OWNER_PUB=$(node -e "console.log(require('$CONFIG_FILE').pub)")
        export NODE_OWNER_PRIV=$(node -e "console.log(require('$CONFIG_FILE').priv)")
        echo "Pub: ${NODE_OWNER_PUB:0:16}... Priv: ${NODE_OWNER_PRIV:0:8}..."
        break
    fi
    sleep 2
done

if [ -z "${NODE_OWNER_PUB:-}" ]; then
    echo "ERROR: No config found for ${MINER_NAME} at ${CONFIG_FILE}"
    exit 1
fi

rm -rf /avalon/blocks/* 2>/dev/null || true

# Patch config for testnet (delivered as a runtime overlay, never by editing
# the bind-mounted src/config.js — matches genesis.sh so every node agrees)
export CONFIG_OVERLAY="${CONFIG_OVERLAY:-/avalon/config/testnet-keys/testnet-overlay.json}"
node /avalon/scripts/patch-config-testnet.js

echo "Starting Avalon node..."
cd /avalon
exec node --stack-size=65500 src/main
