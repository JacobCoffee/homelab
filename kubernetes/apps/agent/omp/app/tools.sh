#!/bin/sh
set -eu
umask 077
mkdir -p "$HOME/work" "$HOME/.claude" "$HOME/.codex" "$HOME/.config/opencode"
# Set first-run defaults without clobbering a user's later changes.
if [ ! -e "$HOME/.claude/settings.json" ]; then
  echo '{"permissions":{"defaultMode":"default","disableBypassPermissionsMode":"disable"}}' > "$HOME/.claude/settings.json"
fi
if [ ! -e "$HOME/.codex/config.toml" ]; then
  printf '%s\n' 'approval_policy = "on-request"' 'sandbox_mode = "workspace-write"' > "$HOME/.codex/config.toml"
fi
if [ ! -e "$HOME/.config/opencode/opencode.json" ]; then
  cat > "$HOME/.config/opencode/opencode.json" <<'EOF'
{"permissions":[
  {"action":"shell","resource":"*","effect":"ask"},
  {"action":"edit","resource":"*","effect":"ask"},
  {"action":"webfetch","resource":"*","effect":"ask"}
]}
EOF
fi
# Clean up only the two obsolete, installer-owned files from the original web terminal.
cd "$HOME/.local/bin"
if echo '3af4e0be8fe93f63f91b64e8b1417a1e94a8d4ed7a72b1ab62a4dcf271bc7afa  tmux' | sha256sum --check --status 2>/dev/null; then rm tmux; fi
if echo 'e45ae1805ceb3f816e9768fbbaba05d98a2dc9c5577f66395f37660941d88e19  curl' | sha256sum --check --status 2>/dev/null; then rm curl; fi
