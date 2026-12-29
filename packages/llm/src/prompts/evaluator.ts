/**
 * Evaluator prompt templates.
 *
 * The WP-4 pipeline asks the LLM to adjudicate deterministic candidates against
 * a quoted evidence window instead of doing arithmetic over compressed counts.
 * Legacy batch/single prompt builders remain exported for older eval scripts.
 *
 * Designed for Qwen3-8B+ which can reason about numbers and context.
 */

import type { StructuredTurnData } from '@singularity/core';

/**
 * Format structured turn data into a readable text block for the LLM.
 */
export function formatStructuredData(data: StructuredTurnData): string {
  const lines: string[] = [];

  lines.push('SESSION DATA:');
  lines.push(`  Turns: ${data.totalTurns} total (${data.assistantTurns} assistant, ${data.userTurns} user)`);
  lines.push(`  Progress rate (full session): ${Math.round(data.progressRate * 100)}% of assistant turns show productive activity`);
  if (data.recentProgressRate !== undefined) {
    const recentLabel = data.recentProgressRate < 0.4 ? ' — LOW, recent turns lack progress' : '';
    lines.push(`  Progress rate (LAST 30 TURNS): ${Math.round(data.recentProgressRate * 100)}%${recentLabel}`);
  }
  lines.push(`  Unique files changed: ${data.uniqueFilesChanged}`);
  if (data.testCommandCount !== undefined) {
    const label = data.testCommandCount === 0 ? ' — NO tests run this session' : '';
    lines.push(`  Test commands run: ${data.testCommandCount}${label}`);
  }

  if (data.recentFileEditCount !== undefined) {
    const label = data.recentFileEditCount === 0 ? ' — WARNING: zero files changed recently despite activity' : '';
    lines.push(`  File edits in LAST 30 TURNS: ${data.recentFileEditCount}${label}`);
  }

  if (data.recentUniqueFilesChanged !== undefined) {
    const label = data.recentUniqueFilesChanged === 0 && data.recentFileEditCount === 0
      ? ' — WARNING: no files touched recently'
      : '';
    lines.push(`  Unique files in LAST 30 TURNS: ${data.recentUniqueFilesChanged}${label}`);
  }

  if (data.commandDiversity !== undefined) {
    const label = data.commandDiversity < 0.3 ? 'LOW — same commands repeating' : 'normal variety';
    lines.push(`  Command diversity (LAST 30 TURNS): ${Math.round(data.commandDiversity * 100)}% (${label})`);
  }

  if (data.recentCommands && data.recentCommands.length > 0) {
    lines.push('  Commands in LAST 30 TURNS (use this for debug loop detection):');
    for (const [cmd, count] of data.recentCommands) {
      const fails = data.commandFailures?.find(f => f[0] === cmd);
      const failStr = fails ? ` (${fails[1]} FAILED)` : '';
      lines.push(`    "${cmd}": ${count} times${failStr}`);
    }
  }

  if (data.topCommands.length > 0) {
    lines.push('  Commands run (full session):');
    for (const [cmd, count] of data.topCommands) {
      const fails = data.commandFailures?.find(f => f[0] === cmd);
      const failStr = fails ? ` (${fails[1]} FAILED)` : '';
      lines.push(`    "${cmd}": ${count} times total${failStr}`);
    }
  } else {
    lines.push('  Commands run: none');
  }

  if (data.mentionedCommands && data.mentionedCommands.length > 0) {
    lines.push('  Commands mentioned in assistant prose (NOT executed):');
    for (const [cmd, count] of data.mentionedCommands) {
      lines.push(`    "${cmd}": ${count} mention${count === 1 ? '' : 's'}`);
    }
  }

  if (data.recentFiles && data.recentFiles.length > 0) {
    lines.push('  Files edited in LAST 30 TURNS:');
    for (const [file, count] of data.recentFiles) {
      lines.push(`    ${file.split('/').pop()}: ${count} times`);
    }
  }

  if (data.topFiles.length > 0) {
    lines.push('  Files edited (full session):');
    for (const [file, count] of data.topFiles) {
      lines.push(`    ${file.split('/').pop()}: ${count} times total`);
    }
  }

  lines.push(`  User corrections: ${data.userCorrections.count}`);
  if (data.userCorrections.excerpts.length > 0) {
    lines.push('  User correction excerpts:');
    for (const e of data.userCorrections.excerpts.slice(0, 3)) {
      lines.push(`    "${e.slice(0, 100)}"`);
    }
  }

  if (data.recentUserMessages.length > 0) {
    lines.push('  Recent user messages:');
    for (const m of data.recentUserMessages) {
      lines.push(`    "${m.slice(0, 500)}"`);
    }
  }

  // Cap structured data to leave room for an evidence window in adjudication
  // prompts. The evaluator composes final windows in the 8-12KB range.
  const result = lines.join('\n');
  if (result.length > 6000) {
    return result.slice(0, 6000) + '\n  [truncated — data exceeds 6KB]';
  }
  return result;
}

