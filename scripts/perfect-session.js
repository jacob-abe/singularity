#!/usr/bin/env node
/**
 * Perfect-quality processor for individual sessions.
 * Reads ALL turn data, builds rich context, generates every feature output.
 * 1 LLM call at a time, maximum context for each.
 */

const { SingularityDB } = require('../packages/db/dist/index.js');
const { LLMClient } = require('../packages/llm/dist/client.js');
const { SessionIndexBuilder } = require('../packages/rag/dist/builder.js');

const DB_PATH = `${process.env.HOME}/.singularity/singularity.db`;
const db = new SingularityDB(DB_PATH);
const client = new LLMClient(11434);

// ============================================================================
// Helpers
// ============================================================================

function safeJSON(str, fallback) {
  if (!str) return fallback;
  try { return JSON.parse(str); } catch { return fallback; }
}

function parseTurns(sessionId) {
  return db.getTurns(sessionId).map(row => ({
    role: row.role,
    content: row.content_text || '',
    turn_index: row.turn_index,
    tools_used: safeJSON(row.tools_used, []),
    files_changed: safeJSON(row.files_changed, []),
    commands_run: safeJSON(row.commands_run, []),
  }));
}

function getDeepContext(turns) {
  const commandCounts = new Map();
  const fileCounts = new Map();
  const toolCounts = new Map();
  const userMessages = [];
  let bestPlanMsg = '';
  let firstUserMsg = '';
  const failedCommands = [];

  for (const t of turns) {
    if (t.role === 'user' && t.content?.trim()?.length > 10) {
      // Skip noise: shell refs, task notifications, interrupted requests
      const isNoise = /^@(zsh|bash|sh)\s/i.test(t.content.trim()) ||
        t.content.trim().startsWith('<task-notification') ||
        t.content.trim().startsWith('[Request interrupted') ||
        t.content.trim().length < 20;

      if (!isNoise) {
        if (!firstUserMsg) firstUserMsg = t.content;
        userMessages.push({ turn: t.turn_index, text: t.content });
        // Track best plan message: prefer structured, then longest descriptive
        const hasStructure = /^#+\s/m.test(t.content) || /^\d+\.\s/m.test(t.content) || /^[-*]\s/m.test(t.content);
        if (hasStructure && t.content.length > bestPlanMsg.length && t.content.length > 50) {
          bestPlanMsg = t.content;
        } else if (!bestPlanMsg && t.content.length > 40 && t.content.length > (firstUserMsg?.length || 0)) {
          // If no structured plan found, use the longest early message as plan source
          bestPlanMsg = t.content;
        }
      }
    }

    for (const cmd of (t.commands_run || [])) {
      if (cmd.command) {
        const norm = cmd.command.trim().slice(0, 80);
        commandCounts.set(norm, (commandCounts.get(norm) || 0) + 1);
        if (cmd.exit_code && cmd.exit_code !== 0) {
          failedCommands.push({ cmd: norm, exit_code: cmd.exit_code, turn: t.turn_index });
        }
      }
    }

    for (const f of (t.files_changed || [])) {
      const fp = typeof f === 'string' ? f : f?.file_path;
      if (fp && typeof fp === 'string') {
        const short = fp.split('/').slice(-3).join('/');
        fileCounts.set(short, (fileCounts.get(short) || 0) + 1);
      }
    }

    for (const tool of (t.tools_used || [])) {
      const name = tool.tool_name || tool.name;
      if (name) toolCounts.set(name, (toolCounts.get(name) || 0) + 1);
    }
  }

  return {
    firstUserMsg,
    bestPlanMsg: bestPlanMsg || firstUserMsg,
    userMessages,
    topCommands: [...commandCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
    topFiles: [...fileCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12),
    topTools: [...toolCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
    failedCommands: failedCommands.slice(0, 5),
    totalUserMsgs: userMessages.length,
    totalAssistantTurns: turns.filter(t => t.role === 'assistant').length,
  };
}

function cleanLLMOutput(text) {
  return text
    .replace(/<think>[\s\S]*?<\/think>\s*/g, '')
    .replace(/<think>[\s\S]*/g, '')
    .replace(/<\|im_end\|>/g, '')
    .trim();
}

// ============================================================================
// Feature Generators
// ============================================================================

async function generateTitle(session, ctx) {
  const parts = [
    `Project: ${session.project_path?.split('/').pop() || 'unknown'}`,
    `Turns: ${session.turn_count}`,
  ];
  if (ctx.bestPlanMsg) parts.push(`\nUser's intent:\n"${ctx.bestPlanMsg.slice(0, 600)}"`);
  if (ctx.topCommands.length) parts.push(`\nCommands: ${ctx.topCommands.slice(0, 6).map(([c, n]) => `${c} (${n}x)`).join(', ')}`);
  if (ctx.topFiles.length) parts.push(`\nFiles: ${ctx.topFiles.slice(0, 6).map(([f, n]) => `${f} (${n}x)`).join(', ')}`);
  if (ctx.topTools.length) parts.push(`\nTools: ${ctx.topTools.map(([t, n]) => `${t} (${n}x)`).join(', ')}`);
  // Sample later user messages for evolution
  const laterMsgs = ctx.userMessages.slice(1, 4).map(m => `  "${m.text.slice(0, 100)}"`).join('\n');
  if (laterMsgs) parts.push(`\nLater user messages:\n${laterMsgs}`);

  const resp = await client.chat([
    { role: 'system', content: `/no_think
Generate a 3-7 word title for this coding session.
ONLY output the title. No quotes, no markdown.
The title must capture the PRIMARY accomplishment or goal.
Include specific tech/feature/file names. Never generic.` },
    { role: 'user', content: parts.join('\n') },
  ], { temperature: 0.6, max_tokens: 30 });

  let title = cleanLLMOutput(resp.content).split('\n')[0].replace(/^["']|["']$/g, '').replace(/\.$/, '').trim();
  const words = title.split(/\s+/);
  if (words.length > 8) title = words.slice(0, 7).join(' ');
  return title;
}

async function generatePlan(session, ctx) {
  const planSource = ctx.bestPlanMsg || ctx.firstUserMsg || '';
  const hasStructure = /^#+\s/m.test(planSource) || /^\d+\.\s/m.test(planSource);

  const resp = await client.chatJSON([
    { role: 'system', content: `/no_think
Extract the session goal. Return JSON: {"plan": "...", "confidence": 0.8}
Rules:
- If user provided a structured plan with # headers, extract the MAIN GOAL verbatim (up to 50 words)
- Write in IMPERATIVE voice: "Implement X", "Fix Y", "Debug Z"
- NEVER start with "The session/user/agent" or "Continue"
- Include specific tech names, features, file names
JSON only.` },
    { role: 'user', content: `${hasStructure ? 'STRUCTURED PLAN PROVIDED:\n' : 'First message:\n'}"${planSource.slice(0, 800)}"
\nCommands: ${ctx.topCommands.slice(0, 5).map(([c]) => c).join(', ') || '(none)'}
Files: ${ctx.topFiles.slice(0, 5).map(([f]) => f).join(', ') || '(none)'}
Tools: ${ctx.topTools.map(([t, n]) => `${t}(${n})`).join(', ') || '(none)'}
Turns: ${session.turn_count}` },
  ], { temperature: 0.6, max_tokens: 150 });

  return resp.plan || null;
}

async function generateReport(session, ctx, indexPhases) {
  const filesStr = ctx.topFiles.slice(0, 8).map(([f, n]) => `  ${f} (${n}x)`).join('\n') || '  (none)';
  const cmdsStr = ctx.topCommands.slice(0, 6).map(([c, n]) => `  ${c} (${n}x)`).join('\n') || '  (none)';
  const toolsStr = ctx.topTools.map(([t, n]) => `  ${t}: ${n}x`).join('\n') || '  (none)';
  const errorsStr = ctx.failedCommands.map(f => `  turn ${f.turn}: ${f.cmd} (exit ${f.exit_code})`).join('\n') || '  (none)';
  const phasesStr = indexPhases.map(p => `  - ${p.title}: ${p.summary}`).join('\n') || '  (no index)';

  // Get user messages for context
  const msgSample = ctx.userMessages.slice(0, 5).map(m => `  [turn ${m.turn}] "${m.text.slice(0, 150)}"`).join('\n');

  const resp = await client.chatJSON([
    { role: 'system', content: `/no_think
Write a developer-facing session report. Return JSON: {"report": "markdown", "handoff": "next steps"}

The report must answer these questions:
1. WHAT was the goal? (from user messages)
2. WHAT was accomplished? (describe changes by PURPOSE, not just list files)
3. HOW was it done? (tools, patterns, approach used)
4. WHAT went wrong? (errors, failed commands, pivots)
5. WHAT's next? (specific files/tasks for handoff)

Rules:
- Use ## headers to organize
- Reference files by short path (last 2-3 segments)
- Describe WHY each file was changed, not just that it was
- The handoff must be actionable: specific files and next tasks
- Write 4-6 paragraphs. Be specific.
- NEVER say "The session" — write like a dev log` },
    { role: 'user', content: `"${session.title}" — ${session.turn_count} turns

User messages:
${msgSample}

Session phases:
${phasesStr}

Files changed:
${filesStr}

Commands:
${cmdsStr}

Tools used:
${toolsStr}

Errors:
${errorsStr}` },
  ], { temperature: 0.6, max_tokens: 2000 });

  return { report: resp.report || '', handoff: resp.handoff || '' };
}

async function generateIndex(session, turns) {
  const builder = new SessionIndexBuilder(session.id, client);
  // Cap at 500 turns for very large sessions
  const capped = turns.length > 500 ? turns.slice(0, 250).concat(turns.slice(-250)) : turns;

  for (let i = 0; i < capped.length; i++) {
    const batchReady = builder.addTurn(capped[i], i + 1);
    if (batchReady) {
      try { await builder.processBatch(); } catch { /* continue */ }
    }
  }
  if (builder.hasPendingTurns()) {
    try { await builder.processBatch(); } catch {}
  }
  return builder.getIndex();
}

async function generateExplainers(session, turns) {
  const { ExplainerEngine } = require('../packages/supervisor/dist/explainer.js');
  const engine = new ExplainerEngine(client, 'mid', 30);

  for (let i = 0; i < turns.length; i++) {
    if (turns[i].role !== 'assistant') continue;
    const triggers = engine.extractTriggers(turns[i], i + 1);
    if (triggers.length) engine.addTriggers(triggers);
  }

  const pending = engine.getPendingCount();
  if (pending === 0) return [];
  return engine.processPending(session.id);
}

// ============================================================================
// Main
// ============================================================================

async function processSession(sessionId) {
  const session = db.getSession(sessionId);
  if (!session) { console.error(`Session not found: ${sessionId}`); return; }

  const turns = parseTurns(sessionId);
  const ctx = getDeepContext(turns);

  console.log(`\n${'━'.repeat(60)}`);
  console.log(`  Processing: ${session.title || sessionId.slice(0, 12)} (${turns.length} turns)`);
  console.log(`  Project: ${session.project_path?.split('/').pop()}`);
  console.log(`  Tools: ${ctx.topTools.map(([t, n]) => `${t}(${n})`).join(', ')}`);
  console.log(`  Files: ${ctx.topFiles.length} unique | Commands: ${ctx.topCommands.length} unique`);
  console.log(`${'━'.repeat(60)}`);

  // 1. TITLE
  process.stdout.write('\n  [1/6] Title... ');
  let title = session.title;
  if (!title) {
    title = await generateTitle(session, ctx);
    db.updateSession(sessionId, { title });
    console.log(`"${title}"`);
  } else {
    console.log(`"${title}" (cached)`);
  }

  // 2. PLAN
  process.stdout.write('  [2/6] Plan... ');
  const existingPlan = db.getActiveSessionPlan(sessionId);
  let plan = existingPlan?.plan_text;
  if (!plan) {
    plan = await generatePlan(session, ctx);
    if (plan) {
      db.saveSessionPlan({ session_id: sessionId, plan_text: plan, plan_version: 1, extracted_at_turn: 1, trigger: 'perfect', is_active: 1 });
      console.log(`"${plan.slice(0, 80)}..."`);
    } else {
      console.log('(no plan extracted)');
    }
  } else {
    console.log(`"${plan.slice(0, 80)}..." (cached)`);
  }

  // 3. RAG INDEX (skip if already exists)
  process.stdout.write('  [3/6] Index... ');
  const existingIndex = db.getSessionIndex(sessionId);
  const index = existingIndex
    ? safeJSON(existingIndex.index_json, { root: [], lastProcessedTurn: 0 })
    : await generateIndex(session, turns);
  if (index.root.length > 0) {
    if (!existingIndex) db.saveSessionIndex(sessionId, JSON.stringify(index), index.lastProcessedTurn);
    console.log(`${index.root.length} phases${existingIndex ? ' (cached)' : ''}`);
    for (const phase of index.root.slice(0, 5)) {
      console.log(`         "${phase.title}" (turns ${phase.turnRange[0]}-${phase.turnRange[1]})`);
    }
  } else {
    console.log('(empty)');
  }

  // 4. REPORT
  process.stdout.write('  [4/6] Report... ');
  const phases = index.root.map(p => ({ title: p.title, summary: p.summary || '' }));
  const report = await generateReport({ ...session, title }, ctx, phases);
  if (report.report) {
    db.saveReport(sessionId, JSON.stringify({ completedWork: [], ...report }), report.handoff);
    console.log(`${report.report.length} chars`);
  } else {
    console.log('(failed)');
  }

  // 5. EXPLAINERS
  process.stdout.write('  [5/6] Explainers... ');
  const entries = await generateExplainers(session, turns);
  for (const e of entries) {
    db.insertExplainer({
      session_id: sessionId, turn_index: e.turnIndex, category: e.category,
      title: e.title, content: e.content, depth: e.depth, timestamp: e.timestamp,
    });
  }
  console.log(`${entries.length} entries`);

  // 6. SUMMARY
  console.log(`\n  ✅ Complete: "${title}"`);
  console.log(`     Plan: ${plan ? plan.slice(0, 60) + '...' : '(none)'}`);
  console.log(`     Index: ${index.root.length} phases`);
  console.log(`     Report: ${report.report?.length || 0} chars`);
  console.log(`     Explainers: ${entries.length}`);

  // Print the actual report for quality review
  console.log(`\n  ── REPORT PREVIEW ──`);
  const reportText = report.report || '';
  // Parse if JSON-escaped
  try {
    const parsed = JSON.parse(`"${reportText}"`);
    console.log(parsed.slice(0, 600));
  } catch {
    console.log(reportText.slice(0, 600));
  }
  console.log(`  ── HANDOFF: ${report.handoff?.slice(0, 200) || '(none)'}`);
}

// Process all 5 sessions
const sessionIds = process.argv.slice(2);
if (sessionIds.length === 0) {
  console.error('Usage: node scripts/perfect-session.js <session-id> [session-id ...]');
  process.exit(1);
}

(async () => {
  const healthy = await client.isHealthy();
  if (!healthy) { console.error('LLM not reachable'); process.exit(1); }

  for (const sid of sessionIds) {
    await processSession(sid);
  }

  db.close();
  console.log('\n✅ All sessions processed');
})().catch(err => { console.error('Fatal:', err); process.exit(1); });
