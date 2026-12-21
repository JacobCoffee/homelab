#!/bin/bash
# Herdr owns the panes. Both clients see the same server and persistent history.
set -eu
umask 077
BIN_DIR="$HOME/.local/bin"
WORK_DIR="$HOME/work"
mkdir -p "$WORK_DIR"

# Use the client bundled with this exact ttyd build, plus the keys missing on iOS keyboards.
ttyd -i 127.0.0.1 -p 17681 /bin/false &
bootstrap=$!
trap 'kill "$bootstrap"' EXIT
curl -fsS --compressed --retry 2 --retry-connrefused http://127.0.0.1:17681/ -o /tmp/stock.html
kill "$bootstrap"
trap - EXIT
python3 - <<'PY'
from pathlib import Path
page = Path("/tmp/stock.html").read_text()
keys = Path("/opt/omp-scripts/phone.html").read_text()
viewport = '<meta name="viewport" content="width=device-width, initial-scale=1">'
Path("/tmp/index.html").write_text(page.replace("<head>", "<head>" + viewport, 1).replace("</body></html>", keys + "</body></html>"))
PY

LD_LIBRARY_PATH=/opt/ssh/usr/lib/x86_64-linux-gnu /opt/ssh/usr/sbin/sshd -D -e -f /opt/omp-scripts/sshd_config &
ssh_pid=$!
sh /opt/omp-scripts/heeler.sh start &
herdr_pid=$!
"$BIN_DIR/ttyd" \
  --interface 127.0.0.1 \
  --port 7681 \
  --writable \
  --check-origin \
  --max-clients 4 \
  --cwd "$WORK_DIR" \
  --client-option titleFixed=omp \
  --index /tmp/index.html \
  --client-option disableResizeOverlay=true \
  --client-option 'theme={"background":"#0b0f14","foreground":"#e6edf3"}' \
  "$BIN_DIR/herdr" &
web_pid=$!
trap 'herdr server stop || true; kill "$ssh_pid" "$web_pid" "$herdr_pid" 2>/dev/null || true' EXIT
trap 'exit 0' TERM INT
wait -n "$ssh_pid" "$web_pid" "$herdr_pid"
