/**
 * Session compiler — transforms session data into codex articles.
 *
 * Called after a session ends (or at phase boundaries during long sessions).
 * Reads structured session data and uses the LLM to generate/update wiki pages.
 */

import type { LLMClient } from '@singularity/llm';
import { CodexEngine } from './engine';
import {
  buildSessionSummaryPrompt,
  buildEntityUpdatePrompt,
  buildPatternDetectionPrompt,
  buildPatternArticlePrompt,
  buildDecisionPrompt,
} from './prompts/compile';
import type { SessionCompileData, FileAction } from './prompts/compile';

/** Minimum file interactions to warrant an entity page */
const ENTITY_THRESHOLD = 3;
/** Minimum sessions touching a file before creating an entity page */
const ENTITY_SESSION_THRESHOLD = 2;

export class CodexCompiler {
  private engine: CodexEngine;
  private llm: LLMClient;

  constructor(engine: CodexEngine, llm: LLMClient) {
    this.engine = engine;
    this.llm = llm;
  }

  /**
   * Run the full compile pipeline for a completed session.
   */
  async compileSession(data: SessionCompileData): Promise<{
    pagesCreated: string[];
    pagesUpdated: string[];
  }> {
    const created: string[] = [];
    const updated: string[] = [];

    // 1. Generate session summary page
    const sessionPageId = await this.compileSessionSummary(data);
    created.push(sessionPageId);

    // 2. Update entity pages for heavily-touched files
    const entityResults = await this.compileEntities(data);
    created.push(...entityResults.created);
    updated.push(...entityResults.updated);

    // 3. Extract decision records from plan resets
    const decisionResults = await this.compileDecisions(data);
    created.push(...decisionResults);

    // 4. Update index.md
    this.engine.updateIndexPage();

    // 5. Append to log.md
    const logParts: string[] = [`compile | Session: ${data.title}`];
    if (updated.length > 0) logParts.push(`Updated: ${updated.join(', ')}`);
    if (created.length > 0) logParts.push(`Created: ${created.join(', ')}`);
    if (data.alerts.length > 0) {
      logParts.push(`Alerts: ${data.alerts.length} (${data.alerts.map((a) => a.classification).join(', ')})`);
    }
    this.engine.appendLog(logParts.join('\n'));

    return { pagesCreated: created, pagesUpdated: updated };
  }

  /**
   * Detect patterns across recent sessions.
   * Call this periodically (e.g., after every 5th session compile).
   *
   * Threshold is low: accepts 1+ alerts (single-session recurring patterns)
   * or error patterns to detect workflow anti-patterns.
   */
  async detectPatterns(
    recentAlerts: Array<{
      sessionId: string;
      sessionTitle: string;
      classification: string;
      reason: string;
      files: string[];
    }>,
    recentErrors?: Array<{
      sessionId: string;
      sessionTitle: string;
      command: string;
      exitCode: number;
      snippet: string;
    }>,
  ): Promise<string | null> {
    // Allow detection with just 1 alert if there are also errors, or with 1+ alerts
    if (recentAlerts.length < 1 && (!recentErrors || recentErrors.length < 2)) return null;

    const existingPatterns = this.engine
      .listPages('pattern')
      .map((p) => p.title);

    const messages = buildPatternDetectionPrompt(recentAlerts, existingPatterns, recentErrors);

    try {
      const response = await this.llm.chatJSON<{
        detected: boolean;
        title?: string;
        description?: string;
        sessions?: string[];
        files?: string[];
      }>(messages, { temperature: 0.6, max_tokens: 512 });

      if (!response.detected || !response.title) return null;

      // Generate the pattern article
      const articleMessages = buildPatternArticlePrompt(
        response.title,
        response.description ?? '',
        recentAlerts.slice(0, 3).map((a) => ({
          title: a.sessionTitle,
          id: a.sessionId,
          relevantText: `${a.classification}: ${a.reason}`,
        })),
      );

      const articleResponse = await this.llm.chat(articleMessages, {
        temperature: 0.6,
        max_tokens: 1024,
      });

      const slug = response.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const pageId = `patterns/${slug}.md`;

      this.engine.writePage(
        pageId,
        {
          title: response.title,
          type: 'pattern',
          tags: response.files?.map((f) => f.split('/').pop() ?? f) ?? [],
          sessions: response.sessions ?? [],
          related: [],
        },
        articleResponse.content,
      );

      return pageId;
    } catch {
      return null;
    }
  }

  // ==========================================================================
  // Private compilation steps
  // ==========================================================================