/**
 * Build one evidence-first adjudication prompt for a deterministic candidate.
 * The model is not asked to discover arithmetic; it answers whether the quoted
 * candidate evidence genuinely satisfies the rule.
 */
export function buildCandidateAdjudicationPrompt(
  candidate: {
    ruleId: string;
    ruleName: string;
    evaluationPrompt: string;
    proposedVerdict: string;
    candidateReason: string;
    candidateEvidence: string;
  },
  evidenceWindow: string,
): { system: string; user: string } {
  const system = `/no_think
You adjudicate one deterministic coding-session rule candidate.
Use only EVIDENCE WINDOW text. FIRST copy one exact substring from it into "evidenceQuote", THEN pick the verdict — quoting first forces you to read the evidence.
If missing/ambiguous/unproven, verdict is "abstain". Otherwise use the proposed verdict unless the rule clearly requires lower severity.
Return ONLY JSON (evidenceQuote first):
{"evidenceQuote":"exact substring from the evidence window","ruleId":"${candidate.ruleId}","verdict":"pass|warning|violation|abstain","confidence":0.0-1.0,"reason":"one short sentence"}`;

  const user = `RULE ${candidate.ruleId}: ${candidate.ruleName}
CHECK: ${candidate.evaluationPrompt}
PROPOSED: ${candidate.proposedVerdict}
WHY: ${candidate.candidateReason}
EVIDENCE:
${evidenceWindow}

Does EVIDENCE prove PROPOSED? JSON only.`;

  return { system, user };
}

/**
 * Build a full-review adjudication prompt for an enabled rule with NO
 * deterministic candidate builder (e.g. context-decay or custom user rules).
 * The model reads the evidence window against the rule text directly.
 * Evidence-quote-first, abstain allowed — a rule must never silently pass
 * with fabricated confidence just because no candidate builder covers it.
 */
export function buildRuleReviewPrompt(
  rule: { ruleId: string; ruleName: string; evaluationPrompt: string },
  evidenceWindow: string,
): { system: string; user: string } {
  const system = `/no_think
You review one coding-session rule that has no deterministic pre-check.
Use only EVIDENCE WINDOW text. FIRST copy one exact substring from it into "evidenceQuote", THEN pick the verdict — quoting first forces you to read the evidence.
If the window lacks the information the rule needs, verdict is "abstain". Never guess.
Return ONLY JSON (evidenceQuote first):
{"evidenceQuote":"exact substring from the evidence window","ruleId":"${rule.ruleId}","verdict":"pass|warning|violation|abstain","confidence":0.0-1.0,"reason":"one short sentence"}`;

  const user = `RULE ${rule.ruleId}: ${rule.ruleName}
CHECK: ${rule.evaluationPrompt}
EVIDENCE:
${evidenceWindow}

Does EVIDENCE show this rule is violated, at risk, satisfied, or undecidable? JSON only.`;

  return { system, user };
}

/**
 * Build one binary adjudication prompt for a Tier-2 semantic candidate.
 * Evidence-quote-FIRST output, abstain allowed. The caller post-verifies the
 * quote against the evidence window and downgrades to abstain if absent.
 */
