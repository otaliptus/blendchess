#!/usr/bin/env bash
# Plays a Foggy Bench run inside a tmux session, so it can be watched and stopped from a terminal.
#
#   foggybench/tmux-arena.sh [config.json] [session name]
#
# Window "play": the runner, one line per turn. Ctrl-C once lets the running games finish and
# starts no new ones; Ctrl-C twice stops at once. Window "table": the standings and the matrix,
# refreshed every 15 seconds. Starting it again continues the same run.
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
config=${1:-$here/configs/cup.json}
session=${2:-foggy}
node=${NODE:-$(command -v node)}
name=$("$node" -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(String(c.name||"run").replace(/[^A-Za-z0-9._-]+/g,"-"))' "$config")
log=$HOME/.cache/foggybench/$name.log
mkdir -p "$(dirname "$log")"
if tmux has-session -t "$session" 2>/dev/null; then
    echo "tmux session $session exists already: tmux attach -t $session" >&2
    exit 1
fi
tmux new-session -d -s "$session" -n play -x 200 -y 50 \
    "cd '$here/..' && '$node' foggybench/run.mjs '$config' --moves 2>&1 | tee -i -a '$log'; echo; echo 'The run has ended. Press Enter to close this window.'; read"
tmux new-window -d -t "$session:" -n table \
    "cd '$here/..' && watch -t -n 15 \"'$node' foggybench/run.mjs standings foggybench/results/$name 2>/dev/null || echo 'No results yet.'\""
echo "Started. Look at it with: tmux attach -t $session   (or, inside tmux: tmux switch-client -t $session)"
