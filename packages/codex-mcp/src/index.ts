#!/usr/bin/env node
/**
 * Singularity Codex MCP Server
 *
 * Exposes the codex knowledge base to any MCP-compatible AI coding tool
 * (Claude Code, Cursor, VS Code Copilot, Codex, etc.) via stdio transport.
 *
 * Usage:
 *   npx @singularity/codex-mcp
 *   CODEX_PATH=~/.singularity/codex/abc123 npx @singularity/codex-mcp
 *
 * Tools:
 *   codex_search — full-text search across all codex pages
 *   codex_read_page — read a specific page by path
 *   codex_list_pages — enumerate all pages with metadata
 *   codex_get_context — given a task, return the most relevant pages
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { CodexEngine } from '@singularity/codex';
import { SingularityDB } from '@singularity/db';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

// Determine codex path from env or default
const codexPath = process.env.CODEX_PATH
  ?? findDefaultCodexPath()
  ?? path.join(os.homedir(), '.singularity', 'codex', 'default');

function findDefaultCodexPath(): string | null {
  const codexRoot = path.join(os.homedir(), '.singularity', 'codex');
  if (!fs.existsSync(codexRoot)) return null;
  const dirs = fs.readdirSync(codexRoot).filter((d) =>
    fs.statSync(path.join(codexRoot, d)).isDirectory(),
  );
  // Use the most recently modified codex
  if (dirs.length === 0) return null;
  dirs.sort((a, b) => {
    const aStat = fs.statSync(path.join(codexRoot, a));
    const bStat = fs.statSync(path.join(codexRoot, b));
    return bStat.mtimeMs - aStat.mtimeMs;
  });
  return path.join(codexRoot, dirs[0]);
}

// Initialize codex engine
const engine = new CodexEngine({ codexDir: codexPath, watch: false });

// Initialize DB for session data access
const dbPath = process.env.SINGULARITY_DB
  ?? path.join(os.homedir(), '.singularity', 'singularity.db');
let db: SingularityDB | null = null;
try {
  if (fs.existsSync(dbPath)) {
    db = new SingularityDB(dbPath);
  }
} catch {
  // DB access is optional — codex tools still work without it
}

// Create MCP server
const server = new Server(
  { name: 'singularity-codex', version: '0.1.0' },
  { capabilities: { tools: {}, resources: {} } },
);

// ============================================================================
// Tools
// ============================================================================

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'codex_search',
      description: 'Search the Singularity codex wiki by keyword or topic. Returns matching pages ranked by relevance.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          query: { type: 'string', description: 'Search query — keywords or natural language' },
          limit: { type: 'number', description: 'Max results (default 10)' },
        },
        required: ['query'],
      },
    },
    {
      name: 'codex_read_page',
      description: 'Read a specific page from the codex by its path.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          path: { type: 'string', description: 'Page path, e.g. "entities/auth-middleware.md"' },
        },
        required: ['path'],
      },
    },
    {
      name: 'codex_list_pages',
      description: 'List all pages in the codex, optionally filtered by type (entity, pattern, decision, session, synthesis).',
      inputSchema: {
        type: 'object' as const,
        properties: {
          type: { type: 'string', description: 'Filter by page type' },
        },
      },
    },
    {
      name: 'codex_get_context',
      description: 'Given a task description, return the most relevant codex pages to read. Use this before starting work on a task.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          task: { type: 'string', description: 'What you are trying to do' },
        },
        required: ['task'],
      },
    },
    // Session data tools
    {
      name: 'session_list',
      description: 'List recent coding sessions with their titles, turn counts, and status. Useful for understanding what work has been done.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          limit: { type: 'number', description: 'Max sessions (default 20)' },
          project: { type: 'string', description: 'Filter by project path substring' },
        },
      },
    },
    {
      name: 'session_detail',
      description: 'Get detailed info about a specific session: plan, report, alerts, and RAG index summary.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          session_id: { type: 'string', description: 'Session ID (full or prefix)' },
        },
        required: ['session_id'],
      },
    },
    {
      name: 'session_search',
      description: 'Search across all session titles, plans, and reports for a keyword or topic.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          query: { type: 'string', description: 'Search keyword or topic' },
          limit: { type: 'number', description: 'Max results (default 10)' },
        },
        required: ['query'],
      },
    },
    {
      name: 'session_stats',
      description: 'Get aggregate statistics about all sessions: total sessions, turns, avg duration, most active projects.',
      inputSchema: {
        type: 'object' as const,
        properties: {},
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  switch (name) {
    case 'codex_search': {
      const query = (args as { query: string; limit?: number }).query;
      const limit = (args as { limit?: number }).limit ?? 10;
      const results = engine.query(query, limit);
      return {
        content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
      };
    }

    case 'codex_read_page': {
      const pagePath = (args as { path: string }).path;
      const raw = engine.readPageRaw(pagePath);
      if (!raw) {
        const available = engine.listPages().map((p) => p.id).slice(0, 20);
        return {
          content: [{
            type: 'text',
            text: `Page "${pagePath}" not found. Available pages:\n${available.join('\n')}`,
          }],
          isError: true,
        };
      }
      return { content: [{ type: 'text', text: raw }] };
    }

    case 'codex_list_pages': {
      const typeFilter = (args as { type?: string }).type;
      const pages = engine.listPages(typeFilter);
      const summary = pages.map((p) => ({
        id: p.id,
        title: p.title,
        type: p.type,
        updated: p.updated,
        tags: p.tags,
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
      };
    }

    case 'codex_get_context': {
      const task = (args as { task: string }).task;
      // Search for relevant pages, then return their full content
      const results = engine.query(task, 5);
      if (results.length === 0) {
        return {
          content: [{
            type: 'text',
            text: 'No relevant codex pages found for this task. The codex may be empty — it builds up automatically as you complete coding sessions.',
          }],
        };
      }

      const contextParts: string[] = [];
      for (const result of results) {
        const raw = engine.readPageRaw(result.id);
        if (raw) {
          contextParts.push(`--- ${result.id} (${result.title}) ---\n${raw}`);
        }
      }

      return {
        content: [{ type: 'text', text: contextParts.join('\n\n') }],
      };
    }

    // Session data tools
    case 'session_list': {
      if (!db) return { content: [{ type: 'text', text: 'Database not available' }], isError: true };
      const limit = (args as { limit?: number }).limit ?? 20;
      const projectFilter = (args as { project?: string }).project;
      let sessions = db.getAllSessions(limit * 2, 0);
      if (projectFilter) {
        sessions = sessions.filter((s: { project_path?: string }) =>
          s.project_path?.toLowerCase().includes(projectFilter.toLowerCase()),
        );
      }
      const result = sessions.slice(0, limit).map((s: { id: string; title?: string; turn_count?: number; status?: string; project_path?: string; started_at?: string; plan_completion_pct?: number }) => ({
        id: s.id,
        title: s.title || '(untitled)',
        turns: s.turn_count,
        status: s.status,
        project: s.project_path?.split('/').pop(),
        started: s.started_at,
        planCompletion: s.plan_completion_pct,
      }));
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'session_detail': {
      if (!db) return { content: [{ type: 'text', text: 'Database not available' }], isError: true };
      const sessionId = (args as { session_id: string }).session_id;
      // Support prefix matching
      let sessions = db.getAllSessions(1000, 0);
      const session = sessions.find((s: { id: string }) => s.id.startsWith(sessionId));
      if (!session) return { content: [{ type: 'text', text: `Session not found: ${sessionId}` }], isError: true };

      const sid = session.id;
      const plan = db.getActiveSessionPlan(sid);
      const report = db.getReport(sid);
      const alerts = db.getAlerts(sid);
      const indexRow = db.getSessionIndex(sid);

      const detail: Record<string, unknown> = {
        id: sid,
        title: session.title,
        turns: session.turn_count,
        status: session.status,
        project: session.project_path,
        started: session.started_at,
        ended: session.ended_at,
      };

      if (plan) detail.plan = plan.plan_text;
      if (report) {
        try { detail.report = JSON.parse(report.report_json); } catch { detail.report = report.report_json; }
        detail.handoff = report.handoff_prompt;
      }
      if (alerts.length > 0) {
        detail.alerts = alerts.slice(0, 10).map((a: { classification: string; reason: string; turn_number: number }) => ({
          type: a.classification, reason: a.reason, turn: a.turn_number,
        }));
      }
      if (indexRow?.index_json) {
        try {
          const idx = JSON.parse(indexRow.index_json);
          detail.phases = (idx.root || []).map((p: { title: string; summary: string; turnRange: number[] }) => ({
            title: p.title, summary: p.summary, turns: `${p.turnRange?.[0]}-${p.turnRange?.[1]}`,
          }));
        } catch { /* skip */ }
      }

      return { content: [{ type: 'text', text: JSON.stringify(detail, null, 2) }] };
    }

    case 'session_search': {
      if (!db) return { content: [{ type: 'text', text: 'Database not available' }], isError: true };
      const query = (args as { query: string }).query.toLowerCase();
      const searchLimit = (args as { limit?: number }).limit ?? 10;
      const allSessions = db.getAllSessions(2000, 0);
      const matches = allSessions
        .filter((s: { title?: string; intent?: string }) =>
          (s.title?.toLowerCase().includes(query)) ||
          (s.intent?.toLowerCase().includes(query)),
        )
        .slice(0, searchLimit)
        .map((s: { id: string; title?: string; turn_count?: number; project_path?: string }) => ({
          id: s.id,
          title: s.title,
          turns: s.turn_count,
          project: s.project_path?.split('/').pop(),
        }));
      return { content: [{ type: 'text', text: JSON.stringify(matches, null, 2) }] };
    }

    case 'session_stats': {
      if (!db) return { content: [{ type: 'text', text: 'Database not available' }], isError: true };
      const stats = db.getSessionStats();
      const allSess = db.getAllSessions(2000, 0);
      const projectCounts = new Map<string, number>();
      for (const s of allSess) {
        const proj = (s as { project_path?: string }).project_path?.split('/').pop() || 'unknown';
        projectCounts.set(proj, (projectCounts.get(proj) || 0) + 1);
      }
      const topProjects = [...projectCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ...stats,
            topProjects: topProjects.map(([name, count]) => ({ name, sessions: count })),
            withTitles: allSess.filter((s: { title?: string }) => s.title).length,
            withoutTitles: allSess.filter((s: { title?: string }) => !s.title).length,
          }, null, 2),
        }],
      };
    }

    default:
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
  }
});

