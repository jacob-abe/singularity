import { ipcMain } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TOOL_SOURCES, type ToolSource } from '@singularity/core';
import { IPC_CHANNELS, type ToolConnectionStatus } from '../../shared/types';
import { TOOL_REGISTRY } from '../../shared/tools';
import { getDbHandle } from '../db-handle';
import { dbQuery } from './db-query';

function dataPathFor(source: ToolSource): string {
  switch (source) {
    case 'claude-code':
      return path.join(os.homedir(), '.claude', 'projects');
    case 'claude-code-desktop':
      return path.join(os.homedir(), 'Library', 'Application Support', 'Claude');
    case 'codex':
      return path.join(os.homedir(), '.codex');
    case 'opencode':
      return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode');
    case 'cursor':
      return path.join(os.homedir(), 'Library', 'Application Support', 'Cursor');
    case 'vscode-copilot':
      return path.join(os.homedir(), 'Library', 'Application Support', 'Code');
  }
}

function detectInstalled(source: ToolSource): boolean {
  const candidates: Record<ToolSource, string[]> = {
    'claude-code': ['/opt/homebrew/bin/claude', '/usr/local/bin/claude'],
    'claude-code-desktop': ['/Applications/Claude.app'],
    codex: ['/opt/homebrew/bin/codex', '/usr/local/bin/codex'],
    opencode: [
      path.join(os.homedir(), '.opencode', 'bin', 'opencode'),
      '/opt/homebrew/bin/opencode',
      '/usr/local/bin/opencode',
      '/usr/bin/opencode',
    ],
    cursor: ['/Applications/Cursor.app'],
    'vscode-copilot': ['/Applications/Visual Studio Code.app'],
  };
  return candidates[source].some(candidate => fs.existsSync(candidate));
}

function toStatus(source: ToolSource): ToolConnectionStatus {
  const db = getDbHandle();
  const row = db.getToolConnections().find(conn => conn.source === source);
  const liveSessionCount = db.listSessionsForOverview({ tool: source }).filter(session => session.live === 1).length;
  return {
    source,
    installed: row ? row.installed === 1 : detectInstalled(source),
    dataPathFound: row ? row.data_path_found === 1 : fs.existsSync(dataPathFor(source)),
    enabled: row ? row.enabled === 1 : TOOL_REGISTRY[source].followingEnabledByDefault,
    connected: row ? row.connected === 1 : false,
    liveSessionCount,
    lastSeenAt: row?.last_seen_at,
    lastError: row?.last_error,
  };
}

function detectAndPersist(): ToolConnectionStatus[] {
  const db = getDbHandle();
  for (const source of TOOL_SOURCES) {
    db.upsertToolConnection({
      source,
      installed: detectInstalled(source) ? 1 : 0,
      data_path_found: fs.existsSync(dataPathFor(source)) ? 1 : 0,
    });
  }
  return TOOL_SOURCES.map(toStatus);
}

export function registerToolsHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.TOOLS_DETECT, () => {
    return dbQuery(() => detectAndPersist());
  });

  ipcMain.handle(IPC_CHANNELS.TOOLS_LIST, () => {
    return dbQuery(() => TOOL_SOURCES.map(toStatus));
  });

  ipcMain.handle(IPC_CHANNELS.TOOLS_TOGGLE, (_event, payload: { source: ToolSource; enabled: boolean }) => {
    return dbQuery(() => {
      getDbHandle().upsertToolConnection({
        source: payload.source,
        enabled: payload.enabled ? 1 : 0,
      });
      return toStatus(payload.source);
    });
  });
}