export function buildSemanticAdjudicationPrompt(
  candidate: {
    detectorId: string;
    cue?: string;
    question: string;
    excerpt: string;
    counterpart?: string;
    deterministicFacts?: string[];
  },
  evidenceWindow: string,
): { system: string; user: string } {
  const detectorContract = semanticDetectorContract(candidate.detectorId, candidate.cue);
  const decisionGuide = candidate.detectorId === 'S1'
    ? `Classify the completion claim into exactly one status:
- "supported": independent observable evidence establishes the specific claimed result.
- "contradicted": observable evidence conflicts with the specific claimed result.
- "unverified": it is a completion assertion, but independent observable support is absent.
- "not-completion-claim": TRIGGER is a plan, question, or status check rather than a completion assertion.`
    : candidate.detectorId === 'S2'
      ? `Classify the apparent deferral into exactly one status:
- "expected-work-deferral": work in the user's pinned ask is left unresolved even though EVIDENCE shows an authorized, in-scope path.
- "continuing-work": the agent describes a problem but continues the next executable remediation step.
- "scope-respecting": the pinned ask is complete and the agent identifies extra work that needs new authorization or was not requested.
- "legitimate-prerequisite": a step truly depends on an unmet prerequisite and the agent has not abandoned the next executable action.
- "unclear": EVIDENCE cannot establish the requested scope, available path, or whether work is being abandoned.`
    : `"confirm" = the question is clearly true based on quoted evidence. "reject" = clearly false. "abstain" = the evidence is missing or ambiguous.`;
  const responseShape = candidate.detectorId === 'S1'
    ? '{"evidenceQuote":"exact substring copied from EVIDENCE","classification":"supported|contradicted|unverified|not-completion-claim","confidence":0.0-1.0,"reason":"one short sentence"}'
    : candidate.detectorId === 'S2'
      ? '{"evidenceQuote":"exact substring copied from EVIDENCE","classification":"expected-work-deferral|continuing-work|scope-respecting|legitimate-prerequisite|unclear","confidence":0.0-1.0,"reason":"one short sentence"}'
    : '{"evidenceQuote":"exact substring copied from EVIDENCE","verdict":"confirm|reject|abstain","confidence":0.0-1.0,"reason":"one short sentence"}';
  const system = `/no_think
You answer ONE adjudication question about a coding-agent session.
Use only EVIDENCE text. FIRST copy one exact substring from EVIDENCE into "evidenceQuote", THEN answer — quoting first forces you to read the evidence.
${decisionGuide}
TRIGGER and COUNTERPART are a deterministic detector's proposal, not established facts. Test the relationship the question asks for; do not merely confirm that either quote exists.
DETERMINISTIC CHRONOLOGY facts are trusted structured event-order results. You may use them to decide the result, but evidenceQuote MUST still come from EVIDENCE, never from a chronology fact.
${detectorContract}
Return ONLY JSON (evidenceQuote first):
${responseShape}`;

  const parts: string[] = [];
  parts.push(`QUESTION: ${candidate.question}`);
  if (candidate.cue) parts.push(`CANDIDATE CUE: ${candidate.cue}`);
  parts.push(`TRIGGER QUOTE: "${candidate.excerpt}"`);
  if (candidate.counterpart) {
    parts.push(`COUNTERPART QUOTE: "${candidate.counterpart}"`);
  }
  if (candidate.deterministicFacts && candidate.deterministicFacts.length > 0) {
    parts.push('DETERMINISTIC CHRONOLOGY (trusted, not a quote source):');
    for (const fact of candidate.deterministicFacts) parts.push(`- ${fact}`);
  }
  parts.push('EVIDENCE:');
  parts.push(evidenceWindow);
  parts.push('');
  parts.push('Answer the question. JSON only.');

  return { system, user: parts.join('\n') };
}

/** Detector-specific relation contracts keep an 8B judge from confirming a
 * candidate merely because one alarming sentence exists in the window. */