// ============================================================================
// Resources
// ============================================================================

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  const pages = engine.listPages();
  const resources = [
    {
      uri: 'codex://index',
      name: 'Codex Index',
      description: `Index of all ${pages.length} codex pages`,
      mimeType: 'text/markdown',
    },
    ...pages.map((p) => ({
      uri: `codex://pages/${p.id}`,
      name: p.title,
      description: `${p.type} page — ${p.tags.join(', ')}`,
      mimeType: 'text/markdown',
    })),
  ];
  return { resources };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params.uri;

  if (uri === 'codex://index') {
    const indexContent = engine.readPageRaw('index.md') ?? '# Empty Codex\nNo pages yet.';
    return {
      contents: [{ uri, text: indexContent, mimeType: 'text/markdown' }],
    };
  }

  const match = uri.match(/^codex:\/\/pages\/(.+)$/);
  if (match) {
    const pageId = match[1];
    const content = engine.readPageRaw(pageId);
    if (content) {
      return {
        contents: [{ uri, text: content, mimeType: 'text/markdown' }],
      };
    }
  }

  return {
    contents: [{ uri, text: 'Not found', mimeType: 'text/plain' }],
  };
});

// ============================================================================
// Start
// ============================================================================

async function main() {
  await engine.init();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Codex MCP server failed to start:', err);
  process.exit(1);
});
