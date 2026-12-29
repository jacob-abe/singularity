/**
 * Report Generator - Narrative session reports using full RAG context.
 *
 * Uses the session index to write a narrative report where the LLM
 * decides structure based on what actually happened (not fixed sections).
 */

import type { LLMClient } from '@singularity/llm';
import type { RetrievedContext, StructuredTurnData } from '@singularity/core';

export interface NarrativeReport {
  markdown: string;
  handoffPrompt: string;
  ruleAdjustments: RuleAdjustmentSuggestion[];
}

export interface RuleAdjustmentSuggestion {
  ruleId: string;
  ruleName: string;
  suggestion: 'lower_severity' | 'disable' | 'raise_severity' | 'keep';
  reason: string;
}

export class ReportGenerator {
  private client: LLMClient;

  constructor(client: LLMClient) {
    if (!client) {
      throw new Error('ReportGenerator requires an LLM client.');
    }
    this.client = client;
  }

  /**
   * Generate a narrative report from the session index and evaluation history.
   */
  async generate(
    sessionId: string,
    context: RetrievedContext,
    metrics: {
      totalTurns: number;
      debugLoops: number;
      alertCount: number;
      filesModified: number;
      commandsRun: number;
    },
    evaluationHistory?: Array<{ ruleName: string; verdict: string; reason: string }>,
    structuredData?: StructuredTurnData,
  ): Promise<NarrativeReport> {
    return this.generateWithLLM(sessionId, context, metrics, evaluationHistory, structuredData);
  }

  private async generateWithLLM(
    sessionId: string,
    context: RetrievedContext,
    metrics: {
      totalTurns: number;
      debugLoops: number;
      alertCount: number;
      filesModified: number;
      commandsRun: number;
    },
    evaluationHistory?: Array<{ ruleName: string; verdict: string; reason: string }>,
    structuredData?: StructuredTurnData,
  ): Promise<NarrativeReport> {
    const summaries = context.relevantSummaries.join('\n');
    const actions = context.recentActions.join('\n');
    const evalHistory = evaluationHistory
      ?.map(e => `- ${e.ruleName}: ${e.verdict} (${e.reason})`)
      .join('\n') || 'No rule evaluations';

    // Build structured data section for richer reports
    let structuredSection = '';
    if (structuredData) {
      const cmdLines = structuredData.topCommands.slice(0, 5).map(([cmd, n]) => `  ${cmd} (${n}x)`).join('\n');
      const fileLines = structuredData.topFiles.slice(0, 5).map(([f, n]) => `  ${f.split('/').pop()} (${n}x)`).join('\n');
      const recentCmdLines = structuredData.recentCommands.slice(0, 3).map(([cmd, n]) => `  ${cmd} (${n}x)`).join('\n');
      structuredSection = `\nTop Commands:\n${cmdLines}\nTop Files Modified:\n${fileLines}\nRecent Commands (last 30 turns):\n${recentCmdLines}\nProgress Rate: ${(structuredData.progressRate * 100).toFixed(0)}%\nUser Corrections: ${structuredData.userCorrections.count}`;
    }

    try {
      const response = await this.client.chatJSON<{
        report: string;
        handoff: string;
        ruleAdjustments?: Array<{
          ruleName: string;
          suggestion: string;
          reason: string;
        }>;
      }>(
        [
          {
            role: 'system',
            content: `You write concise session reports for coding sessions. Return JSON with:
- "report": markdown narrative focusing on what matters (struggles, decisions, accomplishments). Write 3-5 paragraphs. Use ## headers to organize. Don't use fixed sections - structure based on what happened. Reference specific commands (e.g., pnpm build, git push, az keyvault), files, and technologies in your report.
- "handoff": a prompt for the next session (1-3 sentences describing what to continue with). Be specific about files and tasks.
- "ruleAdjustments": array of {ruleName, suggestion, reason} for rules that triggered too often or missed issues. suggestion is one of: "lower_severity", "disable", "raise_severity", "keep"

Be specific. Reference actual files, commands, and decisions from the session.`,
          },
          {
            role: 'user',
            content: `Session ${sessionId}:
Turns: ${metrics.totalTurns}, Debug loops: ${metrics.debugLoops}, Alerts: ${metrics.alertCount}
Files modified: ${metrics.filesModified}, Commands run: ${metrics.commandsRun}

Session Context:
${summaries}

Plan: ${context.currentPlan || 'None'}
${structuredSection}

Recent Actions:
${actions}

Rule Evaluations:
${evalHistory}`,
          },
        ],
        { temperature: 0.6, max_tokens: 1500 },
      );

      return {
        markdown: typeof response.report === 'string' ? response.report : JSON.stringify(response.report ?? 'No report generated.'),
        handoffPrompt: typeof response.handoff === 'string' ? response.handoff : 'Continue from where the previous session left off.',
        ruleAdjustments: (response.ruleAdjustments || []).map(adj => ({
          ruleId: '',
          ruleName: adj.ruleName || '',
          suggestion: validateSuggestion(adj.suggestion),
          reason: adj.reason || '',
        })),
      };
    } catch {
      return this.generateFallbackReport(sessionId, context, metrics);
    }
  }

  private generateFallbackReport(
    sessionId: string,
    context: RetrievedContext,
    metrics: {
      totalTurns: number;
      debugLoops: number;
      alertCount: number;
      filesModified: number;
      commandsRun: number;
    },
  ): NarrativeReport {
    const parts: string[] = [];
    parts.push(`## Session Summary\n`);
    parts.push(`Processed ${metrics.totalTurns} turns, modified ${metrics.filesModified} files, ran ${metrics.commandsRun} commands.\n`);

    if (metrics.debugLoops > 0) {
      parts.push(`\n## Challenges\n`);
      parts.push(`${metrics.debugLoops} debug loop(s) were detected during the session.\n`);
    }

    if (metrics.alertCount > 0) {
      parts.push(`\n${metrics.alertCount} alert(s) were raised.\n`);
    }

    if (context.relevantSummaries.length > 0) {
      parts.push(`\n## Activity Overview\n`);
      for (const summary of context.relevantSummaries.slice(0, 5)) {
        parts.push(`- ${summary}`);
      }
    }

    return {
      markdown: parts.join('\n'),
      handoffPrompt: context.currentPlan
        ? `Continue the plan: ${context.currentPlan.slice(0, 200)}`
        : 'Continue from where the previous session left off.',
      ruleAdjustments: [],
    };
  }
}

function validateSuggestion(raw: string): RuleAdjustmentSuggestion['suggestion'] {
  const valid = ['lower_severity', 'disable', 'raise_severity', 'keep'];
  const lower = (raw || '').toLowerCase();
  return valid.includes(lower) ? lower as RuleAdjustmentSuggestion['suggestion'] : 'keep';
}
