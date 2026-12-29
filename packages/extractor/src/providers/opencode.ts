/**
 * Read-only OpenCode 1.17.x session capture.
 *
 * OpenCode stores sessions in ~/.local/share/opencode/opencode.db. Session,
 * message, and part ids are provider-native stable ids; message ordering is the
 * database's indexed (time_created, id) order. Explicit session.parent_id is
 * the only lineage signal admitted here.
 *
 * The capture surface is intentionally narrower than the source database:
 * observable user/assistant text plus bounded tool, command, and file facts.
 * Reasoning parts, tool output, diffs, file contents, and credentials are never
 * returned or persisted by this provider.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { deriveStoredSessionStatus, type Turn } from '@singularity/core';
import type { SingularityDB } from '@singularity/db';
import { BasePoller } from '../monitor';
import type { MonitorNewSessionEvent, MonitorTurnEvent } from '../monitor';

type JsonObject = Record<string, unknown>;

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

interface ReadonlySqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface OpenCodeSessionRow {
  id: string;
  project_id: string;
  workspace_id: string | null;
  parent_id: string | null;
  slug: string;
  directory: string;
  native_path: string | null;
  title: string;
  version: string;
  model: string | null;
  time_created: number;
  time_updated: number;
  time_archived: number | null;
  project_root: string | null;
  project_vcs: string | null;
  workspace_path: string | null;
  workspace_branch: string | null;
  workspace_extra: string | null;
  message_cwd: string | null;
  message_root: string | null;
  message_model: string | null;
}

interface OpenCodeMessageRow {
  id: string;
  session_id: string;
  time_created: number;
  time_updated: number;
  data: string;
}

interface OpenCodePartRow {
  id: string;
  time_created: number;
  data: string;
}

interface GitSignals {
  repoRoot?: string;
  branch?: string;
  head?: string;
  remote?: string;
}

export type OpenCodeWorkspaceSignalSource =
  | 'opencode-session'
  | 'opencode-message'
  | 'opencode-project'
  | 'opencode-workspace'
  | 'git';

export interface OpenCodeWorkspaceSignals {
  cwd: string;
  projectId?: string;
  vcs?: string;
  projectRoot?: string;
  nativeRoot?: string;
  repoRoot?: string;
  workspaceId?: string;
  workspacePath?: string;
  branch?: string;
  head?: string;
  gitBranch?: string;
  gitHead?: string;
  gitRemote?: string;
  provenance: Partial<Record<
    | 'cwd'
    | 'vcs'
    | 'projectRoot'
    | 'nativeRoot'
    | 'repoRoot'
    | 'workspacePath'
    | 'branch'
    | 'head'
    | 'gitBranch'
    | 'gitHead'
    | 'gitRemote',
    OpenCodeWorkspaceSignalSource
  >>;
}

export interface OpenCodeCapturedSession {
  id: string;
  projectId: string;
  parentSessionId?: string;
  sessionType: 'chat' | 'sub_agent';
  storageRef: string;
  title?: string;
  startedAt?: string;
  lastActivityAt?: string;
  archivedAt?: string;
  model?: string;
  version: string;
  nativePath?: string;
  workspace: OpenCodeWorkspaceSignals;
}

export interface OpenCodeCapturedMessage {
  messageId: string;
  sessionId: string;
  projectDir: string;
  turnIndex: number;
  turn: Turn;
  timestamp: string;
}

const MAX_TEXT_LENGTH = 64 * 1024;
const MAX_COMMAND_LENGTH = 8 * 1024;
const MAX_PATH_LENGTH = 4 * 1024;
const GIT_CACHE_MS = 5_000;
const gitCache = new Map<string, { at: number; signals: GitSignals }>();

function asObject(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function parseObject(raw: unknown): JsonObject | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return asObject(JSON.parse(raw));
  } catch {
    return null;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function nestedString(value: unknown, ...keys: string[]): string | undefined {
  let current: unknown = value;
  for (const key of keys) {
    const record = asObject(current);
    if (!record) return undefined;
    current = record[key];
  }
  return stringValue(current);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function epochToIso(value: unknown): string | undefined {
  const epoch = numberValue(value);
  if (epoch === undefined) return undefined;
  const date = new Date(epoch);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function bounded(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** Conservative admission-time redaction for every captured text scalar. */
