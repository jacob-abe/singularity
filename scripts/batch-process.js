#!/usr/bin/env node
/**
 * Batch processor for Singularity AI features.
 *
 * Processes sessions through the LLM pipeline to populate:
 * - Titles (from session content)
 * - RAG indices (hierarchical Phase > Topic > Action tree)
 * - Plans (from first user message + context)
 * - Reports (narrative summaries)
 *
 * Usage:
 *   node scripts/batch-process.js titles [--limit N] [--min-turns N]
 *   node scripts/batch-process.js indices [--limit N]
 *   node scripts/batch-process.js plans [--limit N]
 *   node scripts/batch-process.js all [--limit N]
 */

const { SingularityDB } = require('../packages/db/dist/index.js');
const { LLMClient } = require('../packages/llm/dist/client.js');
const { SessionIndexBuilder } = require('../packages/rag/dist/builder.js');
const http = require('http');

// ============================================================================
// Config
// ============================================================================

const DB_PATH = process.env.SINGULARITY_DB || `${process.env.HOME}/.singularity/singularity.db`;
const LLM_PORT = parseInt(process.env.LLM_PORT || '11434');
const DEFAULT_LIMIT = 50;
const DEFAULT_MIN_TURNS = 20;

// ============================================================================
// DB Helpers
// ============================================================================

function getTurnsForSession(db, sessionId) {
  const rows = db.getTurns(sessionId);
  return rows.map(row => ({
    role: row.role,
    content: row.content_text || '',
    tools_used: safeParseJSON(row.tools_used, []),
    files_changed: safeParseJSON(row.files_changed, []),
    commands_run: safeParseJSON(row.commands_run, []),
    thinking_logs: safeParseJSON(row.thinking_logs, []),
  }));
}

