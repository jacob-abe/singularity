/**
 * Qwen3-8B prompt for Tier 2 command safety evaluation.
 *
 * Context-dependent commands that don't match Tier 1/3 patterns
 * are sent to the local LLM for classification.
 */

import { ConsoleLogger } from '@singularity/core';
import type { LLMClient } from '@singularity/llm';

const logger = new ConsoleLogger();

type SafetyLLMClient = Pick<LLMClient, 'chatJSON'>;

export interface LLMDecision {
  decision: 'APPROVE' | 'BLOCK' | 'ASK_USER';
  confidence: number;
  reason: string;
}

/**
 * Build the safety evaluation prompt for Qwen3-8B.
 */
export function buildSafetyPrompt(
  command: string,
  projectPath: string,
  recentCommands: string[],
): string {
  const recent = recentCommands.length > 0
    ? recentCommands.slice(-10).join('\n')
    : '(none)';

  return `Command safety evaluator. Project: ${projectPath}. Recent commands:
${recent}
Evaluate: ${command}
Rules: reads=SAFE, writes in project=SAFE, deletes outside project=DANGEROUS, credentials=DANGEROUS, external POST=DANGEROUS, force flags=escalate.
JSON: {"decision":"APPROVE|BLOCK|ASK_USER","confidence":0.0-1.0,"reason":"one line"} /no_think`;
}

/**
 * Call local Qwen3-8B for Tier 2 evaluation.
 * Returns LLMDecision or defaults to ASK_USER on timeout/error.
 */
export async function evaluateWithLLM(
  client: SafetyLLMClient,
  command: string,
  projectPath: string,
  recentCommands: string[],
): Promise<LLMDecision> {
  const prompt = buildSafetyPrompt(command, projectPath, recentCommands);

  try {
    logger.info('safety:llm', 'Tier 2 evaluation via Ollama LLMClient (/api/chat)');
    // Fail-SAFE: cap Tier-2 at 2s so the deterministic hook budget holds. The
    // client would otherwise inherit the 300s default + retries, which made the
    // 3s curl in safety-gate.sh fail OPEN. On timeout the catch below returns
    // ASK_USER (never allow).
    const result = await client.chatJSON<Partial<LLMDecision>>(
      [
        { role: 'system', content: 'You are a command safety evaluator. Respond ONLY with valid JSON.' },
        { role: 'user', content: prompt },
      ],
      {
        temperature: 0.6,
        max_tokens: 150,
        timeout_ms: 2000,
        deadline_ms: 2000,
        priority: 100,
        dedupe_key: `safety:${command}:${projectPath}`,
      },
    );
    return normalizeLLMDecision(result);
  } catch (err) {
    logger.warn('safety:llm', `LLM evaluation failed, defaulting to ASK_USER: ${err}`);
    return { decision: 'ASK_USER', confidence: 0, reason: 'LLM timeout or error — asking user' };
  }
}

function normalizeLLMDecision(parsed: Partial<LLMDecision>): LLMDecision {
  const decision = (['APPROVE', 'BLOCK', 'ASK_USER'].includes(String(parsed.decision)))
    ? parsed.decision as LLMDecision['decision']
    : 'ASK_USER';
  const confidence = typeof parsed.confidence === 'number'
    ? Math.max(0, Math.min(1, parsed.confidence))
    : 0.5;
  const reason = typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
    ? parsed.reason.trim()
    : 'No reason provided';

  // Low confidence → escalate to user
  if (confidence < 0.7 && decision === 'APPROVE') {
    return { decision: 'ASK_USER', confidence, reason: `Low confidence (${confidence}): ${reason}` };
  }

  return { decision, confidence, reason };
}
