#!/usr/bin/env npx tsx
/**
 * Codex Pipeline — ingest session data and compile knowledge base.
 *
 * Usage:
 *   npx tsx packages/desktop-app/cli/codex-pipeline.ts ingest    # Step 1: discover + index sessions
 *   npx tsx packages/desktop-app/cli/codex-pipeline.ts compile   # Step 2: compile to wiki (needs LLM)
 *   npx tsx packages/desktop-app/cli/codex-pipeline.ts query "question"  # Step 3: search/query
 *   npx tsx packages/desktop-app/cli/codex-pipeline.ts stats     # Show codex stats
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodexEngine } from '@singularity/codex';

const CODEX_DIR = path.join(os.homedir(), '.singularity', 'codex', 'all-sessions');
const CLAUDE_PROJECTS = path.join(os.homedir(), '.claude', 'projects');

// ============================================================================
// Step 1: Ingest — discover sessions and create session summary pages
// ============================================================================

/** How a file was used during a session */
type FileAction = 'read' | 'edited' | 'created' | 'deleted' | 'searched';

interface ErrorInfo {
  command: string;
  turn: number;
}

interface FileUsage {
  path: string;
  count: number;
  actions: Set<FileAction>;
}

/** A file edit diff extracted from an Edit tool_use block */
interface EditDiff {
  filePath: string;
  oldString: string;
  newString: string;
  turn: number;
}

/** A file creation extracted from a Write tool_use block */
interface FileCreation {
  filePath: string;
  contentPreview: string;
  turn: number;
}

/** A bash command and its output */
interface BashExecution {
  command: string;
  output: string;
  turn: number;
}

/** A snippet of assistant reasoning */
interface AssistantReasoning {
  text: string;
  turn: number;
}

interface SessionInfo {
  id: string;
  projectPath: string;
  file: string;
  turns: number;
  firstUserMessage: string;
  /** First 3 user messages summarized for title/description inference */
  userMessageSummaries: string[];
  topFiles: string[];
  topCommands: string[];
  /** Tool usage frequency (Read, Edit, Write, Bash, Grep, Glob, etc.) */
  toolUsage: Map<string, number>;
  /** How files were used — includes action types */
  fileUsage: FileUsage[];
  /** Commands that appeared to fail */
  errorPatterns: ErrorInfo[];
  /** File edit diffs (old_string -> new_string) */
  editDiffs: EditDiff[];
  /** Files created via Write tool */
  fileCreations: FileCreation[];
  /** Bash commands with truncated output */
  bashExecutions: BashExecution[];
  /** Key reasoning from assistant messages */
  assistantReasoning: AssistantReasoning[];
  /** All user messages (full conversation flow) */
  allUserMessages: string[];
  sizeBytes: number;
  startedAt: string;
}

/**
 * Map a tool_use block name to a FileAction.
 */
function toolNameToFileAction(toolName: string): FileAction | null {
  const lower = toolName.toLowerCase();
  if (lower === 'read') return 'read';
  if (lower === 'edit') return 'edited';
  if (lower === 'write') return 'created';
  if (lower === 'grep' || lower === 'glob') return 'searched';
  return null;
}

/**
 * Extract the text content from a user message event.
 */
function extractUserText(event: { message?: { content?: unknown } }): string {
  const msg = event.message;
  if (!msg?.content) return '';
  if (typeof msg.content === 'string') return msg.content.slice(0, 500);
  if (Array.isArray(msg.content)) {
    const textBlock = msg.content.find((b: { type: string }) => b.type === 'text');
    if (textBlock?.text) return (textBlock.text as string).slice(0, 500);
  }
  return '';
}

/**
 * Extract the text content from an assistant message event.
 * Returns all text blocks concatenated.
 */
function extractAssistantText(event: { message?: { content?: unknown } }): string {
  const msg = event.message;
  if (!msg?.content) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((b: { type: string }) => b.type === 'text')
      .map((b: { text?: string }) => b.text ?? '')
      .join('\n');
  }
  return '';
}

/**
 * Extract tool_result content from the event following a tool_use.
 * Claude JSONL stores tool results in the next user event's content array.
 */
function extractToolResultContent(block: { content?: unknown }): string {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) {
    return block.content
      .filter((b: { type: string }) => b.type === 'text')
      .map((b: { text?: string }) => b.text ?? '')
      .join('\n');
  }
  return '';
}

