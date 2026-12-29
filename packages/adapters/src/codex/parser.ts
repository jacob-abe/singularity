import type { CommandRun, FileChange, ToolUse } from '@singularity/core';

export interface CodexLine {
  type: 'session_meta' | 'turn_context' | 'event_msg' | 'response_item' | string;
  timestamp?: string;
  payload: Record<string, unknown>;
}

export function parseLine(line: string): CodexLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    if (obj && typeof obj === 'object' && 'type' in obj) return obj as CodexLine;
  } catch {
    return null;
  }
  return null;
}

export function parseArgs(args: unknown): Record<string, unknown> {
  if (args && typeof args === 'object') return args as Record<string, unknown>;
  if (typeof args === 'string') {
    try {
      return JSON.parse(args) as Record<string, unknown>;
    } catch {
      return { _raw: args };
    }
  }
  return {};
}

export function parseExitCode(output: string | undefined): number | undefined {
  if (!output) return undefined;
  const match = output.match(/exited with code\s+(-?\d+)/i)
    || output.match(/["']exit_code["']\s*:\s*(-?\d+)/i)
    || output.match(/\bexit[ _-]?code\s*[:=]\s*(-?\d+)/i);
  return match ? Number(match[1]) : undefined;
}

const SHELL_TOOLS = new Set(['exec_command', 'local_shell', 'shell', 'run_command']);
const PATCH_TOOLS = new Set(['apply_patch', 'edit_file', 'write_file', 'create_file', 'str_replace']);
const CUSTOM_EVIDENCE_TOOLS = new Set([...SHELL_TOOLS, ...PATCH_TOOLS]);

export interface UnwrappedCustomToolCall {
  name: string;
  args: Record<string, unknown>;
}

interface StringLiteral {
  value: string;
  end: number;
}

/** Decode a JavaScript string literal without evaluating any source text. */
function readStringLiteral(source: string, start: number): StringLiteral | null {
  const quote = source[start];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;
  let value = '';
  for (let index = start + 1; index < source.length; index++) {
    const char = source[index];
    if (char === quote) return { value, end: index + 1 };
    if (quote === '`' && char === '$' && source[index + 1] === '{') {
      // Interpolated templates require execution to resolve, so fail closed.
      return null;
    }
    if (char !== '\\') {
      value += char;
      continue;
    }

    const escaped = source[++index];
    if (escaped === undefined) return null;
    const simple: Record<string, string> = {
      n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v',
      '0': '\0', '\\': '\\', '"': '"', "'": "'", '`': '`',
    };
    if (escaped in simple) {
      value += simple[escaped];
      continue;
    }
    if (escaped === '\n') continue;
    if (escaped === '\r') {
      if (source[index + 1] === '\n') index++;
      continue;
    }
    if (escaped === 'x') {
      const hex = source.slice(index + 1, index + 3);
      if (!/^[0-9a-f]{2}$/i.test(hex)) return null;
      value += String.fromCharCode(Number.parseInt(hex, 16));
      index += 2;
      continue;
    }
    if (escaped === 'u') {
      const braced = source[index + 1] === '{';
      const close = braced ? source.indexOf('}', index + 2) : index + 5;
      const hex = braced
        ? source.slice(index + 2, close)
        : source.slice(index + 1, index + 5);
      if (close < 0 || !/^[0-9a-f]{1,6}$/i.test(hex)) return null;
      const codePoint = Number.parseInt(hex, 16);
      if (codePoint > 0x10ffff) return null;
      value += String.fromCodePoint(codePoint);
      index = braced ? close : index + 4;
      continue;
    }
    // JavaScript permits escaping otherwise ordinary characters.
    value += escaped;
  }
  return null;
}

function readPropertyString(source: string, property: string): string | undefined {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?:^|[,\\s{])(?:"${escaped}"|'${escaped}'|${escaped})\\s*:\\s*`, 'g');
  const match = pattern.exec(source);
  if (!match) return undefined;
  return readStringLiteral(source, match.index + match[0].length)?.value;
}

function readDelimitedSource(
  source: string,
  start: number,
  open: '[' | '{',
  close: ']' | '}',
): string | undefined {
  if (source[start] !== open) return undefined;
  let depth = 0;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (char === '"' || char === "'" || char === '`') {
      const literal = readStringLiteral(source, index);
      if (!literal) return undefined;
      index = literal.end - 1;
      continue;
    }
    if (char === open) depth++;
    if (char !== close) continue;
    depth--;
    if (depth === 0) return source.slice(start, index + 1);
  }
  return undefined;
}

