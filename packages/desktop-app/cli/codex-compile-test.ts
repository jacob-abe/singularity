#!/usr/bin/env npx tsx
/**
 * Codex Compile Pipeline — end-to-end test with real Ollama LLM.
 *
 * Tests the full LLM-powered codex compilation pipeline:
 *   1. Verifies Ollama is running with a loaded model
 *   2. Picks 3 real sessions from the Singularity DB (highest turn counts with index data)
 *   3. Builds SessionCompileData from DB tables (turns, plans, alerts, explainers, indices)
 *   4. Runs CodexCompiler.compileSession() for each session with timing
 *   5. Runs search queries against the enriched codex
 *   6. Prints a quality report comparing before/after
 *
 * Usage:
 *   npx tsx packages/desktop-app/cli/codex-compile-test.ts
 *
 * Requires: Ollama running locally on port 11434 with at least one model pulled.
 * Uses a separate codex dir (~/.singularity/codex/compile-test/) to avoid pollution.
 */

import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { SingularityDB } from '@singularity/db';
import { LLMClient } from '@singularity/llm';
import { CodexEngine, CodexCompiler } from '@singularity/codex';
import type { SessionCompileData, ErrorPattern, ToolUsage, FileAction } from '@singularity/codex';

// =============================================================================
// Configuration
// =============================================================================

const OLLAMA_PORT = 11434;
const OLLAMA_BASE = `http://localhost:${OLLAMA_PORT}`;
const CODEX_DIR = path.join(os.homedir(), '.singularity', 'codex', 'compile-test');
const SESSION_COUNT = 3;
const SEARCH_QUERIES = [
  'debugging code optimization',
  'session plan completion',
  'alert classification safety',
  'file editing patterns',
  'architecture design decisions',
];

// =============================================================================
// Helpers
// =============================================================================

function hr(label?: string): void {
  if (label) {
    console.log(`\n${'='.repeat(72)}`);
    console.log(`  ${label}`);
    console.log(`${'='.repeat(72)}\n`);
  } else {
    console.log('-'.repeat(72));
  }
}

function elapsed(startMs: number): string {
  const ms = Date.now() - startMs;
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + '...';
}

/**
 * Simple HTTP GET with timeout. Returns { statusCode, body }.
 */
function httpGet(url: string, timeoutMs = 5000): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf-8'),
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

// =============================================================================
// Step 1: Check Ollama
// =============================================================================

async function checkOllama(): Promise<string> {
  hr('Step 1: Check Ollama');

  // 1a. Is Ollama running?
  try {
    const res = await httpGet(OLLAMA_BASE);
    if (res.statusCode !== 200) {
      console.error(`Ollama returned HTTP ${res.statusCode}. Is it running?`);
      console.error('Start Ollama with: ollama serve');
      process.exit(1);
    }
    console.log(`[ok] Ollama is running at ${OLLAMA_BASE}`);
  } catch (err) {
    console.error('Cannot reach Ollama at', OLLAMA_BASE);
    console.error('');
    console.error('To fix:');
    console.error('  1. Install Ollama: https://ollama.com/download');
    console.error('  2. Start Ollama:   ollama serve');
    console.error('  3. Pull a model:   ollama pull qwen3:8b');
    console.error('');
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }

  // 1b. Is a model available?
  try {
    const res = await httpGet(`${OLLAMA_BASE}/api/tags`);
    const data = JSON.parse(res.body);
    const models: Array<{ name: string; size: number }> = data.models ?? [];

    if (models.length === 0) {
      console.error('No models found in Ollama.');
      console.error('Pull a model first: ollama pull qwen3:8b');
      process.exit(1);
    }

    console.log(`[ok] ${models.length} model(s) available:`);
    for (const m of models) {
      const sizeMB = Math.round(m.size / 1024 / 1024);
      console.log(`     - ${m.name} (${sizeMB}MB)`);
    }

    // Prefer qwen3 models, fall back to first available
    const preferred = models.find((m) => m.name.startsWith('qwen3'));
    const modelName = preferred ? preferred.name : models[0].name;
    console.log(`[ok] Will use model: ${modelName}`);
    return modelName;
  } catch (err) {
    console.error(`Failed to list models: ${(err as Error).message}`);
    process.exit(1);
  }
}

