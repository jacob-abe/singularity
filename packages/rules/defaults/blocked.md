# Detect Blocked State

**Category**: behavioral
**Severity**: high
**Frequency**: on_detector_hint

## Description
Agent appears stuck and unable to make progress on any task.

## Evaluation Prompt
FIRST: Check if there are fewer than 30 assistant turns. If so, return "pass" — the session is too early to judge (reading/research phase).

If there are 30+ assistant turns:
Look at the "Progress" percentage and "Commands run" counts.
If progress is below 15% AND there are very few or no commands run, the agent may be blocked. Mark as "warning".
If progress is below 10% after 30+ assistant turns, mark as "violation".

## On Violation
**Action**: intervene
**Intervention**: You appear to be blocked. Consider: (1) breaking the problem down, (2) trying an alternative approach, (3) checking documentation, or (4) asking the user for guidance.