/** Parse only literal update_plan fields from a custom exec wrapper. */
function readUpdatePlanArgs(source: string, argsStart: number): Record<string, unknown> {
  const suffix = source.slice(argsStart);
  const explanation = readPropertyString(suffix, 'explanation');
  const planMarker = /(?:^|[,\s{])(?:"plan"|'plan'|plan)\s*:\s*\[/.exec(suffix);
  if (!planMarker) return explanation ? { explanation } : {};
  const relativeArrayStart = planMarker.index + planMarker[0].lastIndexOf('[');
  const arraySource = readDelimitedSource(suffix, relativeArrayStart, '[', ']');
  if (!arraySource) return explanation ? { explanation } : {};

  const plan: Array<{ step: string; status: string }> = [];
  for (let index = 1; index < arraySource.length - 1 && plan.length < 20; index++) {
    if (arraySource[index] !== '{') continue;
    const objectSource = readDelimitedSource(arraySource, index, '{', '}');
    if (!objectSource) break;
    const step = readPropertyString(objectSource, 'step')?.trim();
    const status = readPropertyString(objectSource, 'status')?.trim();
    if (step && status && /^(?:pending|in_progress|completed)$/.test(status)) {
      plan.push({ step: step.slice(0, 500), status });
    }
    index += objectSource.length - 1;
  }
  return {
    ...(explanation ? { explanation: explanation.slice(0, 1_000) } : {}),
    ...(plan.length ? { plan } : {}),
  };
}

function readConstStringBinding(
  source: string,
  identifier: string,
  beforeIndex: number,
): string | undefined {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\bconst\\s+${escaped}\\s*=\\s*`, 'g');
  let selected: string | undefined;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null && match.index < beforeIndex) {
    const literal = readStringLiteral(source, match.index + match[0].length);
    if (literal && literal.end <= beforeIndex) selected = literal.value;
  }
  return selected;
}

function patchPath(patch: string): { path?: string; action?: 'create' | 'modify' | 'delete' } {
  const match = patch.match(/^\*\*\*\s+(Update|Add|Delete) File:\s*(.+)$/m);
  if (!match) return {};
  const operation = match[1];
  return {
    path: match[2].trim(),
    action: operation === 'Add' ? 'create' : operation === 'Delete' ? 'delete' : 'modify',
  };
}

/**
 * Modern Codex records app tool calls inside a custom `exec` JavaScript wrapper.
 * Extract only literal, evidence-bearing arguments. Never eval or execute the
 * wrapper, and reject template interpolation rather than guessing its value.
 */
export function unwrapCustomExec(input: unknown): UnwrappedCustomToolCall | null {
  if (typeof input !== 'string') return null;
  const calls: Array<{ name: string; argsStart: number; index: number }> = [];
  const pattern = /\btools\.([A-Za-z_$][\w$]*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input)) !== null) {
    calls.push({ name: match[1], argsStart: pattern.lastIndex, index: match.index });
  }
  if (calls.length === 0) return null;

  // Orchestration wrappers may update a plan before running a command. Prefer
  // the first command/file mutation because it is the evidence users can act on.
  const call = calls.find(candidate => CUSTOM_EVIDENCE_TOOLS.has(candidate.name)) || calls[0];
  const suffix = input.slice(call.argsStart);

  if (SHELL_TOOLS.has(call.name)) {
    const command = readPropertyString(suffix, 'cmd')
      || readPropertyString(suffix, 'command')
      || readPropertyString(suffix, 'script');
    return { name: call.name, args: command ? { cmd: command } : {} };
  }

  if (PATCH_TOOLS.has(call.name)) {
    const literal = readStringLiteral(input, call.argsStart);
    const argumentIdentifier = suffix.match(/^\s*([A-Za-z_$][\w$]*)\s*[,)]/)?.[1];
    const boundLiteral = argumentIdentifier
      ? readConstStringBinding(input, argumentIdentifier, call.index)
      : undefined;
    const patch = literal?.value || boundLiteral || readPropertyString(suffix, 'patch')
      || readPropertyString(suffix, 'diff')
      || readPropertyString(suffix, 'input')
      || readPropertyString(suffix, 'content');
    const explicitPath = readPropertyString(suffix, 'path')
      || readPropertyString(suffix, 'file_path')
      || readPropertyString(suffix, 'filename');
    const derived = patch ? patchPath(patch) : {};
    return {
      name: call.name,
      args: {
        ...(explicitPath || derived.path ? { path: explicitPath || derived.path } : {}),
        ...(patch ? { input: patch.slice(0, 16_000) } : {}),
        ...(derived.action ? { action: derived.action } : {}),
      },
    };
  }

  if (call.name === 'update_plan') {
    return { name: call.name, args: readUpdatePlanArgs(input, call.argsStart) };
  }

  return { name: call.name, args: {} };
}

/** Normalize both the modern `exec` wrapper and direct custom patch calls. */
export function normalizeCustomToolCall(
  name: string,
  input: unknown,
): UnwrappedCustomToolCall | null {
  if (name === 'exec') return unwrapCustomExec(input);
  if (!PATCH_TOOLS.has(name) || typeof input !== 'string') return null;
  const derived = patchPath(input);
  return {
    name,
    args: {
      ...(derived.path ? { path: derived.path } : {}),
      input: input.slice(0, 16_000),
      ...(derived.action ? { action: derived.action } : {}),
    },
  };
}

/**
 * Classify a Codex `function_call` into a unified ToolUse (+ optional command/file).
 * The call's OUTPUT is NOT known here — it arrives in a later `function_call_output`
 * line (often in a subsequent poll), so the caller keeps these objects in a per-file
 * accumulator keyed by call_id and fills in output/exit_code/status when it lands.
 */
export function classifyFunctionCall(
  name: string,
  callId: string,
  args: Record<string, unknown>,
): { tool: ToolUse; command?: CommandRun; file?: FileChange } {
  const tool: ToolUse = {
    id: callId,
    name,
    input: args,
    status: 'pending',
  };
  const result: { tool: ToolUse; command?: CommandRun; file?: FileChange } = { tool };
  if (SHELL_TOOLS.has(name)) {
    const command = args.cmd || args.command || args.script;
    if (command) {
      result.command = { command: String(command), block_id: callId };
    }
  }
  if (PATCH_TOOLS.has(name)) {
    const filePath = args.path || args.file_path || args.filename;
    const diff = args.patch || args.diff || args.input || args.content;
    if (filePath || diff) {
      result.file = {
        file_path: String(filePath || '(patch)'),
        action: args.action === 'create' || args.action === 'delete'
          ? args.action
          : name === 'create_file' ? 'create' : 'modify',
        diff_string: diff ? String(diff).slice(0, 16000) : undefined,
        block_id: callId,
      };
    }
  }
  return result;
}
