#!/bin/sh
set -eu
umask 077
cd "$HOME/work"
case "$1" in
  install)
    mkdir -p "$HOME/.omp/agent" "$HOME/.local/state"
    for tool in omp claude codex opencode; do
      herdr integration install "$tool"
    done
    # Heeler 0.1.28 build 83. A stale plugins.json alone doesn't mean hooks still exist.
    ref=00b8cd82dc8ae25fd03756d12f31b30045de319f
    installed() {
      herdr plugin list --json | python3 -c '
import json, sys
plugins = json.load(sys.stdin)["result"]["plugins"]
sys.exit(not any(p["plugin_id"] == "heeler" and p["enabled"] and not p.get("warnings")
                 and p["source"].get("resolved_commit") == sys.argv[1] for p in plugins))' "$ref"
    }
    if ! installed; then
      npm_config_ignore_scripts=true npm_config_audit=false herdr plugin install ZingerLittleBee/Heeler/plugin --ref "$ref" --yes
      installed
    fi
    ;;
  start)
    herdr server >"$HOME/.local/state/heeler-server.log" 2>&1 &
    server=$!
    trap 'kill "$server" 2>/dev/null || true' EXIT
    for _ in $(seq 50); do
      if herdr status server --json | python3 -c 'import json,sys; sys.exit(not json.load(sys.stdin)["running"])'; then break; fi
      kill -0 "$server"
      sleep 0.2
    done
    # Herdr restores existing workspaces and resumes the matching native conversation.
    count=$(herdr workspace list | python3 -c 'import json, sys; print(len(json.load(sys.stdin)["result"]["workspaces"]))')
    if [ "$count" -eq 0 ]; then
      pane=$(herdr workspace create --cwd "$HOME/work" --label omp | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["root_pane"]["pane_id"])')
      herdr agent start omp --kind omp --pane "$pane" -- -c
    fi
    wait "$server"
    ;;
  *) exit 2 ;;
esac
