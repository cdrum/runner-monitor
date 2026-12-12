#!/bin/bash
# Install (or remove) Runner Monitor as a macOS LaunchAgent so it starts at login
# and is restarted if it crashes.
#   ./scripts/install-agent.sh            install / update
#   ./scripts/install-agent.sh uninstall  remove
set -euo pipefail

LABEL="com.local-runner-monitor"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG_DIR="${RUNNER_MONITOR_HOME:-$HOME/.local-runner-monitor}/logs"

if [[ "$(uname)" != "Darwin" ]]; then
  echo "This script is for macOS. On Linux, run 'node server.js' from a systemd user unit." >&2
  exit 1
fi

if [[ "${1:-}" == "uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL"
  exit 0
fi

NODE="$(command -v node || true)"
[[ -z "$NODE" ]] && { echo "node not found on PATH" >&2; exit 1; }
mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$ROOT/server.js</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$(dirname "$NODE"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>StandardOutPath</key><string>$LOG_DIR/monitor.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/monitor.log</string>
</dict>
</plist>
PLIST

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
PORT="$(grep -E '^PORT=' "$ROOT/.env" 2>/dev/null | cut -d= -f2)"
echo "Installed $LABEL — dashboard at http://localhost:${PORT:-8737}"
echo "Logs: $LOG_DIR/monitor.log"