  private async compileSessionSummary(data: SessionCompileData): Promise<string> {
    const messages = buildSessionSummaryPrompt(data);
    const response = await this.llm.chat(messages, {
      temperature: 0.6,
      max_tokens: 1024,
    });

    const dateStr = new Date().toISOString().split('T')[0];
    const slug = data.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50);
    const pageId = `sessions/${dateStr}-${slug}.md`;

    // Extract tags from commands, files, and title for search
    const tags: string[] = [];
    for (const [cmd] of data.topCommands.slice(0, 5)) {
      const first = cmd.split(/\s+/)[0];
      if (first && first.length > 1) tags.push(first);
    }
    for (const [f] of data.topFiles.slice(0, 5)) {
      const name = f.split('/').pop()?.replace(/\.[^.]+$/, '') ?? '';
      if (name && name.length > 1) tags.push(name);
    }
    // Extract tech keywords from title
    const titleWords = data.title.split(/\s+/).filter(w => w.length > 3 && /^[A-Z]/.test(w));
    tags.push(...titleWords);

    this.engine.writePage(
      pageId,
      {
        title: data.title,
        type: 'session',
        tags: [...new Set(tags)].slice(0, 15),
        sessions: [data.sessionId],
        related: data.topFiles.slice(0, 5).map(([f]) => f.split('/').pop() ?? f),
      },
      response.content,
    );

    return pageId;
  }

  private async compileEntities(data: SessionCompileData): Promise<{
    created: string[];
    updated: string[];
  }> {
    const created: string[] = [];
    const updated: string[] = [];

    // Find files with enough activity to warrant an entity page
    const significantFiles = data.topFiles.filter(
      ([, count]) => count >= ENTITY_THRESHOLD,
    );

    for (const [filePath, interactions] of significantFiles) {
      const entityName = filePath.split('/').pop()?.replace(/\.[^.]+$/, '') ?? filePath;
      const slug = entityName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const pageId = `entities/${slug}.md`;

      const existing = this.engine.readPage(pageId);

      // Only create new entity pages if file has been seen in multiple sessions
      // (or if high activity in single session)
      if (!existing && interactions < ENTITY_THRESHOLD * 2) {
        // Check if file appeared in other session pages
        const sessionPages = this.engine.listPages('session');
        const mentionCount = sessionPages.filter((p) =>
          p.body.includes(filePath),
        ).length;
        if (mentionCount < ENTITY_SESSION_THRESHOLD) continue;
      }

      const existingContent = existing ? this.engine.readPageRaw(pageId) : null;

      // Look up file actions for this file
      const fileActionEntry = data.fileActions?.find((fa) => fa.file === filePath);
      const actions: FileAction[] | undefined = fileActionEntry?.actions;

      const messages = buildEntityUpdatePrompt(
        entityName,
        existingContent,
        data,
        [{ file: filePath, interactions, actions }],
      );

      try {
        const response = await this.llm.chat(messages, {
          temperature: 0.6,
          max_tokens: 1024,
        });

        const existingSessions = existing?.sessions ?? [];
        const allSessions = [...new Set([...existingSessions, data.sessionId])];

        this.engine.writePage(
          pageId,
          {
            title: entityName,
            type: 'entity',
            tags: [],
            sessions: allSessions,
            related: [],
          },
          response.content,
        );

        if (existing) {
          updated.push(pageId);
        } else {
          created.push(pageId);
        }
      } catch {
        // Skip this entity on LLM failure
      }
    }

    return { created, updated };
  }

  private async compileDecisions(data: SessionCompileData): Promise<string[]> {
    const created: string[] = [];

    // Find plan resets (major pivots)
    const resets = data.planHistory.filter((p) => p.changeType === 'reset');

    for (let i = 0; i < resets.length; i++) {
      const reset = resets[i];
      const prevPlan = i > 0
        ? resets[i - 1].plan
        : data.planHistory[0]?.plan ?? '(no plan)';

      const messages = buildDecisionPrompt(
        prevPlan,
        reset.plan,
        `Turn ${reset.turn} of session "${data.title}"\nSession outline:\n${data.indexSummary.slice(0, 500)}`,
      );

      try {
        const response = await this.llm.chat(messages, {
          temperature: 0.6,
          max_tokens: 512,
        });

        // Extract title from the LLM response (first H1)
        const titleMatch = response.content.match(/^#\s+(.+)$/m);
        const title = titleMatch ? titleMatch[1].trim() : `Decision at turn ${reset.turn}`;

        const dateStr = new Date().toISOString().split('T')[0];
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50);
        const pageId = `decisions/${dateStr}-${slug}.md`;

        this.engine.writePage(
          pageId,
          {
            title,
            type: 'decision',
            tags: [],
            sessions: [data.sessionId],
            related: [],
          },
          response.content,
        );

        created.push(pageId);
      } catch {
        // Skip on LLM failure
      }
    }

    return created;
  }
}