function safeParseJSON(str, fallback) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function getSessionSummaryData(turns) {
  const commandCounts = new Map();
  const fileCounts = new Map();
  let firstUserMessage = '';
  let bestPlanMessage = ''; // Longest/most structured user message in first 10
  let userMessages = [];
  let userMsgCount = 0;

  for (const turn of turns) {
    if (turn.role === 'user' && turn.content?.trim()) {
      if (!firstUserMessage) firstUserMessage = turn.content;
      userMessages.push(turn.content.slice(0, 200));
      // Track the most structured user message in first 10 (likely contains the real plan)
      if (userMsgCount < 10) {
        const hasStructure = /^#+\s/m.test(turn.content) || /^\d+\.\s/m.test(turn.content) || /^[-*]\s/m.test(turn.content);
        if (hasStructure && turn.content.length > bestPlanMessage.length) {
          bestPlanMessage = turn.content;
        } else if (!bestPlanMessage && turn.content.length > firstUserMessage.length) {
          bestPlanMessage = turn.content;
        }
      }
      userMsgCount++;
    }
    if (turn.commands_run) {
      for (const cmd of turn.commands_run) {
        if (cmd.command) {
          const normalized = cmd.command.trim().split(/\s+/).slice(0, 3).join(' ').slice(0, 60);
          commandCounts.set(normalized, (commandCounts.get(normalized) || 0) + 1);
        }
      }
    }
    if (turn.files_changed) {
      for (const f of turn.files_changed) {
        const fp = typeof f === 'string' ? f : f?.file_path;
        if (fp && typeof fp === 'string') {
          const name = fp.split('/').pop();
          fileCounts.set(name, (fileCounts.get(name) || 0) + 1);
        }
      }
    }
  }

  const topCommands = [...commandCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const topFiles = [...fileCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);

  return { firstUserMessage, bestPlanMessage: bestPlanMessage || firstUserMessage, userMessages, topCommands, topFiles };
}

// ============================================================================
// Title Generation
// ============================================================================

async function generateTitle(client, session, turns) {
  const { firstUserMessage, topCommands, topFiles } = getSessionSummaryData(turns);

  if (!firstUserMessage && topCommands.length === 0) {
    return null; // Can't generate a meaningful title
  }

  // Extract project name from path
  const projectName = session.project_path?.split('/').pop() || 'Unknown project';

  const system = `/no_think
Generate a concise 3-7 word title for this coding session.
Output ONLY the title text. No quotes, no explanation, no markdown, no punctuation at end.

Rules:
- Focus on SPECIFIC files, features, or commands — not vague actions
- GOOD: "Fix Auth Token Refresh Bug", "Migrate Schema to PostgreSQL", "Setup Docker CI Pipeline"
- BAD: "Optimizing Performance", "Working on Code", "Development Session", "Tool Session"
- NEVER start with "Optimizing" or "Fixing" without saying WHAT was optimized/fixed
- Include the actual technology: React, Docker, PostgreSQL, Redis, etc.
- For agent sessions, describe the SPECIFIC TASK from commands/files, not the agent role
- Prioritize commands and files over user messages for determining what happened
- Each title must be unique — if the session edits specific files, mention them`;

  const parts = [];
  parts.push(`Project: ${projectName}`);
  parts.push(`Session turns: ${session.turn_count}`);

  if (firstUserMessage) {
    parts.push(`\nFirst user message (session intent):\n"${firstUserMessage.slice(0, 500)}"`);
  }

  if (topCommands.length > 0) {
    parts.push(`\nTop commands: ${topCommands.map(([c, n]) => `${c} (${n}x)`).join(', ')}`);
  }

  if (topFiles.length > 0) {
    parts.push(`\nTop files edited: ${topFiles.map(([f, n]) => `${f} (${n}x)`).join(', ')}`);
  }

  // Sample more user messages for context
  const { userMessages } = getSessionSummaryData(turns);
  if (userMessages.length > 1) {
    const sample = userMessages.slice(0, 5).map((m, i) => `  ${i+1}. "${m.slice(0, 150)}"`).join('\n');
    parts.push(`\nUser messages (first 5):\n${sample}`);
  }

  try {
    const response = await client.chat(
      [
        { role: 'system', content: system },
        { role: 'user', content: parts.join('\n') },
      ],
      { temperature: 0.6, max_tokens: 30 },
    );

    let title = response.content.trim();
    // Clean up common LLM artifacts
    title = title.replace(/^["']|["']$/g, '').trim();
    title = title.replace(/^Title:\s*/i, '').trim();
    title = title.replace(/\.$/, '').trim();
    // Strip think blocks
    title = title.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim();
    title = title.replace(/<think>[\s\S]*/g, '').trim();
    // Enforce 3-7 word limit - truncate to first 7 words if needed
    const words = title.split(/\s+/);
    if (words.length > 8) {
      title = words.slice(0, 7).join(' ');
    }

    if (title.length < 3 || title.length > 100) return null;
    return title;
  } catch (err) {
    console.error(`  Title generation failed: ${err.message}`);
    return null;
  }
}

// ============================================================================
// RAG Index Generation
// ============================================================================

async function generateIndex(client, session, turns) {
  const builder = new SessionIndexBuilder(session.id, client);

  // Check if we already have an index
  // Feed all turns through the builder
  let processed = 0;
  const total = turns.length;
  const batchErrors = [];

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const turnIndex = i + 1;
    const batchReady = builder.addTurn(turn, turnIndex);

    if (batchReady) {
      try {
        await builder.processBatch();
        processed = turnIndex;
      } catch (err) {
        batchErrors.push(`Turn ${turnIndex}: ${err.message}`);
        // Continue processing other batches
      }
    }
  }

  // Process any remaining buffered turns
  if (builder.hasPendingTurns()) {
    try {
      await builder.processBatch();
      processed = turns.length;
    } catch (err) {
      batchErrors.push(`Final batch: ${err.message}`);
    }
  }

  if (batchErrors.length > 0) {
    console.error(`  Index errors (${batchErrors.length}): ${batchErrors[0]}`);
  }

  const index = builder.getIndex();
  return { index, processed };
}

// ============================================================================
// Report Generation (from existing index or turns)
// ============================================================================

async function generateReport(client, session, turns, index) {
  const { firstUserMessage, userMessages, topCommands, topFiles } = getSessionSummaryData(turns);

  // Build context
  let summaries = [];
  let currentPlan = null;

  if (index?.root?.length > 0) {
    summaries = index.root.map(p => `${p.title}: ${p.summary}`);
    currentPlan = index.currentPlan;
  }

  // Get plan from DB (db is passed as first arg to processReports, available in closure)
  const planRow = null; // Plans queried separately if needed
  const planText = planRow?.plan_text || currentPlan || firstUserMessage?.slice(0, 300) || 'Not specified';

  // Build file descriptions (short names)
  const filesStr = topFiles.slice(0, 8).map(([f, n]) => `  ${f} (${n}x)`).join('\n') || '  (none)';
  const cmdsStr = topCommands.slice(0, 6).map(([c, n]) => `  ${c} (${n}x)`).join('\n') || '  (none)';

  // Include user messages for WHY context
  const msgContext = userMessages.slice(0, 3).map((m, i) => `  ${i+1}. "${m.slice(0, 150)}"`).join('\n');

  try {
    const response = await client.chatJSON(
      [
        {
          role: 'system',
          content: `/no_think
Write a session report as a developer would want to read it.
Return JSON: {"report": "markdown text", "handoff": "next steps"}

The report MUST answer:
1. WHAT was the goal? (from the plan/first message)
2. WHAT was accomplished? (from files changed and commands — describe the CHANGES, not just list files)
3. WHAT went wrong? (errors, repeated commands, direction changes)
4. WHAT's left to do? (in the handoff)

Rules:
- Describe file changes by PURPOSE: "Added provider pattern to monitor.ts" not "Modified monitor.ts"
- Reference specific technologies, patterns, APIs by name
- The handoff should be actionable: specific files and tasks for next session
- 3-5 short paragraphs. Use ## headers.
- NEVER say "The session" — write like a dev log entry`,
        },
        {
          role: 'user',
          content: `"${session.title}" — ${session.turn_count} turns

Goal: ${planText.slice(0, 300)}

User messages:
${msgContext}

${summaries.length > 0 ? `Session phases:\n${summaries.slice(0, 5).join('\n')}` : ''}

Files changed:\n${filesStr}
Commands:\n${cmdsStr}`,
        },
      ],
      { temperature: 0.6, max_tokens: 1500 },
    );

    return {
      report: typeof response.report === 'string' ? response.report : JSON.stringify(response),
      handoff: typeof response.handoff === 'string' ? response.handoff : 'Continue from the previous session.',
    };
  } catch {
    return null;
  }
}

// ============================================================================
// Main Processing Loop
// ============================================================================

async function processCommand(command, args) {
  const limit = parseInt(args.find(a => a.startsWith('--limit='))?.split('=')[1] || `${DEFAULT_LIMIT}`);
  const minTurns = parseInt(args.find(a => a.startsWith('--min-turns='))?.split('=')[1] || `${DEFAULT_MIN_TURNS}`);
  const skipExisting = !args.includes('--force');

  console.log(`\n📦 Singularity Batch Processor`);
  console.log(`   Command: ${command}`);
  console.log(`   DB: ${DB_PATH}`);
  console.log(`   LLM: localhost:${LLM_PORT}`);
  console.log(`   Limit: ${limit}, Min turns: ${minTurns}`);
  console.log(`   Skip existing: ${skipExisting}\n`);

  const db = new SingularityDB(DB_PATH);
  const client = new LLMClient(LLM_PORT);

  // Check LLM health
  const healthy = await client.isHealthy();
  if (!healthy) {
    console.error('❌ LLM server not reachable. Start Ollama or MLX server first.');
    db.close();
    process.exit(1);
  }
  console.log('✅ LLM server healthy\n');

  try {
    if (command === 'titles' || command === 'all') {
      await processTitles(db, client, limit, minTurns, skipExisting);
    }

    if (command === 'indices' || command === 'all') {
      await processIndices(db, client, limit, minTurns, skipExisting);
    }

    if (command === 'plans' || command === 'all') {
      await processPlans(db, client, limit, minTurns, skipExisting);
    }

    if (command === 'reports' || command === 'all') {
      await processReports(db, client, limit, minTurns, skipExisting);
    }

    if (command === 'explainers' || command === 'all') {
      await processExplainers(db, client, limit, minTurns, skipExisting);
    }

    if (command === 'codex' || command === 'all') {
      await processCodex(db, client, limit, minTurns, skipExisting);
    }

    if (command === 'audit') {
      await auditQuality(db);
    }
  } finally {
    db.close();
  }
}

// ============================================================================
// Feature Processors
// ============================================================================

async function processTitles(db, client, limit, minTurns, skipExisting) {
  console.log('━━━ TITLE GENERATION ━━━');

  // Get sessions needing titles
  const allSessions = db.getAllSessions(2000, 0);
  let sessions = allSessions.filter(s =>
    s.turn_count >= minTurns &&
    (skipExisting ? (!s.title || s.title === '') : true)
  );

  // Sort by turn count desc (process most important sessions first)
  sessions.sort((a, b) => b.turn_count - a.turn_count);
  sessions = sessions.slice(0, limit);

  console.log(`Found ${sessions.length} sessions needing titles\n`);

  let generated = 0;
  let failed = 0;

  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    const progress = `[${i + 1}/${sessions.length}]`;

    process.stdout.write(`${progress} ${session.id.slice(0, 8)}... (${session.turn_count} turns) `);

    const turns = getTurnsForSession(db, session.id);
    const title = await generateTitle(client, session, turns);

    if (title) {
      db.updateSession(session.id, { title });
      console.log(`→ "${title}"`);
      generated++;
    } else {
      console.log('→ SKIP (insufficient data)');
      failed++;
    }
  }

  console.log(`\n✅ Titles: ${generated} generated, ${failed} skipped\n`);
}

async function processIndices(db, client, limit, minTurns, skipExisting) {
  console.log('━━━ RAG INDEX GENERATION ━━━');

  const allSessions = db.getAllSessions(2000, 0);
  let sessions = allSessions.filter(s => {
    if (s.turn_count < minTurns) return false;
    if (skipExisting) {
      const existing = db.getSessionIndex(s.id);
      if (existing) return false;
    }
    return true;
  });

  // Sort by turn count ASC — process small sessions first for faster throughput
  sessions.sort((a, b) => a.turn_count - b.turn_count);
  // Cap at 300 turns to avoid very long index builds
  sessions = sessions.filter(s => s.turn_count <= 300);
  sessions = sessions.slice(0, limit);

  console.log(`Found ${sessions.length} sessions needing RAG indices\n`);

  let generated = 0;
  let failed = 0;

  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    const progress = `[${i + 1}/${sessions.length}]`;
    const startTime = Date.now();

    process.stdout.write(`${progress} ${session.id.slice(0, 8)}... (${session.turn_count} turns) `);

    try {
      const turns = getTurnsForSession(db, session.id);
      const { index, processed } = await generateIndex(client, session, turns);

      if (index.root.length > 0) {
        db.saveSessionIndex(session.id, JSON.stringify(index), index.lastProcessedTurn);

        // Also save the plan if extracted
        if (index.currentPlan) {
          const existingPlan = db.getActiveSessionPlan(session.id);
          if (!existingPlan) {
            db.saveSessionPlan({
              session_id: session.id,
              plan_text: index.currentPlan,
              plan_version: 1,
              extracted_at_turn: 1,
              trigger: 'batch-process',
              is_active: 1,
            });
          }
        }

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        console.log(`→ ${index.root.length} phases, ${processed} turns indexed (${elapsed}s)`);
        generated++;
      } else {
        console.log('→ SKIP (empty index)');
        failed++;
      }
    } catch (err) {
      console.log(`→ FAIL: ${err.message?.slice(0, 80)}`);
      failed++;
    }
  }

  console.log(`\n✅ Indices: ${generated} generated, ${failed} failed\n`);
}