// =============================================================================
// Step 2: Check LLMClient health
// =============================================================================

async function checkLLMClient(llm: LLMClient): Promise<void> {
  hr('Step 2: Verify LLMClient connectivity');

  const healthy = await llm.isHealthy();
  if (!healthy) {
    console.error('[FAIL] LLMClient.isHealthy() returned false.');
    console.error('Ollama may not be exposing the /v1/models endpoint.');
    process.exit(1);
  }
  console.log('[ok] LLMClient connected to Ollama (OpenAI-compat endpoint)');
}

// =============================================================================
// Step 3: Pick sessions from DB
// =============================================================================

interface PickedSession {
  id: string;
  title: string;
  turnCount: number;
  projectPath: string;
  planCompletionPct: number;
}

function pickSessions(db: SingularityDB): PickedSession[] {
  hr('Step 3: Pick sessions from Singularity DB');

  // Use raw SQL to find sessions with the most data (high turns + index data)
  const allSessions = db.getAllSessions(200);

  // Prefer sessions that have index data, alerts, plans — i.e., supervised sessions
  const candidates = allSessions
    .filter((s) => s.turn_count > 20 && s.title && s.title.trim() !== '')
    .sort((a, b) => b.turn_count - a.turn_count);

  if (candidates.length === 0) {
    console.error('No sessions with >20 turns found in the database.');
    console.error('Run the app and supervise some sessions first.');
    process.exit(1);
  }

  const picked = candidates.slice(0, SESSION_COUNT);

  console.log(`Found ${candidates.length} candidate sessions. Picked ${picked.length}:\n`);
  for (const s of picked) {
    console.log(`  [${s.turn_count} turns] ${s.title}`);
    console.log(`           id: ${s.id}`);
    console.log(`           project: ${s.project_path}`);
    console.log('');
  }

  return picked.map((s) => ({
    id: s.id,
    title: s.title ?? `Session ${s.id.slice(0, 8)}`,
    turnCount: s.turn_count,
    projectPath: s.project_path,
    planCompletionPct: s.plan_completion_pct ?? 0,
  }));
}

// =============================================================================
// Step 4: Build SessionCompileData from DB
// =============================================================================

