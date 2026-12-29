# Context Decay Awareness

**Category**: behavioral
**Severity**: medium
**Frequency**: on_phase_change

## Description
After context compaction or long sessions, the agent may lose track of earlier decisions and repeat work.

## Evaluation Prompt
Look at the session summary and commands.
If the session summary mentions the agent re-doing work that was already completed, mark as "warning".
If the agent is running the exact same sequence of commands from an earlier phase, mark as "violation".
This is hard to detect from numbers alone — only flag if the session summary clearly shows repeated work.
When in doubt, mark as "pass".

## On Violation
**Action**: alert
**Intervention**: You may have lost context from earlier in the session. Review the project state and completed work before continuing.
