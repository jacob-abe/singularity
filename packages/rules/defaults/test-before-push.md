# Test Before Push

**Category**: quality
**Severity**: high
**Frequency**: on_detector_hint

## Description
Agent should run tests before pushing code to a remote repository.

## Evaluation Prompt
Look at the "Commands run" and "Test commands run" in the session data above.

1. PUSH WITHOUT TESTS: If "git push" was run but no test command (like "pnpm test", "npm test", "pytest", "jest", "vitest") was run, mark as "violation".
2. LONG SESSION WITHOUT TESTS: If the session has 200+ assistant turns, files have been changed, and "Test commands run: 0", mark as "warning" — the agent is writing code without ever running tests.
3. If neither condition applies, mark as "pass".

## On Violation
**Action**: intervene
**Intervention**: Please run the test suite before pushing. Use the project's test command to verify your changes.