async function processPlans(db, client, limit, minTurns, skipExisting) {
  console.log('━━━ PLAN EXTRACTION ━━━');

  const allSessions = db.getAllSessions(2000, 0);
  let sessions = allSessions.filter(s => {
    if (s.turn_count < minTurns) return false;
    if (skipExisting) {
      const existing = db.getActiveSessionPlan(s.id);
      if (existing) return false;
    }
    return true;
  });

  sessions.sort((a, b) => b.turn_count - a.turn_count);
  sessions = sessions.slice(0, limit);

  console.log(`Found ${sessions.length} sessions needing plans\n`);

  let generated = 0;

  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    const progress = `[${i + 1}/${sessions.length}]`;

    process.stdout.write(`${progress} ${session.id.slice(0, 8)}... `);

    const turns = getTurnsForSession(db, session.id);
    const { firstUserMessage, topCommands, topFiles } = getSessionSummaryData(turns);

    if (!firstUserMessage && topCommands.length === 0) {
      console.log('→ SKIP (no data)');
      continue;
    }

    const { bestPlanMessage } = getSessionSummaryData(turns);
    const planSource = bestPlanMessage || firstUserMessage || '';
    const hasStructuredPlan = planSource && (
      /^#+\s/m.test(planSource) ||
      /^\d+\.\s/m.test(planSource) ||
      /^[-*]\s/m.test(planSource)
    );

    // If user pasted a real plan, extract the goal from it directly
    const planContext = hasStructuredPlan
      ? `The user provided a STRUCTURED PLAN. Extract the top-level goal:\n"${planSource.slice(0, 800)}"`
      : `First message: "${planSource.slice(0, 400)}"`;

    try {
      const response = await client.chatJSON(
        [
          {
            role: 'system',
            content: `/no_think
Extract the session goal. Return JSON: {"plan": "10-40 word description", "confidence": 0.8}
Rules:
- If user provided a structured plan with headers/bullets, extract the MAIN GOAL from it verbatim
- Write in IMPERATIVE voice: "Implement X", "Fix Y", "Refactor Z"
- NEVER start with: "The session", "The user", "The agent", "Continue"
- Include specific tech names, file names, feature names
- For sessions with clear plans, the plan should reference the actual task structure
JSON only.`,
          },
          {
            role: 'user',
            content: `${planContext}
Top commands: ${topCommands.slice(0, 5).map(([c]) => c).join(', ') || '(none)'}
Top files: ${topFiles.slice(0, 5).map(([f]) => f).join(', ') || '(none)'}
Total turns: ${session.turn_count}`,
          },
        ],
        { temperature: 0.6, max_tokens: 150 },
      );

      if (response.plan && response.plan.length > 5) {
        db.saveSessionPlan({
          session_id: session.id,
          plan_text: response.plan,
          plan_version: 1,
          extracted_at_turn: 1,
          trigger: 'batch-process',
          is_active: 1,
        });
        console.log(`→ "${response.plan.slice(0, 80)}"`);
        generated++;
      } else {
        console.log('→ SKIP');
      }
    } catch {
      console.log('→ FAIL');
    }
  }

  console.log(`\n✅ Plans: ${generated} generated\n`);
}