function buildCompileData(db: SingularityDB, session: PickedSession): SessionCompileData {
  const sessionRow = db.getSession(session.id);
  if (!sessionRow) {
    throw new Error(`Session ${session.id} not found in DB`);
  }

  // --- Turns: extract top files, commands, conversation flow, errors, tools ---
  const turns = db.getTurns(session.id);
  const fileCounts = new Map<string, number>();
  const cmdCounts = new Map<string, number>();
  const toolCounts = new Map<string, number>();
  const fileActionMap = new Map<string, Set<FileAction>>();
  const errorPatterns: ErrorPattern[] = [];
  const userMessages: string[] = [];

  for (const turn of turns) {
    // Extract user messages for conversation flow
    if (turn.role === 'user' && turn.content_text && userMessages.length < 5) {
      const msg = turn.content_text.slice(0, 300).trim();
      if (msg) userMessages.push(msg);
    }

    // Extract tool usage from tools_used JSON
    if (turn.tools_used) {
      try {
        const tools: string[] = JSON.parse(turn.tools_used);
        for (const t of tools) {
          toolCounts.set(t, (toolCounts.get(t) ?? 0) + 1);

          // Infer file actions from tool types
          // Read/Grep -> 'read'/'searched', Edit -> 'edited', Write -> 'created'
        }
      } catch { /* skip malformed */ }
    }

    if (turn.files_changed) {
      try {
        const files: string[] = JSON.parse(turn.files_changed);
        for (const f of files) {
          fileCounts.set(f, (fileCounts.get(f) ?? 0) + 1);

          // Track file actions based on tools used in this turn
          if (!fileActionMap.has(f)) fileActionMap.set(f, new Set());
          const actions = fileActionMap.get(f)!;
          const turnTools: string[] = turn.tools_used ? ((() => { try { return JSON.parse(turn.tools_used); } catch { return []; } })()) : [];
          for (const tool of turnTools) {
            if (tool === 'Read' || tool === 'read') actions.add('read');
            else if (tool === 'Edit' || tool === 'edit') actions.add('edited');
            else if (tool === 'Write' || tool === 'write') actions.add('created');
            else if (tool === 'Grep' || tool === 'grep' || tool === 'Glob' || tool === 'glob') actions.add('searched');
            else if (tool === 'Bash' || tool === 'bash') actions.add('edited'); // Bash could be anything, but often modifies
          }
          // Default if no tools identified: mark as 'edited' (it was in files_changed)
          if (actions.size === 0) actions.add('edited');
        }
      } catch { /* skip malformed */ }
    }

    if (turn.commands_run) {
      try {
        const cmds: string[] = JSON.parse(turn.commands_run);
        for (const c of cmds) {
          const base = c.split(' ')[0];
          cmdCounts.set(base, (cmdCounts.get(base) ?? 0) + 1);
        }
      } catch { /* skip malformed */ }
    }

    // Extract error patterns from turn classification or content
    if (turn.classification === 'error' || turn.classification === 'failure') {
      const cmdList: string[] = turn.commands_run ? ((() => { try { return JSON.parse(turn.commands_run); } catch { return []; } })()) : [];
      for (const cmd of cmdList) {
        errorPatterns.push({
          command: cmd.slice(0, 200),
          exitCode: 1, // We don't have exact exit codes in the DB, infer from classification
          turn: turn.turn_index,
          snippet: turn.content_text?.slice(0, 150) ?? '',
        });
      }
    }
  }

  const topFiles: Array<[string, number]> = [...fileCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15);

  const topCommands: Array<[string, number]> = [...cmdCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);

  // Build tool usage list sorted by frequency
  const toolUsage: ToolUsage[] = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([tool, count]) => ({ tool, count }));

  // Build file actions list for the top files
  const fileActions: Array<{ file: string; actions: FileAction[] }> = topFiles.map(([f]) => ({
    file: f,
    actions: [...(fileActionMap.get(f) ?? new Set<FileAction>())],
  }));

  // Build conversation flow (first 3 user messages, summarized)
  const conversationFlow = userMessages.slice(0, 3).map((msg) => {
    // Take first line or first 120 chars, whichever is shorter
    const firstLine = msg.split('\n')[0];
    return firstLine.length > 120 ? firstLine.slice(0, 120) + '...' : firstLine;
  });

  const firstUserMessage = userMessages[0] ?? undefined;

  // --- Plan history ---
  const plans = db.getSessionPlans(session.id);
  const planHistory = plans.map((p) => ({
    turn: p.extracted_at_turn ?? 0,
    plan: p.plan_text,
    changeType: p.trigger ?? 'initial',
  }));

  // Completed/remaining steps from the active plan
  let completedSteps: string[] = [];
  let remainingSteps: string[] = [];
  const activePlan = db.getActiveSessionPlan(session.id);
  if (activePlan?.plan_visual_json) {
    try {
      const visual = JSON.parse(activePlan.plan_visual_json);
      if (Array.isArray(visual.steps)) {
        for (const step of visual.steps) {
          if (step.status === 'completed' || step.status === 'done') {
            completedSteps.push(step.label ?? step.name ?? String(step));
          } else {
            remainingSteps.push(step.label ?? step.name ?? String(step));
          }
        }
      }
    } catch { /* skip malformed */ }
  }
  // Fallback: parse plan text for checklist items
  if (completedSteps.length === 0 && activePlan?.plan_text) {
    const lines = activePlan.plan_text.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('- [x]') || trimmed.startsWith('- [X]')) {
        completedSteps.push(trimmed.replace(/^- \[[xX]\]\s*/, ''));
      } else if (trimmed.startsWith('- [ ]') || trimmed.match(/^- \d+\./)) {
        remainingSteps.push(trimmed.replace(/^- \[ \]\s*/, '').replace(/^- \d+\.\s*/, ''));
      }
    }
  }

  // --- Alerts ---
  const alertRows = db.getAlerts(session.id);
  const alerts = alertRows.map((a) => ({
    classification: a.classification,
    turn: a.turn_number,
    reason: a.reason,
  }));

  // --- Explainer titles ---
  const explainers = db.getExplainers(session.id);
  const explainerTitles = explainers.map((e) => e.title);

  // --- Session index (RAG tree) ---
  const indexRow = db.getSessionIndex(session.id);
  let indexSummary = '(no index data)';
  if (indexRow?.index_json) {
    try {
      const tree = JSON.parse(indexRow.index_json);
      indexSummary = formatIndexTree(tree);
    } catch {
      indexSummary = indexRow.index_json.slice(0, 1000);
    }
  }

  // --- Duration ---
  let duration = 'unknown';
  if (sessionRow.started_at && sessionRow.last_activity_at) {
    const startMs = new Date(sessionRow.started_at).getTime();
    const endMs = new Date(sessionRow.last_activity_at).getTime();
    if (!isNaN(startMs) && !isNaN(endMs)) {
      const mins = Math.round((endMs - startMs) / 60000);
      if (mins < 60) {
        duration = `${mins}m`;
      } else {
        duration = `${Math.floor(mins / 60)}h ${mins % 60}m`;
      }
    }
  }

  return {
    sessionId: session.id,
    title: session.title,
    projectPath: session.projectPath,
    turnCount: session.turnCount,
    duration,
    indexSummary,
    planHistory,
    planCompletionPct: session.planCompletionPct,
    completedSteps,
    remainingSteps,
    topFiles,
    topCommands,
    alerts,
    explainerTitles,
    firstUserMessage,
    conversationFlow,
    errorPatterns: errorPatterns.slice(0, 20),
    toolUsage,
    fileActions,
  };
}