function parseJsonlSession(filePath: string): SessionInfo | null {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n').filter(Boolean);
    if (lines.length < 2) return null;

    let turnCount = 0;
    let firstUserMessage = '';
    const userMessageSummaries: string[] = [];
    const allUserMessages: string[] = [];
    const files = new Map<string, number>();
    const fileActionMap = new Map<string, Set<FileAction>>();
    const commands = new Map<string, number>();
    const toolUsage = new Map<string, number>();
    const errorPatterns: ErrorInfo[] = [];
    const editDiffs: EditDiff[] = [];
    const fileCreations: FileCreation[] = [];
    const bashExecutions: BashExecution[] = [];
    const assistantReasoning: AssistantReasoning[] = [];
    let startedAt = '';

    // Collect pending bash commands keyed by tool_use_id so we can match results
    const pendingBashCommands = new Map<string, { command: string; turn: number }>();

    for (const line of lines) {
      try {
        const event = JSON.parse(line);
        if (event.type === 'user' || event.type === 'assistant') turnCount++;
        if (event.timestamp && !startedAt) startedAt = event.timestamp;

        // Extract ALL user messages for conversation flow
        if (event.type === 'user') {
          const text = extractUserText(event);
          if (text) {
            if (!firstUserMessage) firstUserMessage = text.slice(0, 200);
            if (userMessageSummaries.length < 5) {
              const firstLine = text.split('\n')[0];
              userMessageSummaries.push(
                firstLine.length > 120 ? firstLine.slice(0, 120) + '...' : firstLine
              );
            }
            // Store all user messages (truncated to 300 chars each)
            allUserMessages.push(text.slice(0, 300));
          }

          // Check for tool_result blocks in user messages (Claude stores results here)
          if (event.message?.content && Array.isArray(event.message.content)) {
            for (const block of event.message.content) {
              if (block.type === 'tool_result') {
                const toolUseId = block.tool_use_id as string | undefined;
                const resultContent = extractToolResultContent(block);

                // Match bash command results
                if (toolUseId && pendingBashCommands.has(toolUseId)) {
                  const pending = pendingBashCommands.get(toolUseId)!;
                  if (bashExecutions.length < 20) {
                    bashExecutions.push({
                      command: pending.command,
                      output: resultContent.slice(0, 500),
                      turn: pending.turn,
                    });
                  }
                  pendingBashCommands.delete(toolUseId);
                }

                // Detect error patterns from tool_result blocks with errors
                if (block.is_error) {
                  errorPatterns.push({
                    command: resultContent.slice(0, 200),
                    turn: turnCount,
                  });
                }
              }
            }
          }
        }

        // Extract assistant text, tool_use blocks, and reasoning
        if (event.type === 'assistant' && event.message?.content) {
          const blocks = Array.isArray(event.message.content) ? event.message.content : [];

          // Extract assistant reasoning from text blocks
          const assistantText = extractAssistantText(event);
          if (assistantText && assistantReasoning.length < 30) {
            // Take first 200 chars of each assistant text block as reasoning
            const trimmed = assistantText.trim();
            if (trimmed.length > 10) {
              assistantReasoning.push({
                text: trimmed.slice(0, 200),
                turn: turnCount,
              });
            }
          }

          for (const block of blocks) {
            if (block.type === 'tool_use') {
              const toolName = (block.name as string) ?? '';
              const input = block.input;
              const toolUseId = (block.id as string) ?? '';

              // Track tool usage
              if (toolName) {
                toolUsage.set(toolName, (toolUsage.get(toolName) || 0) + 1);
              }

              // Track file paths and infer actions
              if (input?.file_path) {
                const f = input.file_path as string;
                files.set(f, (files.get(f) || 0) + 1);

                if (!fileActionMap.has(f)) fileActionMap.set(f, new Set());
                const action = toolNameToFileAction(toolName);
                if (action) fileActionMap.get(f)!.add(action);
              }

              // Track path from Grep/Glob
              if (input?.path && (toolName === 'Grep' || toolName === 'Glob')) {
                const p = input.path as string;
                files.set(p, (files.get(p) || 0) + 1);
                if (!fileActionMap.has(p)) fileActionMap.set(p, new Set());
                fileActionMap.get(p)!.add('searched');
              }

              // Extract Edit diffs
              if (toolName === 'Edit' && input?.file_path && input?.old_string && input?.new_string) {
                if (editDiffs.length < 30) {
                  editDiffs.push({
                    filePath: input.file_path as string,
                    oldString: (input.old_string as string).slice(0, 300),
                    newString: (input.new_string as string).slice(0, 300),
                    turn: turnCount,
                  });
                }
              }

              // Extract Write file creations
              if (toolName === 'Write' && input?.file_path && input?.content) {
                if (fileCreations.length < 15) {
                  fileCreations.push({
                    filePath: input.file_path as string,
                    contentPreview: (input.content as string).slice(0, 500),
                    turn: turnCount,
                  });
                }
              }

              // Track bash commands (store for result matching)
              if (toolName === 'Bash' && input?.command) {
                const cmdStr = input.command as string;
                const cmd = cmdStr.split(' ')[0];
                commands.set(cmd, (commands.get(cmd) || 0) + 1);

                // Store pending command for result matching
                if (toolUseId) {
                  pendingBashCommands.set(toolUseId, {
                    command: cmdStr.slice(0, 200),
                    turn: turnCount,
                  });
                }
              }

              // Track non-Bash commands (e.g., from other tool inputs)
              if (toolName !== 'Bash' && input?.command) {
                const cmdStr = input.command as string;
                const cmd = cmdStr.split(' ')[0];
                commands.set(cmd, (commands.get(cmd) || 0) + 1);
              }
            }

            // Also detect error patterns from tool_result in assistant messages
            if (block.type === 'tool_result' && block.is_error) {
              errorPatterns.push({
                command: (typeof block.content === 'string' ? block.content : '').slice(0, 200),
                turn: turnCount,
              });
            }
          }
        }
      } catch {
        // Skip malformed lines
      }
    }

    if (turnCount < 2) return null;

    const topFiles = [...files.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([f]) => f);

    const topCommands = [...commands.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([c]) => c);

    // Build file usage with actions
    const fileUsage: FileUsage[] = [...files.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([p, count]) => ({
        path: p,
        count,
        actions: fileActionMap.get(p) ?? new Set<FileAction>(),
      }));

    return {
      id: path.basename(filePath, '.jsonl'),
      projectPath: filePath,
      file: filePath,
      turns: turnCount,
      firstUserMessage,
      userMessageSummaries,
      allUserMessages,
      topFiles,
      topCommands,
      toolUsage,
      fileUsage,
      errorPatterns: errorPatterns.slice(0, 10),
      editDiffs,
      fileCreations,
      bashExecutions,
      assistantReasoning,
      sizeBytes: content.length,
      startedAt,
    };
  } catch {
    return null;
  }
}