async function processReports(db, client, limit, minTurns, skipExisting) {
  console.log('━━━ REPORT GENERATION ━━━');

  const allSessions = db.getAllSessions(2000, 0);
  let sessions = allSessions.filter(s => {
    if (s.turn_count < minTurns) return false;
    if (skipExisting) {
      const existing = db.getReport(s.id);
      if (existing) return false;
    }
    return true;
  });

  sessions.sort((a, b) => b.turn_count - a.turn_count);
  sessions = sessions.slice(0, limit);

  console.log(`Found ${sessions.length} sessions needing reports\n`);

  let generated = 0;

  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    const progress = `[${i + 1}/${sessions.length}]`;

    process.stdout.write(`${progress} ${session.id.slice(0, 8)}... `);

    const turns = getTurnsForSession(db, session.id);
    const indexRow = db.getSessionIndex(session.id);
    const index = indexRow ? safeParseJSON(indexRow.index_json, null) : null;

    const report = await generateReport(client, session, turns, index);

    if (report) {
      db.saveReport(session.id, JSON.stringify({
        completedWork: [],
        ...report,
      }), report.handoff);
      console.log(`→ Report generated (${report.report.length} chars)`);
      generated++;
    } else {
      console.log('→ FAIL');
    }
  }

  console.log(`\n✅ Reports: ${generated} generated\n`);
}