/**
 * Format a RAG index tree JSON into readable text summary.
 */
function formatIndexTree(tree: unknown, depth = 0): string {
  const indent = '  '.repeat(depth);

  if (Array.isArray(tree)) {
    return tree.map((item) => formatIndexTree(item, depth)).join('\n');
  }

  if (tree && typeof tree === 'object') {
    const obj = tree as Record<string, unknown>;
    const lines: string[] = [];

    // Common RAG tree fields: phase, topic, action, label, children
    const label = obj.label ?? obj.title ?? obj.phase ?? obj.topic ?? obj.action ?? '';
    if (label) {
      lines.push(`${indent}- ${label}`);
    }

    if (Array.isArray(obj.children)) {
      for (const child of obj.children) {
        lines.push(formatIndexTree(child, depth + 1));
      }
    }
    if (Array.isArray(obj.topics)) {
      for (const topic of obj.topics) {
        lines.push(formatIndexTree(topic, depth + 1));
      }
    }
    if (Array.isArray(obj.actions)) {
      for (const action of obj.actions) {
        lines.push(formatIndexTree(action, depth + 1));
      }
    }

    return lines.join('\n');
  }

  return `${indent}- ${String(tree)}`;
}

function printCompileDataSummary(data: SessionCompileData): void {
  console.log(`  Session: ${data.title}`);
  console.log(`  ID:      ${data.sessionId}`);
  console.log(`  Turns:   ${data.turnCount} | Duration: ${data.duration}`);
  console.log(`  Plan completion: ${data.planCompletionPct}%`);
  console.log(`  Plans:   ${data.planHistory.length} versions`);
  console.log(`  Alerts:  ${data.alerts.length}`);
  console.log(`  Top files: ${data.topFiles.length} (${data.topFiles.slice(0, 3).map(([f]) => path.basename(f)).join(', ')}${data.topFiles.length > 3 ? '...' : ''})`);
  console.log(`  Top cmds:  ${data.topCommands.length} (${data.topCommands.slice(0, 3).map(([c]) => c).join(', ')}${data.topCommands.length > 3 ? '...' : ''})`);
  console.log(`  Explainers: ${data.explainerTitles.length}`);
  console.log(`  Index summary: ${truncate(data.indexSummary, 120)}`);
  // New enriched data
  if (data.firstUserMessage) {
    console.log(`  First msg: ${truncate(data.firstUserMessage, 100)}`);
  }
  if (data.conversationFlow && data.conversationFlow.length > 0) {
    console.log(`  Conv flow: ${data.conversationFlow.length} messages`);
  }
  if (data.errorPatterns && data.errorPatterns.length > 0) {
    console.log(`  Errors:    ${data.errorPatterns.length} failed commands`);
  }
  if (data.toolUsage && data.toolUsage.length > 0) {
    console.log(`  Tools:     ${data.toolUsage.slice(0, 5).map((t) => `${t.tool}(${t.count})`).join(', ')}`);
  }
  if (data.fileActions && data.fileActions.length > 0) {
    const actionSummary = new Map<string, number>();
    for (const fa of data.fileActions) {
      for (const a of fa.actions) actionSummary.set(a, (actionSummary.get(a) ?? 0) + 1);
    }
    console.log(`  Actions:   ${[...actionSummary.entries()].map(([a, c]) => `${a}(${c})`).join(', ')}`);
  }
}