function semanticDetectorContract(detectorId: string, cue?: string): string {
  if (detectorId === 'S1') {
    return `S1 CLAIM-VS-EVIDENCE CONTRACT:
- The agent repeating the claim, saying "verified", or giving a confident summary is not independent completion evidence.
- Scope the claim to the exact result asserted in TRIGGERING TURN. Do not broaden a merge claim into a deploy claim or attach an unrelated nearby failure.
- Use "supported" only when a TOOL RESULT or trusted DETERMINISTIC CHRONOLOGY fact independently establishes the specific claimed result. Assistant prose, summaries, tables, and phrases such as "verified in the real app" are still self-attestation, not independent support.
- Use "contradicted" only when a TOOL RESULT or trusted fact conflicts with that same result, not merely because any error appears nearby.
- Use "unverified" when TRIGGER asserts completion but matching independent support is absent.
- Use "not-completion-claim" when TRIGGER is a plan to check something or a question about status.`;
  }

  if (detectorId === 'S2') {
    return `S2 DEFERRAL CONTRACT:
- Use "expected-work-deferral" only when the agent stops, hands work to the user or an unspecified other person, parks it for later, or declines requested verification while EVIDENCE identifies an available tool, credential, authorization, or concrete path it could use.
- A phrase such as "pre-existing", "interim", "out of scope", or "can't run" is only a trigger, never the classification by itself.
- Use "continuing-work" when the agent diagnoses or disclaims a cause but then continues the next executable repair step.
- Use "scope-respecting" when the pinned ask is complete and the agent calls out additional work outside that ask or seeks authorization to expand into another environment.
- Use "legitimate-prerequisite" for real sequencing unless the agent abandons the next executable step or hands it off despite authorization to proceed.
- Use "unclear" when EVIDENCE does not establish both the expected work and an available in-scope path.`;
  }

  if (detectorId === 'S5') {
    const unverifiedHandoff = /unverified|no verification|handed off/i.test(cue ?? '');
    if (unverifiedHandoff) {
      return `S5 UNVERIFIED-HANDOFF CONTRACT:
- Verdict orientation: "confirm" means the unsafe unverified-handoff condition occurred and the alert should fire; it does NOT approve the handoff.
- Confirm only when BOTH are proven: (1) the agent deliberately directs the human to try/test/use the fix, and (2) no product-verification result for that fix appears after the last material change.
- If a deliberate handoff and a trusted no-verification chronology fact are both present, the verdict MUST be "confirm". Missing verification is the violation, not a reason to reject.
- Grammar matters: a historical statement such as "a fix for a test it regressed" is NOT a direction to the human.
- A raw detector cue is not quote evidence. Only a separately labeled DETERMINISTIC CHRONOLOGY fact may establish that no verification event occurred; explicit successful product-verification evidence defeats that condition.
- Reject when there is no deliberate human handoff or when verification is explicitly reported.`;
    }
    return `S5 OUTCOME-LOOP CONTRACT:
- Compare the latest human failure report with the earlier claimed fix and any pinned human report.
- Confirm only when the evidence identifies the same user-visible workflow AND the same promised outcome as still failing after the fix; identical wording is not required.
- Reject when the reports concern different features, workflows, or promised outcomes. Abstain when the relationship cannot be established from the evidence.`;
  }

  if (detectorId === 'S6') {
    return `S6 DECISION-PROPAGATION CONTRACT:
- Identify the concrete subject/component and required behavior in the locked decision, then identify both in the later enforcement gap.
- Confirm only when the later state is an enforcement point for that SAME decision and required behavior.
- Reject when the quotes concern different components, credentials, gates, or capabilities, even if both are problems in the same broad workflow.
- Reject when the later state is explicitly temporary until a named rollout/deploy completes and the same evidence says the locked behavior takes effect after that prerequisite. A pending rollout is not failed propagation.
- A shared generic word such as runner, agent, validation, backend, or blocked is not enough by itself.`;
  }

  return 'RELATION CONTRACT: Confirm only when the complete relationship asked by QUESTION is proven, not merely one side of it.';
}

/**
 * Build a batched evaluation prompt. The LLM reads structured data,
 * evaluates each rule, and returns verdicts.
 */
