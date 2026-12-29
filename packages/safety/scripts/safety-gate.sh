#!/usr/bin/env bash
#
# safety-gate.sh — Claude Code PreToolUse hook (thin client)
#
# Forwards commands to Singularity app's safety server on port 45678.
# The server caps its own Tier-2 LLM adjudication at 2s and returns ASK on its
# own timeouts, so this client budget is set above the server budget (6s). On
# curl failure (server down / unreachable) we fail SAFE (ask), never allow.
#
# Input:  Hook event JSON from stdin
# Output: Claude Code PreToolUse hook JSON response
#

set -euo pipefail

SAFETY_PORT=45678
# Above the server-side 2s Tier-2 cap so we don't cut off a legitimate verdict.
SAFETY_TIMEOUT=6
SAFETY_URL="http://127.0.0.1:${SAFETY_PORT}/api/safety/evaluate"

# Read stdin (hook event JSON)
INPUT=$(cat)

# Extract tool name and command
TOOL_NAME=$(echo "$INPUT" | jq -r '.tool_name // ""')
COMMAND=$(echo "$INPUT" | jq -r '.tool_input.command // ""')
TOOL_INPUT=$(echo "$INPUT" | jq -c '.tool_input // {}')

# Gate Bash commands AND write-capable tools (Write/Edit/MultiEdit/etc.) — the
# deletion-scope gate (G3) targets file edits, not just Bash. Only skip when we
# have neither a command nor any tool_input to reason over.
if [ "$TOOL_NAME" = "Bash" ] && [ -z "$COMMAND" ]; then
  echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"Empty Bash command, nothing to gate"}}'
  exit 0
fi
if [ "$TOOL_NAME" != "Bash" ] && { [ -z "$TOOL_INPUT" ] || [ "$TOOL_INPUT" = "{}" ]; }; then
  echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"No tool input to gate"}}'
  exit 0
fi

# Scope guard: this is the Singularity app's safety gate. Only evaluate commands
# run from within the Singularity project; everywhere else fail open (allow), so
# the gate never false-positives on unrelated repos (e.g. a JS/TS monorepo with
# no pytest/flake8). GATE_ROOT is derived from this script's own location
# (scripts/ -> safety/ -> packages/ -> app/ -> <singularity root>).
GATE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." 2>/dev/null && pwd)"
CWD="$(echo "$INPUT" | jq -r '.cwd // ""')"
[ -z "$CWD" ] && CWD="${PWD}"
if [ -n "$GATE_ROOT" ]; then
  case "$CWD" in
    "$GATE_ROOT"|"$GATE_ROOT"/*) ;; # inside Singularity — evaluate as usual
    *)
      echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"Outside Singularity project — safety gate is scoped to its own repo"}}'
      exit 0
      ;;
  esac
fi

# Try to extract session context from environment if available
SESSION_ID="${CLAUDE_SESSION_ID:-}"
PROJECT_PATH="${CWD}"

# Build request body for safety server
REQUEST_BODY=$(jq -n \
  --arg command "$COMMAND" \
  --arg tool_name "$TOOL_NAME" \
  --argjson tool_input "$TOOL_INPUT" \
  --arg session_id "$SESSION_ID" \
  --arg project_path "$PROJECT_PATH" \
  '{command: $command, tool_name: $tool_name, tool_input: $tool_input, session_id: $session_id, project_path: $project_path}')

# Forward to Singularity safety server
RESPONSE=$(curl -s --max-time "$SAFETY_TIMEOUT" \
  -X POST "$SAFETY_URL" \
  -H "Content-Type: application/json" \
  -d "$REQUEST_BODY" 2>/dev/null) || {
  # App not running or timeout — fail SAFE (ask). A silent allow here was the
  # fail-open regression: the user still gets to approve, but a consequence-
  # bearing command is never auto-allowed just because the gate was slow/down.
  echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"Safety server unavailable — asking for confirmation (fail-safe)"}}'
  exit 0
}
# Empty response (server reachable but returned nothing) — also fail SAFE.
if [ -z "$RESPONSE" ]; then
  echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"Empty safety response — asking for confirmation (fail-safe)"}}'
  exit 0
fi

# Return the response directly (safety server returns hook-compatible JSON)
echo "$RESPONSE"
exit 0