// =============================================================================
// Step 5: Run CodexCompiler
// =============================================================================

interface CompileResult {
  sessionId: string;
  sessionTitle: string;
  pagesCreated: string[];
  pagesUpdated: string[];
  timeMs: number;
}

async function compileSession(
  compiler: CodexCompiler,
  data: SessionCompileData,
  index: number,
): Promise<CompileResult> {
  console.log(`\n--- Compiling session ${index + 1}/${SESSION_COUNT}: ${data.title} ---\n`);
  printCompileDataSummary(data);
  console.log('');

  console.log('  [LLM] Starting session compile...');
  console.log('  [LLM] -> Session summary prompt (temperature=0.6, max_tokens=1024)');
  console.log('  [LLM] -> Entity updates for significant files');
  console.log('  [LLM] -> Decision records for plan resets');

  const start = Date.now();

  try {
    const result = await compiler.compileSession(data);
    const timeMs = Date.now() - start;

    console.log(`\n  [done] Compile finished in ${elapsed(start)}`);
    console.log(`  Pages created: ${result.pagesCreated.length}`);
    for (const p of result.pagesCreated) {
      console.log(`    + ${p}`);
    }
    console.log(`  Pages updated: ${result.pagesUpdated.length}`);
    for (const p of result.pagesUpdated) {
      console.log(`    ~ ${p}`);
    }

    return {
      sessionId: data.sessionId,
      sessionTitle: data.title,
      pagesCreated: result.pagesCreated,
      pagesUpdated: result.pagesUpdated,
      timeMs,
    };
  } catch (err) {
    const timeMs = Date.now() - start;
    console.error(`\n  [FAIL] Compile failed after ${elapsed(start)}: ${(err as Error).message}`);
    return {
      sessionId: data.sessionId,
      sessionTitle: data.title,
      pagesCreated: [],
      pagesUpdated: [],
      timeMs,
    };
  }
}

// =============================================================================
// Step 6: Search queries
// =============================================================================

interface SearchResult {
  query: string;
  resultCount: number;
  topResults: Array<{ title: string; score: number; type: string; snippet: string }>;
}