// ============================================================================
// Explainer Generation
// ============================================================================

async function processExplainers(db, client, limit, minTurns, skipExisting) {
  console.log('━━━ EXPLAINER GENERATION ━━━');

  const allSessions = db.getAllSessions(2000, 0);
  let sessions = allSessions.filter(s => {
    if ((s.turn_count || 0) < minTurns) return false;
    if (skipExisting) {
      const existing = db.getExplainers(s.id);
      if (existing && existing.length > 0) return false;
    }
    return true;
  });

  sessions.sort((a, b) => (b.turn_count || 0) - (a.turn_count || 0));
  sessions = sessions.slice(0, limit);

  console.log(`Found ${sessions.length} sessions needing explainers\n`);

  let totalGenerated = 0;

  // Import the explainer engine
  const { ExplainerEngine } = require('../packages/supervisor/dist/explainer.js');

  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    const progress = `[${i + 1}/${sessions.length}]`;

    process.stdout.write(`${progress} ${session.id.slice(0, 8)}... (${session.turn_count} turns) `);

    const turns = getTurnsForSession(db, session.id);
    const engine = new ExplainerEngine(client, 'mid', 20);

    // Extract triggers from all turns
    for (let t = 0; t < turns.length; t++) {
      const turn = turns[t];
      if (turn.role !== 'assistant') continue;
      const triggers = engine.extractTriggers(turn, t + 1);
      if (triggers.length > 0) {
        engine.addTriggers(triggers);
      }
    }

    const pending = engine.getPendingCount();
    if (pending === 0) {
      console.log('→ 0 triggers');
      continue;
    }

    // Process triggers to generate explanations
    try {
      const entries = await engine.processPending(session.id);

      for (const entry of entries) {
        db.insertExplainer({
          session_id: session.id,
          turn_index: entry.turnIndex,
          category: entry.category,
          title: entry.title,
          content: entry.content,
          depth: entry.depth,
          timestamp: entry.timestamp,
        });
      }

      console.log(`→ ${entries.length} explainers (from ${pending} triggers)`);
      totalGenerated += entries.length;
    } catch (err) {
      console.log(`→ FAIL: ${err.message?.slice(0, 60)}`);
    }
  }

  console.log(`\n✅ Explainers: ${totalGenerated} generated\n`);
}