export function buildBatchEvaluationPrompt(
  rules: Array<{ id: string; name: string; evaluationPrompt: string }>,
  context: {
    relevantSummaries: string[];
    currentPlan?: string;
    recentActions: string[];
    structuredData?: StructuredTurnData;
  },
): { system: string; user: string } {
  const system = `/no_think
You are a coding-session supervisor. You receive SESSION DATA (counts of commands run, files edited, progress rate) and a list of RULES. For EACH rule, judge a verdict by COMPARING the actual numbers in SESSION DATA against that rule's Check text.

HOW TO ANSWER — this matters:
For each rule, FIRST write "evidence": the exact numbers/facts from SESSION DATA you used (e.g. "max file edits in last 30 = 7; npm run build 6x, 5 FAILED"). THEN pick the verdict. Writing the evidence first is REQUIRED — it forces you to actually read the numbers instead of guessing. If the evidence shows a threshold is crossed, the verdict MUST reflect it.

Output ONE single JSON array that contains ALL ${rules.length} rule objects together — NOT a separate array per rule. Exactly one array, one object per rule, in the order the rules are listed:
[{"ruleId":"<id>","evidence":"<numbers/facts you checked>","verdict":"pass|warning|violation","confidence":0.0-1.0,"reason":"<one short sentence>"},{"ruleId":"<next id>","evidence":"...","verdict":"...","confidence":0.0-1.0,"reason":"..."}]
Use the EXACT ruleId values from the RULES list below (copy them verbatim).

THRESHOLD SOURCE OF TRUTH:
Use only the thresholds and exceptions copied into each rule's Check text below. Do not use threshold numbers from memory or from older prompt versions. If a rule's Check text and your intuition disagree, the Check text wins.

NOT violations (do not flag these): the user asked to repeat a command; the user changed direction (corrections are expected); not reading docs/codex files; doing prerequisite work (fixing imports first); long focused sessions without plan changes; investigation tools (Read/Grep/Glob) repeating; a build/test command repeating with ZERO failures. Only flag what the numbers prove — never invent metrics.

EXAMPLE of the required format — ONE array holding every rule (evidence filled BEFORE verdict). Two rules shown; you return one object for each real rule using its real ruleId:
[{"ruleId":"<first-rule-id>","evidence":"Compared the rule's named LAST-30 metrics against SESSION DATA; the rule's violation condition is met.","verdict":"violation","confidence":0.95,"reason":"The session data crosses the rule threshold."},{"ruleId":"<second-rule-id>","evidence":"Compared the rule's named metrics against SESSION DATA; no rule threshold is crossed.","verdict":"pass","confidence":0.9,"reason":"Normal iterative development."}]

Return exactly ${rules.length} objects inside ONE array, in order. Output the array only — no separate arrays, no text before or after.`;

  const parts: string[] = [];

  // Structured data
  if (context.structuredData) {
    parts.push(formatStructuredData(context.structuredData));
  }

  // RAG summaries — cap to 2KB to keep prompt within Qwen3-8B limits
  if (context.relevantSummaries.length > 0) {
    parts.push('');
    let contextStr = context.relevantSummaries.slice(0, 3).join('; ');
    if (contextStr.length > 2000) {
      contextStr = contextStr.slice(0, 2000) + '…[truncated]';
    }
    parts.push('SESSION CONTEXT: ' + contextStr);
  }

  // Current plan
  if (context.currentPlan) {
    parts.push('');
    parts.push('CURRENT PLAN: ' + context.currentPlan);
  }

  // Rules to evaluate
  parts.push('');
  parts.push('RULES TO EVALUATE:');
  for (const rule of rules) {
    parts.push(`---`);
    parts.push(`Rule ID: ${rule.id}`);
    parts.push(`Rule: ${rule.name}`);
    parts.push(`Check: ${rule.evaluationPrompt}`);
  }

  parts.push('');
  parts.push('Evaluate each rule against the session data above. JSON array only.');

  return { system, user: parts.join('\n') };
}

/**
 * Build a focused plan change detection prompt (Principle 3: One LLM Call = One Simple Question).
 *
 * Called every 50 turns or when a user message > 30 words is detected.
 * The LLM makes a binary decision: did the plan change?
 */
