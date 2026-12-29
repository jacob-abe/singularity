/**
 * IPC handlers for the Codex knowledge base.
 */

import { ipcMain } from 'electron';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { IPC_CHANNELS, type CodexProcessingProgress, type CodexQueryResult } from '../../shared/types';
import { CodexEngine } from '@singularity/codex';
import type { CodexSearchResult, CodexPage, CodexStats } from '@singularity/codex';
import { LLMClient } from '@singularity/llm';
import type { ChatMessage } from '@singularity/llm';
import type { CodexProcessor } from '../codex-processor';

/** Singleton codex engine — initialized lazily on first use */
let engine: CodexEngine | null = null;

/** Default codex directory — must match CodexProcessor.DEFAULT_CODEX_DIR */
const DEFAULT_CODEX_DIR = path.join(os.homedir(), '.singularity', 'codex', 'default');
/** Legacy codex directory from CLI pipeline */
const LEGACY_CODEX_DIR = path.join(os.homedir(), '.singularity', 'codex', 'all-sessions');

function resolveCodexDir(): string {
  // Prefer the default dir used by CodexProcessor
  if (fs.existsSync(DEFAULT_CODEX_DIR)) {
    return DEFAULT_CODEX_DIR;
  }
  // Fall back to legacy all-sessions dir (from CLI pipeline)
  if (fs.existsSync(LEGACY_CODEX_DIR)) {
    return LEGACY_CODEX_DIR;
  }
  // Neither exists yet — use default (will be created on first compile)
  return DEFAULT_CODEX_DIR;
}

async function getEngine(): Promise<CodexEngine> {
  if (!engine) {
    engine = new CodexEngine({ codexDir: resolveCodexDir(), watch: true });
    await engine.init();
  }
  return engine;
}

/** Codex processor reference — set by the main process after initialization */
let codexProcessor: CodexProcessor | null = null;

export function setCodexProcessor(processor: CodexProcessor): void {
  codexProcessor = processor;
}

export function registerCodexHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.CODEX_SEARCH,
    async (_event, query: string, limit?: number): Promise<CodexSearchResult[]> => {
      const eng = await getEngine();
      return eng.query(query, limit ?? 10);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.CODEX_READ_PAGE,
    async (_event, pageId: string): Promise<CodexPage | null> => {
      const eng = await getEngine();
      return eng.readPage(pageId);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.CODEX_LIST_PAGES,
    async (_event, type?: string): Promise<CodexPage[]> => {
      const eng = await getEngine();
      return eng.listPages(type);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.CODEX_STATS,
    async (): Promise<CodexStats> => {
      const eng = await getEngine();
      return eng.getStats();
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.CODEX_PROCESSING_PROGRESS,
    async (): Promise<CodexProcessingProgress> => {
      if (codexProcessor) {
        return codexProcessor.getProgress();
      }
      return { processed: 0, total: 0, running: false };
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.CODEX_QUERY,
    async (_event, question: string): Promise<CodexQueryResult> => {
      try {
        const eng = await getEngine();

        // Search for the top 5 most relevant pages
        const searchResults = eng.query(question, 5);

        if (searchResults.length === 0) {
          return {
            answer: 'No relevant articles found in the knowledge base for your question. Try a different query, or wait for more sessions to be processed into the codex.',
            sources: [],
          };
        }

        // Read the full content of each relevant page
        const sourcePages: Array<{ id: string; title: string; type: string; body: string }> = [];
        for (const result of searchResults) {
          const page = eng.readPage(result.id);
          if (page) {
            sourcePages.push({
              id: page.id,
              title: page.title,
              type: page.type,
              body: page.body,
            });
          }
        }

        if (sourcePages.length === 0) {
          return {
            answer: 'Found matching pages but could not read their content.',
            sources: [],
          };
        }

        // Build the article context for the LLM
        const articlesContext = sourcePages
          .map((p, i) => {
            // Truncate very long pages to avoid context overflow
            const body = p.body.length > 3000 ? p.body.slice(0, 3000) + '\n...(truncated)' : p.body;
            return `### Article ${i + 1}: ${p.title} (${p.type})\nID: ${p.id}\n\n${body}`;
          })
          .join('\n\n---\n\n');

        const systemPrompt = `/no_think
You are a knowledge base assistant. Answer the user's question using ONLY the provided codex articles as context. Cite specific sessions and files. If the answer isn't in the provided articles, say so.

## Codex Articles
${articlesContext}

## Question
${question}`;

        // Send to the LLM via local server on port 11434
        const llmClient = new LLMClient(11434);

        const messages: ChatMessage[] = [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: question },
        ];

        const response = await llmClient.chat(messages, {
          temperature: 0.6,
          max_tokens: 1024,
        });

        return {
          answer: response.content,
          sources: sourcePages.map((p) => ({
            id: p.id,
            title: p.title,
            type: p.type,
          })),
        };
      } catch (err) {
        console.error('[Codex] Query error:', err instanceof Error ? err.message : String(err));
        return {
          answer: '',
          sources: [],
          error: `Failed to query: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );
}

/** Shut down the codex engine cleanly on app quit */
export async function shutdownCodex(): Promise<void> {
  if (engine) {
    await engine.close();
    engine = null;
  }
}