export function redactOpenCodeText(raw: string, max = MAX_TEXT_LENGTH): string {
  const clean = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\b([A-Za-z0-9_]*(?:api[_-]?key|token|secret|password|passwd|private[_-]?key|connection[_-]?string|database[_-]?url|credential|authorization)[A-Za-z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s]+)/gi, '$1=[REDACTED]')
    .replace(/("(?:api[_-]?key|token|secret|password|passwd|private[_-]?key|connection[_-]?string|database[_-]?url|credential|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"')
    .replace(/(--(?:api[_-]?key|token|secret|password|passwd|private[_-]?key|credential|authorization))(?:(=)|\s+)(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s]+)/gi, (_match, flag: string, equals: string | undefined) => `${flag}${equals ? '=' : ' '}[REDACTED]`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .trim();
  return bounded(clean, max);
}

function safePath(value: unknown): string | undefined {
  const text = stringValue(value);
  return text ? bounded(redactOpenCodeText(text, MAX_PATH_LENGTH), MAX_PATH_LENGTH) : undefined;
}

function runGit(cwd: string, args: string[]): string | undefined {
  try {
    const result = execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1_500,
      maxBuffer: 32 * 1024,
    }).trim();
    return result || undefined;
  } catch {
    return undefined;
  }
}

function resolveGitSignals(cwd: string): GitSignals {
  const cached = gitCache.get(cwd);
  if (cached && Date.now() - cached.at < GIT_CACHE_MS) return cached.signals;
  if (!cwd || !fs.existsSync(cwd)) return {};
  try {
    if (!fs.statSync(cwd).isDirectory()) return {};
  } catch {
    return {};
  }

  const repoRoot = runGit(cwd, ['rev-parse', '--show-toplevel']);
  const signals: GitSignals = repoRoot ? {
    repoRoot,
    branch: runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    head: runGit(cwd, ['rev-parse', '--verify', 'HEAD']),
    remote: (() => {
      const value = runGit(cwd, ['remote', 'get-url', 'origin']);
      return value ? redactOpenCodeText(value, MAX_PATH_LENGTH) : undefined;
    })(),
  } : {};
  gitCache.set(cwd, { at: Date.now(), signals });
  return signals;
}

function workspaceHead(extra: JsonObject | null): string | undefined {
  if (!extra) return undefined;
  return stringValue(extra.head)
    || stringValue(extra.commit)
    || stringValue(extra.sha)
    || nestedString(extra, 'git', 'head')
    || nestedString(extra, 'git', 'commit');
}

function sessionModel(row: OpenCodeSessionRow): string | undefined {
  if (row.message_model) return row.message_model;
  const parsed = parseObject(row.model);
  return stringValue(parsed?.modelID)
    || stringValue(parsed?.modelId)
    || stringValue(parsed?.id)
    || (row.model && !parsed ? stringValue(row.model) : undefined);
}

function openReadonly(dbPath: string): ReadonlySqliteDatabase {
  // Dynamic require keeps the native dependency isolated to extractor builds,
  // which already own better-sqlite3 for Cursor capture.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Database = require('better-sqlite3') as new (
    filename: string,
    options: { readonly: boolean; fileMustExist: boolean },
  ) => ReadonlySqliteDatabase;
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

function hasLegacyTranscriptTables(db: ReadonlySqliteDatabase): boolean {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session', 'project', 'message', 'part')",
  ).all() as Array<{ name: string }>;
  return new Set(rows.map(row => row.name)).size === 4;
}