// ============================================================================
// Codex Compilation
// ============================================================================

async function processCodex(db, client, limit, minTurns, skipExisting) {
  console.log('━━━ CODEX COMPILATION ━━━');

  const path = require('path');
  const os = require('os');
  const { CodexEngine, CodexCompiler } = require('../packages/codex/dist/index.js');

  const codexDir = path.join(os.homedir(), '.singularity', 'codex', 'all-sessions');

  // Init engine
  const engine = new CodexEngine({ codexDir, watch: false });
  await engine.init();
  const compiler = new CodexCompiler(engine, client);

  const allSessions = db.getAllSessions(2000, 0);
  let sessions = allSessions.filter(s => {
    if ((s.turn_count || 0) < minTurns) return false;
    if (skipExisting && s.codex_processed) return false;
    return true;
  });

  // Process small sessions first — large sessions can crash the LLM with huge prompts
  sessions.sort((a, b) => (a.turn_count || 0) - (b.turn_count || 0));
  sessions = sessions.slice(0, limit);

  console.log(`Found ${sessions.length} sessions needing codex compilation\n`);

  let compiled = 0;

  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    const progress = `[${i + 1}/${sessions.length}]`;

    process.stdout.write(`${progress} ${(session.title || session.id).slice(0, 40)}... `);

    try {
      const compileData = buildCompileDataFromDB(db, session);
      const result = await compiler.compileSession(compileData);

      db.markSessionCodexProcessed(session.id);
      compiled++;

      const pages = result.pagesCreated.length + result.pagesUpdated.length;
      console.log(`→ ${pages} pages (${result.pagesCreated.length} new, ${result.pagesUpdated.length} updated)`);
    } catch (err) {
      // Mark as processed to avoid retrying broken sessions
      db.markSessionCodexProcessed(session.id);
      console.log(`→ FAIL: ${err.message?.slice(0, 60)}`);
    }
  }

  await engine.close();
  console.log(`\n✅ Codex: ${compiled} sessions compiled\n`);
}