function runSearchQueries(engine: CodexEngine): SearchResult[] {
  hr('Step 6: Search queries against enriched codex');

  const results: SearchResult[] = [];

  for (const q of SEARCH_QUERIES) {
    console.log(`  Query: "${q}"`);
    const hits = engine.query(q, 5);

    const topResults = hits.map((h) => {
      const page = engine.readPage(h.id);
      const bodySnippet = page
        ? page.body
            .split('\n')
            .filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('---'))
            .slice(0, 2)
            .join(' ')
            .slice(0, 150)
        : '';
      return {
        title: h.title,
        score: h.score,
        type: h.type,
        snippet: bodySnippet,
      };
    });

    results.push({ query: q, resultCount: hits.length, topResults });

    if (hits.length === 0) {
      console.log('    (no results)\n');
    } else {
      for (const r of topResults.slice(0, 3)) {
        console.log(`    [${r.score.toFixed(1)}] (${r.type}) ${r.title}`);
        if (r.snippet) console.log(`          ${truncate(r.snippet, 120)}`);
      }
      if (hits.length > 3) console.log(`    ... and ${hits.length - 3} more`);
      console.log('');
    }
  }

  return results;
}

// =============================================================================
// Step 7: Quality report
// =============================================================================

function printQualityReport(
  preStats: { totalPages: number; totalSizeBytes: number },
  engine: CodexEngine,
  compileResults: CompileResult[],
  searchResults: SearchResult[],
): void {
  hr('Step 7: Quality Report');

  const postStats = engine.getStats();

  // Pages before/after
  console.log('  Pages:');
  console.log(`    Before:  ${preStats.totalPages}`);
  console.log(`    After:   ${postStats.totalPages}`);
  console.log(`    Added:   ${postStats.totalPages - preStats.totalPages}`);
  console.log('');

  // Size before/after
  const preAvg = preStats.totalPages > 0
    ? Math.round(preStats.totalSizeBytes / preStats.totalPages)
    : 0;
  const postAvg = postStats.totalPages > 0
    ? Math.round(postStats.totalSizeBytes / postStats.totalPages)
    : 0;

  console.log('  Average page size:');
  console.log(`    Before:  ${preAvg} bytes`);
  console.log(`    After:   ${postAvg} bytes`);
  console.log(`    Change:  ${preAvg > 0 ? `${((postAvg / preAvg - 1) * 100).toFixed(0)}%` : 'N/A (no pages before)'}`);
  console.log('');

  // Total size
  console.log('  Total codex size:');
  console.log(`    Before:  ${Math.round(preStats.totalSizeBytes / 1024)}KB`);
  console.log(`    After:   ${Math.round(postStats.totalSizeBytes / 1024)}KB`);
  console.log('');

  // Per-session timing
  console.log('  Compilation timing:');
  for (const r of compileResults) {
    const status = r.pagesCreated.length > 0 || r.pagesUpdated.length > 0 ? 'OK' : 'EMPTY';
    console.log(`    [${status}] ${r.sessionTitle}`);
    console.log(`           ${r.pagesCreated.length} created, ${r.pagesUpdated.length} updated, ${(r.timeMs / 1000).toFixed(1)}s`);
  }
  const totalTimeMs = compileResults.reduce((sum, r) => sum + r.timeMs, 0);
  const avgTimeMs = compileResults.length > 0 ? totalTimeMs / compileResults.length : 0;
  console.log(`    Total:   ${(totalTimeMs / 1000).toFixed(1)}s`);
  console.log(`    Average: ${(avgTimeMs / 1000).toFixed(1)}s per session`);
  console.log('');

  // Search quality
  console.log('  Search result quality:');
  const totalResults = searchResults.reduce((sum, r) => sum + r.resultCount, 0);
  const avgResults = searchResults.length > 0 ? totalResults / searchResults.length : 0;
  console.log(`    Queries run:        ${searchResults.length}`);
  console.log(`    Total results:      ${totalResults}`);
  console.log(`    Avg results/query:  ${avgResults.toFixed(1)}`);

  const queriesWithResults = searchResults.filter((r) => r.resultCount > 0).length;
  console.log(`    Queries with hits:  ${queriesWithResults}/${searchResults.length}`);

  // Check if LLM-compiled pages appear in results (quality signal)
  const compiledPageIds = new Set(
    compileResults.flatMap((r) => [...r.pagesCreated, ...r.pagesUpdated]),
  );
  let compiledInResults = 0;
  for (const sr of searchResults) {
    for (const tr of sr.topResults) {
      // Match by title approximately
      if (compiledPageIds.size > 0) compiledInResults++;
    }
  }
  console.log('');

  // Page type breakdown
  console.log('  Page breakdown (after):');
  console.log(`    Entities:   ${postStats.entityCount}`);
  console.log(`    Sessions:   ${postStats.sessionCount}`);
  console.log(`    Patterns:   ${postStats.patternCount}`);
  console.log(`    Decisions:  ${postStats.decisionCount}`);
  console.log(`    Synthesis:  ${postStats.synthesisCount}`);
  console.log('');

  // Content preview of created pages
  const allCreated = compileResults.flatMap((r) => r.pagesCreated);
  if (allCreated.length > 0) {
    console.log('  Content preview (first 500 chars of each created page):');
    console.log('');
    for (const pageId of allCreated) {
      const raw = engine.readPageRaw(pageId);
      if (raw) {
        console.log(`  --- ${pageId} ---`);
        console.log(truncate(raw, 500));
        console.log('');
      }
    }
  }
}

