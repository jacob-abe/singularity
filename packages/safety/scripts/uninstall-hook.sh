#!/usr/bin/env bash
#
# uninstall-hook.sh — Remove safety-gate.sh from Claude Code hooks
#

set -euo pipefail

CLAUDE_DIR="${HOME}/.claude"
SETTINGS_FILE="${CLAUDE_DIR}/settings.json"

if [ ! -f "$SETTINGS_FILE" ]; then
  echo "No settings file found at $SETTINGS_FILE — nothing to uninstall."
  exit 0
fi

# Remove hook entries that reference safety-gate.sh
TEMP_FILE=$(mktemp)
jq '
  if .hooks.PreToolUse then
    .hooks.PreToolUse |= map(
      .hooks |= map(select(.command | contains("safety-gate.sh") | not))
    ) |
    .hooks.PreToolUse |= map(select(.hooks | length > 0))
  else
    .
  end
' "$SETTINGS_FILE" > "$TEMP_FILE"
mv "$TEMP_FILE" "$SETTINGS_FILE"

echo "Safety gate hook removed from $SETTINGS_FILE"

# Clean up log directory (optional)
LOG_DIR="${HOME}/.singularity/safety-logs"
if [ -d "$LOG_DIR" ]; then
  echo "Decision logs remain at: $LOG_DIR"
  echo "To remove logs: rm -rf $LOG_DIR"
fi
