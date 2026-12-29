import type { ToolSource } from '@singularity/core';

export interface ToolPresentation {
  label: string;
  initials: string;
  tone: 'emerald' | 'cyan' | 'amber' | 'blue' | 'zinc';
  injectable: boolean;
}

export const TOOL_PRESENTATION: Record<ToolSource, ToolPresentation> = {
  'claude-code': {
    label: 'Claude Code',
    initials: 'CC',
    tone: 'emerald',
    injectable: true,
  },
  'claude-code-desktop': {
    label: 'Claude Desktop',
    initials: 'CD',
    tone: 'cyan',
    injectable: false,
  },
  codex: {
    label: 'Codex',
    initials: 'CX',
    tone: 'zinc',
    injectable: false,
  },
  opencode: {
    label: 'OpenCode',
    initials: 'OC',
    tone: 'cyan',
    injectable: false,
  },
  cursor: {
    label: 'Cursor',
    initials: 'CR',
    tone: 'blue',
    injectable: false,
  },
  'vscode-copilot': {
    label: 'VS Code',
    initials: 'VS',
    tone: 'amber',
    injectable: false,
  },
};

export const UNKNOWN_TOOL_PRESENTATION: ToolPresentation = {
  label: 'Unknown Tool',
  initials: 'AI',
  tone: 'zinc',
  injectable: false,
};

export function getToolPresentation(source?: ToolSource): ToolPresentation {
  return source ? TOOL_PRESENTATION[source] || UNKNOWN_TOOL_PRESENTATION : UNKNOWN_TOOL_PRESENTATION;
}