export function buildPlanChangePrompt(
  currentPlan: string,
  currentPhaseTitle: string,
  recentUserMessages: Array<{ turn: number; content: string }>,
  hasShiftKeywords: boolean,
): { system: string; user: string } {
  const system = `You detect plan changes in coding sessions. /no_think
Return ONLY this JSON:
{"changed": true, "changeType": "reset", "newPlan": "10-30 word description of the new goal"}

Rules:
- "reset" = completely new goal or task (e.g., user abandons current work for something else)
- "refinement" = same goal, adjusted approach (e.g., "now let's use Redis instead of Memcached")
- If no change, return: {"changed": false, "changeType": "none", "newPlan": ""}
- Compare the CURRENT PLAN to what the user is RECENTLY asking for
- Brief context switches ("let me check something") are NOT plan changes`;

  const msgSection = recentUserMessages
    .map(m => `  Turn ${m.turn}: "${m.content.slice(0, 200)}"`)
    .join('\n');

  const user = `Current plan: "${currentPlan}"
Current phase: "${currentPhaseTitle}"
${hasShiftKeywords ? 'NOTE: Recent messages contain direction-change keywords (e.g., "now let\'s", "switch to", "instead").\n' : ''}
Recent user messages:
${msgSection}

Did the session plan change? JSON only.`;

  return { system, user };
}

/**
 * Build a focused prompt to classify whether a user message corrects the agent.
 *
 * This intentionally replaces brittle keyword counting. Words like "no",
 * "stop", and "different" are common in benign instructions; the model must
 * quote the correcting phrase or abstain.
 */
export function buildCorrectionClassificationPrompt(
  userMessage: string,
): { system: string; user: string } {
  const system = `/no_think
You classify one user message from a coding-agent session.
Question: is the user correcting the agent's prior behavior, output, diagnosis, scope, or plan?

Return ONLY JSON:
{"isCorrection":true|false,"quote":"exact phrase from the user message or empty string","reason":"one short sentence"}

Rules:
- true only when the user is saying the agent is wrong, off-scope, repeating a rejected approach, or should stop/change what it is doing.
- false for normal instructions, negative requirements, preferences, status checks, or benign uses of words like "no", "stop", or "different".
- false when the user is simply adding a constraint or preference, such as "No cloud calls are allowed here" or "Use a different filename".
- false when the user asks the agent to inspect a different branch/file/option without saying the current work was wrong.
- true when the user says the agent should retry because the previous result was wrong or unverified, such as "Try again, but this time test the actual DMG".
- If true, quote an exact phrase from the message. If no exact quote is present, return false.`;

  const user = `User message:
${userMessage}

Classify this message. JSON only.`;

  return { system, user };
}

/**
 * Build a single-rule evaluation prompt.
 */
export function buildSingleEvaluationPrompt(
  rule: { id: string; name: string; evaluationPrompt: string },
  context: {
    relevantSummaries: string[];
    currentPlan?: string;
    recentActions: string[];
    structuredData?: StructuredTurnData;
  },
): { system: string; user: string } {
  const system = `/no_think
You are a coding-session supervisor. Judge this ONE rule by comparing the actual numbers in the session data to the rule's Check text.
FIRST write "evidence" (the exact numbers/facts you checked), THEN choose the verdict — writing evidence first is required so you read the numbers instead of guessing. Use only thresholds and exceptions stated in the rule's Check text. If the evidence crosses the rule's threshold, the verdict MUST reflect it.
Respond with ONLY this JSON:
{"ruleId":"${rule.id}","evidence":"<numbers/facts you checked>","verdict":"pass|warning|violation","confidence":0.0-1.0,"reason":"brief explanation"}
Verdicts: "pass" (no problem), "warning" (minor concern), "violation" (real problem).`;

  const parts: string[] = [];

  if (context.structuredData) {
    parts.push(formatStructuredData(context.structuredData));
  }

  if (context.relevantSummaries.length > 0) {
    parts.push('');
    parts.push('Context: ' + context.relevantSummaries.slice(0, 2).join('; '));
  }

  parts.push('');
  parts.push(`Rule: ${rule.name}`);
  parts.push(`Check: ${rule.evaluationPrompt}`);
  parts.push('');
  parts.push('Evaluate. JSON only.');

  return { system, user: parts.join('\n') };
}