/**
 * Infer a meaningful session title from user messages and session data.
 * Falls back to truncated first message or session ID.
 */
function inferSessionTitle(rawTitle: string, info: SessionInfo): string {
  // If rawTitle is reasonable length and informative, use it
  if (rawTitle && rawTitle.length >= 10 && rawTitle.length <= 80) {
    return rawTitle;
  }

  // Try to derive from multiple user messages
  if (info.userMessageSummaries.length > 0) {
    const firstMsg = info.userMessageSummaries[0];
    // Clean up common prefixes
    const cleaned = firstMsg
      .replace(/^(hey|hi|please|can you|could you|i need|i want|let's|let me)\s+/i, '')
      .trim();
    if (cleaned.length >= 5 && cleaned.length <= 80) {
      return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    }
    if (cleaned.length > 80) {
      return cleaned.slice(0, 77) + '...';
    }
  }

  // Fall back to file-based title if we have file data
  if (info.topFiles.length > 0) {
    const mainFile = path.basename(info.topFiles[0]).replace(/\.[^.]+$/, '');
    return `Work on ${mainFile}`;
  }

  return `Session ${info.id.slice(0, 8)}`;
}

async function ingest() {
  console.log('=== Step 1: Ingest ===\n');

  const engine = new CodexEngine({ codexDir: CODEX_DIR });
  await engine.init();

  // Find all Claude Code JSONL sessions (exclude subagents)
  console.log('Scanning Claude Code sessions...');
  const projectDirs = fs.existsSync(CLAUDE_PROJECTS)
    ? fs.readdirSync(CLAUDE_PROJECTS).filter(d =>
        fs.statSync(path.join(CLAUDE_PROJECTS, d)).isDirectory()
      )
    : [];

  let totalSessions = 0;
  let totalTurns = 0;
  let pagesCreated = 0;
  const allFiles = new Map<string, number>();
  const allFileActions = new Map<string, Set<FileAction>>();
  const allFileSessionIds = new Map<string, string[]>();
  const allCommands = new Map<string, number>();
  const allTools = new Map<string, number>();
  let totalErrors = 0;
  const projectStats: Array<{ project: string; sessions: number; turns: number }> = [];

  for (const projectDir of projectDirs) {
    const projectPath = path.join(CLAUDE_PROJECTS, projectDir);
    const sessionFiles = fs.readdirSync(projectPath)
      .filter(f => f.endsWith('.jsonl') && !f.startsWith('agent-'));

    let projectSessions = 0;
    let projectTurns = 0;

    for (const sessionFile of sessionFiles) {
      const filePath = path.join(projectPath, sessionFile);
      const info = parseJsonlSession(filePath);
      if (!info) continue;

      totalSessions++;
      totalTurns += info.turns;
      projectSessions++;
      projectTurns += info.turns;
      totalErrors += info.errorPatterns.length;

      // Aggregate file and command stats
      for (const f of info.topFiles) {
        allFiles.set(f, (allFiles.get(f) || 0) + 1);
        if (!allFileSessionIds.has(f)) allFileSessionIds.set(f, []);
        allFileSessionIds.get(f)!.push(info.id);
      }
      for (const c of info.topCommands) allCommands.set(c, (allCommands.get(c) || 0) + 1);

      // Aggregate tool usage
      for (const [tool, count] of info.toolUsage) {
        allTools.set(tool, (allTools.get(tool) || 0) + count);
      }

      // Aggregate file actions across sessions
      for (const fu of info.fileUsage) {
        if (!allFileActions.has(fu.path)) allFileActions.set(fu.path, new Set());
        const actions = allFileActions.get(fu.path)!;
        for (const a of fu.actions) actions.add(a);
      }

      // Create a session page (for sessions with >=2 turns)
      if (info.turns >= 2) {
        const dateStr = info.startedAt
          ? new Date(info.startedAt).toISOString().split('T')[0]
          : 'unknown';

        // Better title inference: use first user message, clean it up
        const rawTitle = (info.firstUserMessage.split('\n')[0] || '').slice(0, 80);
        const title = inferSessionTitle(rawTitle, info);

        const slug = title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .slice(0, 40) || info.id.slice(0, 12);
        const pageId = `sessions/${dateStr}-${slug}.md`;

        // Skip if already exists
        if (engine.readPage(pageId)) continue;

        // Build rich session body — a real knowledge article

        // Tool usage summary
        const toolSummary = [...info.toolUsage.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
          .map(([t, c]) => `- \`${t}\`: ${c}x`)
          .join('\n');

        // File usage with actions
        const fileUsageLines = info.fileUsage
          .slice(0, 10)
          .map((fu) => {
            const actions = [...fu.actions].join(', ') || 'referenced';
            return `- \`${fu.path}\` (${fu.count}x, ${actions})`;
          })
          .join('\n');

        // Error patterns
        const errorLines = info.errorPatterns.length > 0
          ? `## Errors Encountered\n${info.errorPatterns.map((e) => `- Turn ${e.turn}: ${e.command.slice(0, 100)}`).join('\n')}`
          : '';

        // Full conversation flow — all user messages
        const conversationSection = info.allUserMessages.length > 0
          ? `## Conversation Flow\n${info.allUserMessages.map((m, i) => `### User message ${i + 1}\n${m}`).join('\n\n')}`
          : '';

        // Edit diffs — actual code changes
        const editSection = info.editDiffs.length > 0
          ? `## Code Edits\n${info.editDiffs.map((d) => {
              const fileName = path.basename(d.filePath);
              return [
                `### ${fileName} (turn ${d.turn})`,
                `File: \`${d.filePath}\``,
                '',
                '**Removed:**',
                '```',
                d.oldString,
                '```',
                '**Added:**',
                '```',
                d.newString,
                '```',
              ].join('\n');
            }).join('\n\n')}`
          : '';

        // File creations — new files with content preview
        const creationSection = info.fileCreations.length > 0
          ? `## Files Created\n${info.fileCreations.map((c) => {
              const fileName = path.basename(c.filePath);
              return [
                `### ${fileName} (turn ${c.turn})`,
                `File: \`${c.filePath}\``,
                '```',
                c.contentPreview,
                '```',
              ].join('\n');
            }).join('\n\n')}`
          : '';

        // Bash command executions with output
        const bashSection = info.bashExecutions.length > 0
          ? `## Command Executions\n${info.bashExecutions.slice(0, 15).map((b) => {
              return [
                `### Turn ${b.turn}`,
                '```bash',
                b.command,
                '```',
                b.output ? `Output:\n\`\`\`\n${b.output.slice(0, 300)}\n\`\`\`` : '(no output)',
              ].join('\n');
            }).join('\n\n')}`
          : '';

        // Assistant reasoning — key decisions and thoughts
        const reasoningSection = info.assistantReasoning.length > 0
          ? `## Key Decisions & Reasoning\n${info.assistantReasoning.slice(0, 15).map((r) => {
              return `- **Turn ${r.turn}:** ${r.text}`;
            }).join('\n')}`
          : '';

        const body = [
          `# ${title}\n`,
          `## Overview`,
          `- **Turns:** ${info.turns}`,
          `- **Project:** ${projectDir.replace(/-/g, '/')}`,
          `- **Started:** ${dateStr}`,
          `- **Edits:** ${info.editDiffs.length} file edits`,
          `- **Files Created:** ${info.fileCreations.length}`,
          `- **Commands Run:** ${info.bashExecutions.length}`,
          '',
          conversationSection,
          '',
          fileUsageLines ? `## Key Files\n${fileUsageLines}` : '',
          '',
          editSection,
          '',
          creationSection,
          '',
          bashSection,
          '',
          reasoningSection,
          '',
          info.topCommands.length > 0 ? `## Commands Used\n${info.topCommands.map(c => `- \`${c}\``).join('\n')}` : '',
          '',
          toolSummary ? `## Tool Usage\n${toolSummary}` : '',
          '',
          errorLines,
        ].filter(Boolean).join('\n');

        // Derive tags from tool usage and commands
        const tags = [
          ...info.topCommands.slice(0, 2),
          ...[...info.toolUsage.entries()].sort((a, b) => b[1] - a[1]).slice(0, 1).map(([t]) => t),
        ];

        engine.writePage(pageId, {
          title,
          type: 'session',
          tags,
          sessions: [info.id],
          related: [],
        }, body);
        pagesCreated++;
      }
    }

    if (projectSessions > 0) {
      projectStats.push({ project: projectDir, sessions: projectSessions, turns: projectTurns });
    }
  }

  // Create entity pages for most-referenced files — now with richer content
  console.log('\nGenerating entity pages for top files...');
  const topFiles = [...allFiles.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30);

  for (const [filePath, sessionCount] of topFiles) {
    if (sessionCount < 3) continue;
    const name = path.basename(filePath).replace(/\.[^.]+$/, '');
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const pageId = `entities/${slug}.md`;

    if (engine.readPage(pageId)) continue;

    // Get how this file was used across all sessions
    const actions = allFileActions.get(filePath);
    const actionStr = actions && actions.size > 0
      ? `Actions observed: ${[...actions].join(', ')}.`
      : '';

    const sessionIds = allFileSessionIds.get(filePath) ?? [];
    const sessionList = sessionIds.length > 0
      ? `## Sessions\nReferenced in ${sessionIds.length} session(s).`
      : '';

    const body = [
      `# ${name}\n`,
      `## Overview`,
      `File: \`${filePath}\``,
      `Referenced in ${sessionCount} sessions.`,
      actionStr,
      '',
      `## Path`,
      `\`${filePath}\``,
      '',
      `## Usage Pattern`,
      `This file has been ${actions && actions.has('edited') ? 'actively edited' : actions && actions.has('read') ? 'read for reference' : 'referenced'} across sessions.`,
      actionStr ? `Typical actions: ${[...actions!].join(', ')}.` : '',
      '',
      sessionList,
    ].filter(Boolean).join('\n');

    engine.writePage(pageId, {
      title: name,
      type: 'entity',
      tags: [path.extname(filePath).slice(1)].filter(Boolean),
      sessions: sessionIds.slice(0, 10),
      related: [],
    }, body);
    pagesCreated++;
  }

  // Update index
  engine.updateIndexPage();
  engine.appendLog(`ingest | ${totalSessions} sessions, ${totalTurns} turns, ${pagesCreated} pages created`);

  // Print report
  console.log('\n=== Ingest Report ===');
  console.log(`Sessions discovered: ${totalSessions}`);
  console.log(`Total turns: ${totalTurns}`);
  console.log(`Total errors detected: ${totalErrors}`);
  console.log(`Pages created: ${pagesCreated}`);
  console.log(`\nBy project:`);
  projectStats.sort((a, b) => b.sessions - a.sessions);
  for (const ps of projectStats.slice(0, 10)) {
    console.log(`  ${ps.project}: ${ps.sessions} sessions, ${ps.turns} turns`);
  }

  console.log(`\nTop 10 files across all sessions:`);
  for (const [f, count] of topFiles.slice(0, 10)) {
    const actions = allFileActions.get(f);
    const actionStr = actions && actions.size > 0 ? ` [${[...actions].join(', ')}]` : '';
    console.log(`  ${f} (${count} sessions)${actionStr}`);
  }

  // Show tool usage summary
  const topTools = [...allTools.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (topTools.length > 0) {
    console.log(`\nTool usage across all sessions:`);
    for (const [tool, count] of topTools) {
      console.log(`  ${tool}: ${count}x`);
    }
  }

  const stats = engine.getStats();
  console.log(`\nCodex: ${stats.totalPages} pages, ${Math.round(stats.totalSizeBytes / 1024)}KB`);
  console.log(`  Entities: ${stats.entityCount}`);
  console.log(`  Sessions: ${stats.sessionCount}`);
  console.log(`  Patterns: ${stats.patternCount}`);
  console.log(`  Decisions: ${stats.decisionCount}`);
  console.log(`  Synthesis: ${stats.synthesisCount}`);

  await engine.close();
}