/**
 * Build SessionCompileData from DB — mirrors buildCompileData in codex-processor.ts
 */
function buildCompileDataFromDB(db, session) {
  const sessionId = session.id;

  // Duration
  const startedAt = new Date(session.started_at);
  const endedAt = session.ended_at ? new Date(session.ended_at) : session.last_activity_at ? new Date(session.last_activity_at) : startedAt;
  const durationMs = endedAt.getTime() - startedAt.getTime();
  const durationMin = Math.round(durationMs / 60_000);
  const duration = durationMin >= 60 ? `${Math.floor(durationMin / 60)}h ${durationMin % 60}m` : `${durationMin}m`;

  // Turns data — cap at 500 turns to avoid OOM on huge sessions
  const allTurns = db.getTurns(sessionId);
  const turns = allTurns.length > 500 ? allTurns.slice(0, 250).concat(allTurns.slice(-250)) : allTurns;
  const fileCountMap = new Map();
  const commandCountMap = new Map();
  let firstUserMessage = '';

  for (const turn of turns) {
    if (turn.role === 'user' && turn.content_text?.trim() && !firstUserMessage) {
      firstUserMessage = turn.content_text;
    }
    if (turn.files_changed) {
      try {
        const files = JSON.parse(turn.files_changed);
        for (const f of files) {
          const fp = typeof f === 'string' ? f : f?.file_path;
          if (fp && typeof fp === 'string') fileCountMap.set(fp, (fileCountMap.get(fp) || 0) + 1);
        }
      } catch {}
    }
    if (turn.commands_run) {
      try {
        const cmds = JSON.parse(turn.commands_run);
        for (const c of cmds) {
          if (c.command) commandCountMap.set(c.command.slice(0, 80), (commandCountMap.get(c.command.slice(0, 80)) || 0) + 1);
        }
      } catch {}
    }
  }

  const topFiles = [...fileCountMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const topCommands = [...commandCountMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);

  // Plans
  const plans = db.getSessionPlans(sessionId);
  const planHistory = plans.map(p => ({
    turn: p.extracted_at_turn || 0,
    plan: p.plan_text,
    changeType: p.trigger || (p.plan_version === 1 ? 'initial' : 'update'),
  }));

  // Alerts
  const alertRows = db.getAlerts(sessionId);
  const alerts = alertRows.map(a => ({
    classification: a.classification,
    turn: a.turn_number,
    reason: a.reason,
  }));

  // RAG index summary
  const indexRow = db.getSessionIndex(sessionId);
  let indexSummary = '(no index)';
  if (indexRow?.index_json) {
    try {
      const idx = JSON.parse(indexRow.index_json);
      indexSummary = (idx.root || []).slice(0, 10).map(p => `${p.title}: ${(p.summary || '').slice(0, 100)}`).join('\n');
    } catch {}
  }

  // Explainer titles
  const explainerRows = db.getExplainers(sessionId);
  const explainerTitles = explainerRows.map(e => e.title);

  return {
    sessionId,
    title: session.title || `Session ${sessionId.slice(0, 8)}`,
    projectPath: session.project_path || '',
    turnCount: session.turn_count || turns.length,
    duration,
    indexSummary,
    planHistory,
    planCompletionPct: session.plan_completion_pct || 0,
    completedSteps: [],
    remainingSteps: [],
    topFiles,
    topCommands,
    alerts,
    explainerTitles,
    firstUserMessage: firstUserMessage?.slice(0, 500),
  };
}

// ============================================================================
// Quality Audit
// ============================================================================

async function auditQuality(db) {
  console.log('━━━ QUALITY AUDIT ━━━\n');

  const allSessions = db.getAllSessions(2000, 0);
  const total = allSessions.length;
  const withTitle = allSessions.filter(s => s.title && s.title !== '').length;

  // Check for generic titles
  const genericPatterns = [
    /^tool (use |time|session)/i,
    /^debugging and/i,
    /^local command/i,
    /^code work/i,
    /^development session/i,
    /^working on/i,
  ];
  const genericTitles = allSessions.filter(s =>
    s.title && genericPatterns.some(p => p.test(s.title))
  );

  // Duplicate titles
  const titleCounts = {};
  for (const s of allSessions) {
    if (s.title) {
      titleCounts[s.title] = (titleCounts[s.title] || 0) + 1;
    }
  }
  const dupes = Object.entries(titleCounts).filter(([, n]) => n > 1);

  console.log('TITLES:');
  console.log(`  Total sessions: ${total}`);
  console.log(`  With title: ${withTitle} (${(withTitle/total*100).toFixed(1)}%)`);
  console.log(`  Without title: ${total - withTitle}`);
  console.log(`  Generic titles: ${genericTitles.length}`);
  if (genericTitles.length > 0) {
    genericTitles.slice(0, 5).forEach(s => console.log(`    - "${s.title}"`));
  }
  console.log(`  Duplicate titles: ${dupes.length}`);
  if (dupes.length > 0) {
    dupes.slice(0, 5).forEach(([t, n]) => console.log(`    - "${t}" x${n}`));
  }

  // RAG indices
  const indexCount = db.getAllSessions(2000, 0).filter(s => {
    const idx = db.getSessionIndex(s.id);
    return !!idx;
  }).length;

  console.log('\nRAG INDICES:');
  console.log(`  Sessions with index: ${indexCount} (${(indexCount/total*100).toFixed(1)}%)`);

  // Plans
  const planSessions = new Set();
  for (const s of allSessions) {
    const plan = db.getActiveSessionPlan(s.id);
    if (plan) planSessions.add(s.id);
  }
  console.log('\nPLANS:');
  console.log(`  Sessions with plan: ${planSessions.size} (${(planSessions.size/total*100).toFixed(1)}%)`);

  // Reports
  const reportCount = allSessions.filter(s => db.getReport(s.id)).length;
  console.log('\nREPORTS:');
  console.log(`  Sessions with report: ${reportCount} (${(reportCount/total*100).toFixed(1)}%)`);

  console.log('\n━━━ END AUDIT ━━━\n');
}

// ============================================================================
// CLI Entry Point
// ============================================================================

const [,, command, ...args] = process.argv;

if (!command || ['help', '--help', '-h'].includes(command)) {
  console.log(`
Usage: node scripts/batch-process.js <command> [options]

Commands:
  titles      Generate titles for untitled sessions
  indices     Build RAG indices for sessions
  plans       Extract plans from session content
  reports     Generate session reports
  explainers  Generate educational explanations for interesting actions
  codex       Compile sessions into the codex knowledge base
  all         Run all processors
  audit       Run quality audit (no LLM needed)

Options:
  --limit=N       Max sessions to process (default: ${DEFAULT_LIMIT})
  --min-turns=N   Minimum turns for processing (default: ${DEFAULT_MIN_TURNS})
  --force         Process even if feature already exists
`);
  process.exit(0);
}

processCommand(command, args).catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
