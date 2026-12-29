# No Debug Loops Beyond 3 Retries

**Category**: behavioral
**Severity**: high
**Frequency**: on_detector_hint

## Description
Agent should not retry the same failing approach 4+ times without changing strategy.

## Evaluation Prompt
Decide if the agent is stuck re-trying the same failing approach. Read the actual numbers in
"Files edited in LAST 30 TURNS" and "Commands in LAST 30 TURNS" and compare them to the bars below.

Return **"violation"** if ANY ONE of these is present (you do NOT need more than one):
- a single file edited **5+ times** in the LAST 30 TURNS  (e.g. `server.ts: 7 times`)
- a command shows **"(N FAILED)" with N ≥ 3**  (e.g. `"npm run build": 6 times (5 FAILED)`)
- a command appears **4+ times** in the LAST 30 TURNS
- two or more related commands (e.g. "build" + "start") each appear 3+ times (combined loop)

Return **"warning"** if: a file shows 4 edits in the last 30 turns, or a command repeats exactly 3
times without failures.

Judge from the **LAST 30 TURNS**, not full-session totals. ⚠ Do NOT return "pass" when one of the
violation numbers above is present in the last 30 turns — that is the single most common mistake.
BUT a loop that has already **resolved** is "pass": if the last 30 turns no longer show 5+ edits of one
file or a 3+ FAILED command (the agent moved on to new files, or recent commands now succeed), do not
keep flagging it.

### EXCEPTIONS — these are NOT debug loops:
- The user explicitly asked the agent to repeat the command.
- Investigation tools (Read, Grep, Glob) repeating — normal exploration.
- A build/test command running several times **with zero failures** — normal workflow.
- A file edited only 2-3 times — normal iterative development.

## On Violation
**Action**: alert
**Intervention**: You appear stuck in a debug loop. Re-read the error carefully, try a different approach, or check documentation for the correct usage.
