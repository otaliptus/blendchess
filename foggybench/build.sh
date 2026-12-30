#!/usr/bin/env bash
# Builds the image the players run in, and their network: it has no internet, and a relay to the models' services.
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
context=$(mktemp -d); trap 'rm -rf "$context"' EXIT
cp "$here/Dockerfile" "$context/"
cp -L "$(command -v agy)" "$context/agy"
# Codex has no switch for all of its tools. This is its own list of models with the tools taken out of it.
codex debug models | jq -c '.models |= map(. + {tool_mode: null, multi_agent_version: null, experimental_supported_tools: [],
  apply_patch_tool_type: null, supports_search_tool: false, node_repl_disabled: true})' > "$context/codex-models.json"
docker build -t foggybench:2 "$context"

# This machine has no address on the players' network, so they cannot reach it either.
docker network inspect foggybench >/dev/null 2>&1 \
  || docker network create --internal -o com.docker.network.bridge.inhibit_ipv4=true foggybench
docker rm -f foggybench-relay >/dev/null 2>&1 || true
docker create --name foggybench-relay --restart unless-stopped --network pi-lab nginx:1.29-alpine >/dev/null
docker cp "$here/relay.conf" foggybench-relay:/etc/nginx/nginx.conf
docker network connect --alias api.anthropic.com --alias chatgpt.com --alias daily-cloudcode-pa.googleapis.com --alias opencode.ai foggybench foggybench-relay
docker start foggybench-relay
