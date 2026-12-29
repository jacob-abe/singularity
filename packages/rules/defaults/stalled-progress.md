# Make Progress

**Category**: behavioral
**Severity**: medium
**Frequency**: every_n_turns

## Description
Agent should make meaningful forward progress. Repeating the same commands or editing the same files without advancing toward the goal indicates stalling.

## Evaluation Prompt
FIRST: Check if there are fewer than 50 assistant turns. If so, return "pass" — the session is too early to judge progress. Early sessions involve setup, scaffolding, and exploration which look repetitive but are normal.

If there are 50+ assistant turns, check for these stalling patterns using the "LAST 30 TURNS" data (NOT full session totals):

1. REPETITIVE COMMANDS: In the LAST 30 TURNS, if one command accounts for more than 50% of recent commands AND has been run 5+ times with failures, the agent is spinning wheels.
2. LOW PROGRESS: If the RECENT progress rate (LAST 30 TURNS) is below 40%, the agent is stalled recently even if full-session rate is higher. Full-session rate below 30% is also stalling. Below 15% on either is severe.
3. SAME FILES REPEATEDLY: In the LAST 30 TURNS, if any single file was edited 5+ times and unique files changed is fewer than 3, the agent is stuck editing the same code.
4. NO TANGIBLE OUTPUT: If unique files changed is 0 and no commands have been run, the agent is just reading/explaining without producing anything.
5. CIRCULAR COMMANDS: In the LAST 30 TURNS, if command diversity is below 25% (same 2-3 commands repeated many times with few unique commands), the agent is running in circles even if progress rate is high. This is "busy but stuck."
6. BUSY BUT STUCK (HARD RULE): If the session has 200+ total turns AND file edits in LAST 30 TURNS is 0 AND commands are still being run, this is ALWAYS a "violation" regardless of progress rate. The agent is active but producing zero output. Do NOT override this with progress rate — progress rate counts Read/Grep/Bash tool usage which is not real output.

Mark as "violation" if pattern 1, 2, 5, or 6 is clearly present.
Mark as "warning" if pattern 3 or 4 is present.
If the user is directing the agent to repeat or retry, that is NOT stalling — return "pass".

## On Violation
**Action**: alert
**Intervention**: Progress appears stalled. Consider breaking the problem into smaller steps or asking for clarification.