// ============================================================================
// Step 3: Query
// ============================================================================

async function query(queryStr: string) {
  const engine = new CodexEngine({ codexDir: CODEX_DIR });
  await engine.init();

  console.log(`=== Codex Query: "${queryStr}" ===\n`);

  const results = engine.query(queryStr, 10);

  if (results.length === 0) {
    console.log('No results found.');
    await engine.close();
    return;
  }

  console.log(`${results.length} results:\n`);
  for (const r of results) {
    console.log(`  [${r.score.toFixed(1)}] ${r.title}`);
    console.log(`         ${r.id} (${r.type})`);

    // Show snippet
    const page = engine.readPage(r.id);
    if (page) {
      const snippet = page.body
        .split('\n')
        .filter(l => l.trim() && !l.startsWith('#') && !l.startsWith('---'))
        .slice(0, 2)
        .join(' ')
        .slice(0, 120);
      if (snippet) console.log(`         ${snippet}...`);
    }
    console.log('');
  }

  // Show backlinks for top result
  if (results.length > 0) {
    const backlinks = engine.getBacklinks(results[0].id);
    if (backlinks.length > 0) {
      console.log(`Backlinks to "${results[0].title}":`);
      for (const bl of backlinks) {
        console.log(`  <- ${bl}`);
      }
    }
  }

  await engine.close();
}