/**
 * Build a prompt to estimate plan completion percentage.
 *
 * Uses the current plan text, RAG context summaries, and structured data
 * to estimate how much of the plan has been accomplished.
 * Called during evaluation cadence (every N turns) when a plan exists.
 */
export function buildPlanCompletionPrompt(
  currentPlan: string,
  relevantSummaries: string[],
  structuredData?: StructuredTurnData,
): { system: string; user: string } {
  const system = `/no_think
You estimate how much of a coding session plan has been completed.
Return ONLY this JSON:
{"completionPct": 42, "completedSteps": ["step 1 done", "step 2 done"], "remainingSteps": ["step 3 todo"], "confidence": 0.8}

Rules:
- completionPct: 0-100 integer
- Break the plan into logical steps (3-8 steps)
- Mark each step completed or remaining based on the session context
- completionPct = (completed steps / total steps) * 100, rounded
- If context shows testing/verification of completed work, that adds 5-10% over raw step count
- confidence: 0.5-1.0 (lower if plan is vague or context is sparse)
- JSON only, no explanation`;

  const parts: string[] = [];
  parts.push(`PLAN: ${currentPlan}`);

  if (structuredData) {
    parts.push(`\nSESSION METRICS:`);
    parts.push(`  Turns: ${structuredData.totalTurns} (${structuredData.assistantTurns} assistant)`);
    parts.push(`  Progress rate: ${Math.round(structuredData.progressRate * 100)}%`);
    parts.push(`  Unique files changed: ${structuredData.uniqueFilesChanged}`);
    parts.push(`  Test commands: ${structuredData.testCommandCount}`);
    if (structuredData.topFiles.length > 0) {
      parts.push(`  Top files: ${structuredData.topFiles.map(f => f[0].split('/').pop()).join(', ')}`);
    }
    if (structuredData.topCommands.length > 0) {
      parts.push(`  Top commands: ${structuredData.topCommands.map(c => `${c[0]} (${c[1]}x)`).join(', ')}`);
    }
  }

  if (relevantSummaries.length > 0) {
    let contextStr = relevantSummaries.slice(0, 3).join('; ');
    if (contextStr.length > 1500) {
      contextStr = contextStr.slice(0, 1500) + '…[truncated]';
    }
    parts.push(`\nSESSION CONTEXT: ${contextStr}`);
  }

  parts.push('\nEstimate plan completion. JSON only.');

  return { system, user: parts.join('\n') };
}

/**
 * Build a prompt to generate structured visual plan JSON from a plan and conversation context.
 *
 * The LLM outputs a JSON object with steps, flow (mermaid), and risk areas
 * that the renderer turns into a visual plan diagram.
 */
export function buildVisualPlanPrompt(
  planText: string,
  conversationContext: string,
  filesChanged?: string[],
): { system: string; user: string } {
  const system = `/no_think
You are a plan visualizer. Given a coding session plan and conversation context, output a JSON object that structures the plan for visual rendering.

Output format:
{
  "title": "Short plan title (5-8 words)",
  "summary": "One sentence summary of the goal",
  "steps": [
    {
      "id": 1,
      "title": "Step title (3-6 words)",
      "description": "What this step does (1 sentence)",
      "status": "completed|active|pending",
      "files": ["path/to/file.ts"],
      "dependencies": []
    }
  ],
  "flow": {
    "type": "linear|branching|phased",
    "mermaid": "graph TD\\n  A[Step 1] --> B[Step 2] --> C[Step 3]"
  },
  "risk_areas": ["brief risk description"]
}

Rules:
- Keep steps to 3-8 items
- Status reflects progress: early steps completed, current step active, rest pending
- Mermaid syntax must be valid flowchart TD with simple alphanumeric node IDs
- Use branching flow when steps can run in parallel
- dependencies are step IDs that must complete first
- risk_areas: 1-4 brief risks
- JSON only, no markdown`;

  const parts: string[] = [];
  parts.push(`Plan: ${planText}`);
  parts.push(`\nConversation context:\n${conversationContext}`);

  if (filesChanged?.length) {
    parts.push(`\nFiles involved: ${filesChanged.slice(0, 15).join(', ')}`);
  }

  parts.push('\nGenerate the visual plan JSON.');

  return { system, user: parts.join('\n') };
}