function buildWorkspace(row: OpenCodeSessionRow): OpenCodeWorkspaceSignals {
  const cwd = row.message_cwd || row.directory;
  const git = resolveGitSignals(cwd);
  const extra = parseObject(row.workspace_extra);
  const head = workspaceHead(extra);
  const provenance: OpenCodeWorkspaceSignals['provenance'] = { cwd: row.message_cwd ? 'opencode-message' : 'opencode-session' };

  if (row.project_vcs) provenance.vcs = 'opencode-project';
  if (row.project_root) provenance.projectRoot = 'opencode-project';
  if (row.message_root) provenance.nativeRoot = 'opencode-message';
  if (git.repoRoot) provenance.repoRoot = 'git';
  if (row.workspace_path) provenance.workspacePath = 'opencode-workspace';
  if (row.workspace_branch) provenance.branch = 'opencode-workspace';
  if (head) provenance.head = 'opencode-workspace';
  if (git.branch) provenance.gitBranch = 'git';
  if (git.head) provenance.gitHead = 'git';
  if (git.remote) provenance.gitRemote = 'git';

  return {
    cwd,
    projectId: row.project_id,
    vcs: row.project_vcs || undefined,
    projectRoot: row.project_root || undefined,
    nativeRoot: row.message_root || undefined,
    repoRoot: git.repoRoot,
    workspaceId: row.workspace_id || undefined,
    workspacePath: row.workspace_path || undefined,
    branch: row.workspace_branch || undefined,
    head,
    gitBranch: git.branch,
    gitHead: git.head,
    gitRemote: git.remote,
    provenance,
  };
}

function parseToolPart(raw: JsonObject, turn: Turn): void {
  const tool = stringValue(raw.tool);
  const callId = stringValue(raw.callID);
  const state = asObject(raw.state);
  if (!tool || !state) return;

  const status = stringValue(state.status);
  const input = asObject(state.input);
  const metadata = asObject(state.metadata);
  const admittedInput: JsonObject = {};

  if (tool === 'bash') {
    const command = input ? stringValue(input.command) : undefined;
    if (command) admittedInput.command = redactOpenCodeText(command, MAX_COMMAND_LENGTH);
  } else if (tool === 'read' || tool === 'edit' || tool === 'write') {
    const filePath = safePath(input?.filePath);
    if (filePath) admittedInput.filePath = filePath;
  }

  turn.tools_used ??= [];
  turn.tools_used.push({
    tool_name: tool,
    tool_id: callId,
    status,
    input: Object.keys(admittedInput).length ? admittedInput : undefined,
  });

  if (tool === 'bash') {
    const command = stringValue(input?.command);
    if (command) {
      turn.commands_run ??= [];
      turn.commands_run.push({
        command: redactOpenCodeText(command, MAX_COMMAND_LENGTH),
        exit_code: numberValue(metadata?.exit),
        block_id: callId,
      });
    }
  }

  const filePath = safePath(input?.filePath);
  if ((tool === 'edit' || tool === 'write') && filePath) {
    const existed = metadata?.exists;
    turn.files_changed ??= [];
    turn.files_changed.push({
      file_path: filePath,
      action: tool === 'edit' || existed === true ? 'modify' : 'create',
      block_id: callId,
    });
  } else if (tool === 'read' && filePath) {
    turn.files_mentioned ??= [];
    turn.files_mentioned.push({ file_path: filePath, block_id: callId });
  }
}

export class OpenCodeSessionProvider {
  constructor(private readonly dbPath = OpenCodeSessionProvider.getDefaultDbPath()) {}