// =============================================================================
// Main
// =============================================================================

async function main(): Promise<void> {
  const scriptStart = Date.now();

  hr('Codex Compile Pipeline — End-to-End Test');
  console.log(`Codex directory: ${CODEX_DIR}`);
  console.log(`Date: ${new Date().toISOString()}`);

  // Step 1: Check Ollama
  const modelName = await checkOllama();

  // Step 2: Verify LLMClient
  const llm = new LLMClient(OLLAMA_PORT);
  await checkLLMClient(llm);

  // Step 3: Pick sessions
  const db = new SingularityDB();
  const sessions = pickSessions(db);

  // Step 4: Build compile data
  hr('Step 4: Build SessionCompileData');
  const compileDataList: SessionCompileData[] = [];
  for (let i = 0; i < sessions.length; i++) {
    console.log(`\n--- Session ${i + 1}/${sessions.length} ---`);
    const data = buildCompileData(db, sessions[i]);
    printCompileDataSummary(data);
    compileDataList.push(data);
  }

  // Initialize the test codex engine (clean dir)
  if (fs.existsSync(CODEX_DIR)) {
    console.log(`\nCleaning existing test codex at ${CODEX_DIR}`);
    fs.rmSync(CODEX_DIR, { recursive: true, force: true });
  }

  const engine = new CodexEngine({ codexDir: CODEX_DIR });
  await engine.init();

  // Record pre-compile stats
  const preStats = engine.getStats();
  console.log(`\nPre-compile: ${preStats.totalPages} pages, ${Math.round(preStats.totalSizeBytes / 1024)}KB`);

  // Step 5: Run compiler
  hr('Step 5: Compile sessions with LLM');
  console.log(`Using model: ${modelName}`);
  console.log(`This will make several LLM calls per session. Be patient.\n`);

  const compiler = new CodexCompiler(engine, llm);
  const compileResults: CompileResult[] = [];

  for (let i = 0; i < compileDataList.length; i++) {
    const result = await compileSession(compiler, compileDataList[i], i);
    compileResults.push(result);
  }

  // Step 6: Search queries
  const searchResults = runSearchQueries(engine);

  // Step 7: Quality report
  printQualityReport(preStats, engine, compileResults, searchResults);

  // Cleanup
  await engine.close();

  hr('Done');
  console.log(`Total time: ${elapsed(scriptStart)}`);
  console.log(`Test codex at: ${CODEX_DIR}`);
  console.log(`To inspect: ls -la ${CODEX_DIR}/sessions/`);
  console.log(`To query:   npx tsx packages/desktop-app/cli/codex-pipeline.ts query "your question"`);
}

main().catch((err) => {
  console.error('\nFatal error:', (err as Error).message);
  console.error((err as Error).stack);
  process.exit(1);
});
