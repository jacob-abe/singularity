#!/usr/bin/env bash
#
# install-hook.sh — Register safety-gate.sh as a Claude Code PreToolUse hook
#
# Writes to ~/.claude/settings.json (user-level settings)
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
GATE_SCRIPT="${SCRIPT_DIR}/safety-gate.sh"
CLAUDE_DIR="${HOME}/.claude"
SETTINGS_FILE="${CLAUDE_DIR}/settings.json"

if [ ! -f "$GATE_SCRIPT" ]; then
  echo "Error: safety-gate.sh not found at $GATE_SCRIPT"
  exit 1
fi

# Ensure .claude directory exists
mkdir -p "$CLAUDE_DIR"

# Create or update settings.json
if [ -f "$SETTINGS_FILE" ]; then
  # Check if hook already registered
  if jq -e '.hooks.PreToolUse[]?.hooks[]? | select(.command | contains("safety-gate.sh"))' "$SETTINGS_FILE" >/dev/null 2>&1; then
    echo "Safety gate hook is already registered in $SETTINGS_FILE"
    exit 0
  fi

  # Add hook to existing settings
  TEMP_FILE=$(mktemp)
  jq --arg cmd "bash ${GATE_SCRIPT}" '
    .hooks //= {} |
    .hooks.PreToolUse //= [] |
    .hooks.PreToolUse += [{
      "matcher": "Bash",
      "hooks": [{
        "type": "command",
        "command": $cmd,
        "timeout": 5
      }]
    }]
  ' "$SETTINGS_FILE" > "$TEMP_FILE"
  mv "$TEMP_FILE" "$SETTINGS_FILE"
else
  # Create new settings file with hook
  jq -n --arg cmd "bash ${GATE_SCRIPT}" '{
    "hooks": {
      "PreToolUse": [{
        "matcher": "Bash",
        "hooks": [{
          "type": "command",
          "command": $cmd,
          "timeout": 5
        }]
      }]
    }
  }' > "$SETTINGS_FILE"
fi

echo "Safety gate hook installed successfully."
echo "Hook script: $GATE_SCRIPT"
echo "Settings file: $SETTINGS_FILE"
echo ""
echo "The hook will evaluate all Bash commands before execution."
echo "To uninstall, run: bash ${SCRIPT_DIR}/uninstall-hook.sh"
