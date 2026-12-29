import { TOOL_CAPABILITIES, type ToolSource } from '@singularity/core';

export interface ToolRegistryEntry {
  source: ToolSource;
  displayName: string;
  steerable: boolean;
  followingEnabledByDefault: boolean;
}

export const TOOL_REGISTRY: Record<ToolSource, ToolRegistryEntry> = {
  'claude-code': {
    source: 'claude-code',
    displayName: 'Claude Code',
    steerable: TOOL_CAPABILITIES['claude-code'].steerable,
    followingEnabledByDefault: true,
  },
  'claude-code-desktop': {
    source: 'claude-code-desktop',
    displayName: 'Claude Code Desktop',
    steerable: TOOL_CAPABILITIES['claude-code-desktop'].steerable,
    followingEnabledByDefault: false,
  },
  codex: {
    source: 'codex',
    displayName: 'Codex',
    steerable: TOOL_CAPABILITIES.codex.steerable,
    followingEnabledByDefault: true,
  },
  opencode: {
    source: 'opencode',
    displayName: 'OpenCode',
    steerable: TOOL_CAPABILITIES.opencode.steerable,
    followingEnabledByDefault: true,
  },
  cursor: {
    source: 'cursor',
    displayName: 'Cursor',
    steerable: TOOL_CAPABILITIES.cursor.steerable,
    followingEnabledByDefault: true,
  },
  'vscode-copilot': {
    source: 'vscode-copilot',
    displayName: 'VS Code Copilot',
    steerable: TOOL_CAPABILITIES['vscode-copilot'].steerable,
    followingEnabledByDefault: true,
  },
};