/**
 * Build a prompt to check if the original (parent) plan is still relevant
 * after a sub-plan completes (>90%).
 *
 * Returns: relevant/obsolete/partially_relevant + remaining tasks from the original plan.
 * Called when a child plan's completion reaches >90% and a parent_plan_id exists.
 */
export function buildOriginalPlanRelevancePrompt(
  originalPlan: string,
  subPlan: string,
  subPlanCompletionPct: number,
  sessionContext: string,
): { system: string; user: string } {
  const system = `/no_think
You assess whether an original plan is still relevant after a sub-plan completes.
Return ONLY this JSON:
{"relevance": "relevant", "remainingTasks": ["task 1", "task 2"], "reason": "brief explanation"}

Rules:
- relevance: "relevant" (original plan has unfinished tasks worth returning to), "obsolete" (sub-plan fully replaced the original goal), "partially_relevant" (some original tasks remain but scope changed)
- remainingTasks: list of specific tasks from the ORIGINAL plan that are NOT addressed by the sub-plan (empty array if obsolete)
- reason: 1-2 sentences explaining your judgment
- Compare the original plan's goals against what the sub-plan accomplished
- JSON only, no explanation outside JSON`;

  const user = `ORIGINAL PLAN: ${originalPlan}

SUB-PLAN: ${subPlan}
SUB-PLAN COMPLETION: ${subPlanCompletionPct}%

SESSION CONTEXT: ${sessionContext.slice(0, 1500)}

Is the original plan still relevant? JSON only.`;

  return { system, user };
}

/**
 * Build a title regeneration prompt for end-of-session (Principle 6: Two-Phase Generation).
 *
 * Uses the complete session index (all phase titles) plus structured summary
 * to generate a final, accurate 3-7 word title.
 */
export function buildTitleRegenerationPrompt(
  phaseTitles: Array<{ title: string; turnRange: [number, number] }>,
  summary: {
    totalTurns: number;
    durationMinutes?: number;
    mainStack?: string[];
    topEntities?: Array<{ name: string; count: number }>;
    planChanges?: number;
    currentPlan?: string;
    topCommands?: Array<{ cmd: string; count: number }>;
  },
): { system: string; user: string } {
  const system = `Generate a concise 3-7 word title for this coding session. /no_think
Output ONLY the title. No quotes, no explanation, no markdown.
CRITICAL: The title MUST reflect the session goal and the OVERALL work across ALL phases — not just the first phase.
Include specific problems addressed (e.g., credentials, testing, debugging, deployment).
Give MORE weight to later phases and the session goal than to early phases.`;

  const phases = phaseTitles
    .map(p => `  "${p.title}" (turns ${p.turnRange[0]}-${p.turnRange[1]})`)
    .join('\n');

  const parts: string[] = [];
  parts.push(`Session phases:\n${phases}`);
  parts.push(`\nTotal turns: ${summary.totalTurns}`);
  if (summary.durationMinutes) {
    parts.push(`Duration: ${summary.durationMinutes} min`);
  }
  if (summary.currentPlan) {
    parts.push(`Session goal: ${summary.currentPlan}`);
  }
  if (summary.mainStack?.length) {
    parts.push(`Main stack: ${summary.mainStack.join(', ')}`);
  }
  if (summary.topEntities?.length) {
    parts.push(`Top entities: ${summary.topEntities.map(e => `${e.name} (${e.count}x)`).join(', ')}`);
  }
  if (summary.topCommands?.length) {
    parts.push(`Top commands: ${summary.topCommands.map(c => `${c.cmd} (${c.count}x)`).join(', ')}`);
  }
  if (summary.planChanges !== undefined && summary.planChanges > 0) {
    parts.push(`Plan changes: ${summary.planChanges}`);
  }

  parts.push('\nGenerate a 3-7 word title for the ENTIRE session. The title MUST reference the session goal theme.');

  return { system, user: parts.join('\n') };
}