// ============================================================================
// Stats
// ============================================================================

async function stats() {
  const engine = new CodexEngine({ codexDir: CODEX_DIR });
  await engine.init();

  const s = engine.getStats();
  console.log('=== Codex Stats ===\n');
  console.log(`Total pages: ${s.totalPages}`);
  console.log(`  Entities: ${s.entityCount}`);
  console.log(`  Sessions: ${s.sessionCount}`);
  console.log(`  Patterns: ${s.patternCount}`);
  console.log(`  Decisions: ${s.decisionCount}`);
  console.log(`  Synthesis: ${s.synthesisCount}`);
  console.log(`Total size: ${Math.round(s.totalSizeBytes / 1024)}KB`);
  console.log(`Last compiled: ${s.lastCompiled ?? 'never'}`);

  // Show pages by type
  for (const type of ['entity', 'pattern', 'session', 'decision', 'synthesis'] as const) {
    const pages = engine.listPages(type);
    if (pages.length > 0) {
      console.log(`\n${type.toUpperCase()} pages (${pages.length}):`);
      for (const p of pages.slice(0, 10)) {
        console.log(`  ${p.id} — ${p.title}`);
      }
      if (pages.length > 10) console.log(`  ... and ${pages.length - 10} more`);
    }
  }

  await engine.close();
}

// ============================================================================
// Main
// ============================================================================

const command = process.argv[2];
const arg = process.argv.slice(3).join(' ');

switch (command) {
  case 'ingest':
    ingest().catch(console.error);
    break;
  case 'query':
    if (!arg) {
      console.error('Usage: codex-pipeline.ts query "your question"');
      process.exit(1);
    }
    query(arg).catch(console.error);
    break;
  case 'stats':
    stats().catch(console.error);
    break;
  default:
    console.log('Usage:');
    console.log('  npx tsx codex-pipeline.ts ingest   — discover and index all sessions');
    console.log('  npx tsx codex-pipeline.ts query "q" — search the codex');
    console.log('  npx tsx codex-pipeline.ts stats     — show codex statistics');
    break;
}