  static getDefaultStorageRoot(): string {
    const xdgData = process.env.XDG_DATA_HOME;
    if (xdgData) return path.join(xdgData, 'opencode');
    if (process.platform === 'win32') {
      return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'opencode');
    }
    return path.join(os.homedir(), '.local', 'share', 'opencode');
  }

  static getDefaultDbPath(): string {
    return path.join(OpenCodeSessionProvider.getDefaultStorageRoot(), 'opencode.db');
  }

  static getDefaultBinaryCandidates(): string[] {
    const home = os.homedir();
    return [
      path.join(home, '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode'),
      '/opt/homebrew/bin/opencode',
      '/usr/local/bin/opencode',
      '/usr/bin/opencode',
    ];
  }

  static isInstalled(dbPath?: string): boolean {
    if (dbPath) return fs.existsSync(dbPath);
    return fs.existsSync(OpenCodeSessionProvider.getDefaultDbPath())
      || OpenCodeSessionProvider.getDefaultBinaryCandidates().some(candidate => fs.existsSync(candidate));
  }

  getDbPath(): string {
    return this.dbPath;
  }

  listSessions(): OpenCodeCapturedSession[] {
    if (!fs.existsSync(this.dbPath)) return [];
    const db = openReadonly(this.dbPath);
    try {
      if (!hasLegacyTranscriptTables(db)) return [];
      const rows = db.prepare(`
        SELECT
          s.id, s.project_id, s.workspace_id, s.parent_id, s.slug,
          s.directory, s.path AS native_path, s.title, s.version, s.model,
          s.time_created, s.time_updated, s.time_archived,
          p.worktree AS project_root, p.vcs AS project_vcs,
          w.directory AS workspace_path, w.branch AS workspace_branch,
          w.extra AS workspace_extra,
          (
            SELECT json_extract(m.data, '$.path.cwd') FROM message m
            WHERE m.session_id = s.id
              AND json_extract(m.data, '$.role') = 'assistant'
              AND json_type(m.data, '$.path.cwd') = 'text'
            ORDER BY m.time_created DESC, m.id DESC LIMIT 1
          ) AS message_cwd,
          (
            SELECT json_extract(m.data, '$.path.root') FROM message m
            WHERE m.session_id = s.id
              AND json_extract(m.data, '$.role') = 'assistant'
              AND json_type(m.data, '$.path.root') = 'text'
            ORDER BY m.time_created DESC, m.id DESC LIMIT 1
          ) AS message_root,
          (
            SELECT json_extract(m.data, '$.modelID') FROM message m
            WHERE m.session_id = s.id
              AND json_extract(m.data, '$.role') = 'assistant'
              AND json_type(m.data, '$.modelID') = 'text'
            ORDER BY m.time_created DESC, m.id DESC LIMIT 1
          ) AS message_model
        FROM session s
        JOIN project p ON p.id = s.project_id
        LEFT JOIN workspace w ON w.id = s.workspace_id
        ORDER BY s.time_created ASC, s.id ASC
      `).all() as OpenCodeSessionRow[];

      return rows.map(row => ({
        id: row.id,
        projectId: row.project_id,
        parentSessionId: row.parent_id || undefined,
        sessionType: row.parent_id ? 'sub_agent' : 'chat',
        storageRef: `${this.dbPath}#session:${row.id}`,
        title: row.title ? redactOpenCodeText(row.title, 512) : undefined,
        startedAt: epochToIso(row.time_created),
        lastActivityAt: epochToIso(row.time_updated),
        archivedAt: epochToIso(row.time_archived),
        model: sessionModel(row),
        version: row.version,
        nativePath: row.native_path || undefined,
        workspace: buildWorkspace(row),
      }));
    } finally {
      db.close();
    }
  }

  extractHistory(
    sessionId?: string,
    discoveredSessions?: readonly OpenCodeCapturedSession[],
  ): OpenCodeCapturedMessage[] {
    if (!fs.existsSync(this.dbPath)) return [];
    const sessions = new Map((discoveredSessions ?? this.listSessions()).map(session => [session.id, session]));
    const db = openReadonly(this.dbPath);
    try {
      if (!hasLegacyTranscriptTables(db)) return [];
      const messageRows = db.prepare(`
        SELECT m.id, m.session_id, m.time_created, m.time_updated, m.data
        FROM message m
        WHERE (? IS NULL OR m.session_id = ?)
          AND json_extract(m.data, '$.role') IN ('user', 'assistant')
          AND (
            json_extract(m.data, '$.role') = 'user'
            OR json_type(m.data, '$.time.completed') IN ('integer', 'real')
          )
        ORDER BY m.session_id ASC, m.time_created ASC, m.id ASC
      `).all(sessionId ?? null, sessionId ?? null) as OpenCodeMessageRow[];
      const partStatement = db.prepare(`
        SELECT id, time_created, data FROM part
        WHERE message_id = ?
        ORDER BY time_created ASC, id ASC
      `);

      const turnIndexes = new Map<string, number>();
      const captured: OpenCodeCapturedMessage[] = [];
      for (const message of messageRows) {
        const data = parseObject(message.data);
        const role = stringValue(data?.role);
        if (role !== 'user' && role !== 'assistant') continue;

        const textParts: string[] = [];
        const turn: Turn = { role, content: '' };
        const parts = partStatement.all(message.id) as OpenCodePartRow[];
        for (const part of parts) {
          const value = parseObject(part.data);
          if (!value) continue;
          const type = stringValue(value.type);
          if (type === 'text') {
            const text = stringValue(value.text);
            if (text) textParts.push(redactOpenCodeText(text));
          } else if (type === 'tool' && role === 'assistant') {
            parseToolPart(value, turn);
          }
          // reasoning, step-start, step-finish, and every unknown part are
          // deliberately ignored. In particular, state.output is never read.
        }

        turn.content = bounded(textParts.filter(Boolean).join('\n\n'), MAX_TEXT_LENGTH);
        if (!turn.content && !turn.tools_used?.length) continue;

        const index = (turnIndexes.get(message.session_id) ?? 0) + 1;
        turnIndexes.set(message.session_id, index);
        const numericTimestamp = role === 'assistant'
          ? numberValue(asObject(data?.time)?.completed) ?? numberValue(asObject(data?.time)?.created)
          : numberValue(asObject(data?.time)?.created);
        const timestamp = epochToIso(numericTimestamp) || epochToIso(message.time_updated) || epochToIso(message.time_created);
        if (!timestamp) continue;

        const session = sessions.get(message.session_id);
        captured.push({
          messageId: message.id,
          sessionId: message.session_id,
          projectDir: session?.workspace.cwd || '',
          turnIndex: index,
          turn,
          timestamp,
        });
      }
      return captured;
    } finally {
      db.close();
    }
  }
}

export class OpenCodeMonitor extends BasePoller {
  private readonly provider: OpenCodeSessionProvider;
  private readonly knownSessions = new Set<string>();
  private readonly processedCounts = new Map<string, number>();
  private static readonly CURSOR_PREFIX = 'opencode:';

  constructor(
    private readonly db: SingularityDB,
    pollIntervalMs = 1_500,
    dbPath?: string,
  ) {
    super(pollIntervalMs);
    this.provider = new OpenCodeSessionProvider(dbPath);
  }

  protected async poll(): Promise<void> {
    const sessions = this.provider.listSessions();
    for (const session of sessions) {
      const existing = this.db.getSession(session.id);
      if (!existing) {
        this.db.createSession(
          session.id,
          session.workspace.cwd,
          session.sessionType,
          'opencode',
          session.storageRef,
        );
      }
      const status = deriveStoredSessionStatus(session.lastActivityAt);
      this.db.updateSession(session.id, {
        title: session.title,
        started_at: session.startedAt,
        last_activity_at: session.lastActivityAt,
        ended_at: session.archivedAt,
        status,
        live: status === 'active' ? 1 : 0,
      });

      if (!this.knownSessions.has(session.id)) {
        this.knownSessions.add(session.id);
        this.emit('new-session', {
          sessionId: session.id,
          projectDir: session.workspace.cwd,
          filePath: session.storageRef,
          sessionType: session.sessionType,
          parentSessionId: session.parentSessionId,
          nativePath: session.nativePath,
          title: session.title,
          startedAt: session.startedAt,
          lastActivityAt: session.lastActivityAt,
          model: session.model,
          workspace: session.workspace,
        } satisfies MonitorNewSessionEvent);
      }

      const history = this.provider.extractHistory(session.id, sessions);
      const cursorKey = `${OpenCodeMonitor.CURSOR_PREFIX}${this.provider.getDbPath()}#${session.id}`;
      let processed = this.processedCounts.get(session.id);
      if (processed === undefined) {
        processed = this.db.getCursor(cursorKey) ?? 0;
      }

      for (let i = processed; i < history.length; i++) {
        const message = history[i];
        const turn = message.turn;
        this.db.insertTurn(session.id, {
          session_id: session.id,
          turn_index: message.turnIndex,
          role: turn.role,
          content_text: turn.content,
          tools_used: turn.tools_used?.length ? JSON.stringify(turn.tools_used) : undefined,
          files_changed: turn.files_changed?.length ? JSON.stringify(turn.files_changed) : undefined,
          commands_run: turn.commands_run?.length ? JSON.stringify(turn.commands_run) : undefined,
          timestamp: message.timestamp,
        });
        this.emit('turn', {
          sessionId: session.id,
          projectDir: session.workspace.cwd,
          turn,
          turnIndex: message.turnIndex,
          timestamp: message.timestamp,
        } satisfies MonitorTurnEvent);
      }
      this.processedCounts.set(session.id, history.length);
      this.db.setCursor(cursorKey, history.length);
    }
  }
}
