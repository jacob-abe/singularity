import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SERVER_NAME, type ServerCommand } from './runtime.js';

export const CLIENT_IDS = ['claude', 'codex', 'opencode', 'vscode'] as const;
export type ClientId = typeof CLIENT_IDS[number];

export interface ClientStatus {
  client: ClientId;
  detected: boolean;
  installed: boolean;
  binary?: string;
  configPath: string;
  managedAutomatically: boolean;
  detail: string;
}

export interface InstallResult extends ClientStatus {
  changed: boolean;
  backupPath?: string;
  instructions?: string[];
}

export interface InstallerOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

const CLIENT_INSTRUCTION_SNIPPET = `## Singularity knowledge\nAt discovery, call singularity-knowledge's knowledge_prepare with the exact project and repository root and stage=discovery. Call it again whenever work moves into planning, coding, testing, verification, git, or release. Repository queries may use project-level notes and that repository only. Use traversal_scope=project only when cross-repository context is explicitly needed. Cite knowledge node IDs and verify drift-prone claims against the current working tree.`;

export function clientInstructionSnippet(): string {
  return CLIENT_INSTRUCTION_SNIPPET;
}

function findExecutable(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const paths = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const directory of paths) {
    const candidate = path.join(directory, name);
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* keep looking */ }
  }
  if (name === 'code') {
    const mac = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';
    if (fs.existsSync(mac)) return mac;
  }
  return undefined;
}

function configPath(client: ClientId, home: string, platform: NodeJS.Platform): string {
  if (client === 'claude') return path.join(home, '.claude.json');
  if (client === 'codex') return path.join(home, '.codex', 'config.toml');
  if (client === 'opencode') {
    const base = path.join(home, '.config', 'opencode');
    const jsonc = path.join(base, 'opencode.jsonc');
    const json = path.join(base, 'opencode.json');
    return fs.existsSync(jsonc) ? jsonc : json;
  }
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
  if (platform === 'win32') return path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Code', 'User', 'mcp.json');
  return path.join(home, '.config', 'Code', 'User', 'mcp.json');
}

function stripJsonComments(raw: string): string {
  let output = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i];
    const next = raw[i + 1];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; output += char; continue; }
    if (char === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      output += '\n';
      continue;
    }
    if (char === '/' && next === '*') {
      i += 2;
      while (i < raw.length - 1 && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    output += char;
  }
  return output;
}

function removeTrailingCommas(raw: string): string {
  let output = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; output += char; continue; }
    if (char === ',') {
      let lookahead = i + 1;
      while (/\s/.test(raw[lookahead] ?? '')) lookahead += 1;
      if (raw[lookahead] === '}' || raw[lookahead] === ']') continue;
    }
    output += char;
  }
  return output;
}

function readObject(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {};
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`Refusing to edit symlinked config: ${file}`);
  const parsed = JSON.parse(removeTrailingCommas(stripJsonComments(fs.readFileSync(file, 'utf8')))) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Config is not a JSON object: ${file}`);
  return parsed as Record<string, unknown>;
}

function backup(file: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  const base = `${file}.singularity-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  let destination = base;
  let suffix = 1;
  while (fs.existsSync(destination)) {
    destination = `${base}-${suffix}`;
    suffix += 1;
  }
  fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL);
  return destination;
}

function writeObject(file: string, value: Record<string, unknown>): string | undefined {
  const backupPath = backup(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.singularity-${process.pid}.tmp`;
  const mode = fs.existsSync(file) ? fs.statSync(file).mode : 0o600;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(temporary, file);
  return backupPath;
}

function hasJsonEntry(client: 'claude' | 'opencode' | 'vscode', file: string): boolean {
  try {
    const config = readObject(file);
    if (client === 'claude') return Boolean((config.mcpServers as Record<string, unknown> | undefined)?.[SERVER_NAME]);
    if (client === 'opencode') return Boolean((config.mcp as Record<string, unknown> | undefined)?.[SERVER_NAME]);
    return Boolean((config.servers as Record<string, unknown> | undefined)?.[SERVER_NAME]);
  } catch { return false; }
}

function hasCodexEntry(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const escaped = SERVER_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*\\[mcp_servers\\.(?:"${escaped}"|${escaped})\\]`, 'm').test(fs.readFileSync(file, 'utf8'));
}

function binaryName(client: ClientId): string {
  if (client === 'claude') return 'claude';
  if (client === 'codex') return 'codex';
  if (client === 'opencode') return 'opencode';
  return 'code';
}

export function clientStatus(client: ClientId, options: InstallerOptions = {}): ClientStatus {
  const home = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const file = configPath(client, home, platform);
  const binary = findExecutable(binaryName(client), env);
  const installed = client === 'codex' ? hasCodexEntry(file) : hasJsonEntry(client, file);
  const managedAutomatically = client === 'opencode' || client === 'vscode' || Boolean(binary);
  return {
    client,
    detected: Boolean(binary) || fs.existsSync(path.dirname(file)),
    installed,
    binary,
    configPath: file,
    managedAutomatically,
    detail: installed ? 'Singularity Knowledge is configured' : managedAutomatically ? 'Ready for one-click setup' : 'Client CLI was not found; use the guided command',
  };
}

export function detectClients(options: InstallerOptions = {}): ClientStatus[] {
  return CLIENT_IDS.map((client) => clientStatus(client, options));
}

function commandInstruction(command: ServerCommand): string {
  const env = Object.entries(command.env).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' ');
  return `${env ? `${env} ` : ''}${JSON.stringify(command.command)} ${command.args.map((arg) => JSON.stringify(arg)).join(' ')}`;
}

function runCli(binary: string, args: string[], env: NodeJS.ProcessEnv): void {
  const result = spawnSync(binary, args, { env, encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `Client command failed with status ${result.status}`).trim());
}

function installJsonClient(client: 'opencode' | 'vscode', command: ServerCommand, status: ClientStatus): InstallResult {
  const config = readObject(status.configPath);
  const key = client === 'opencode' ? 'mcp' : 'servers';
  const collection = { ...((config[key] as Record<string, unknown> | undefined) ?? {}) };
  const definition = client === 'opencode'
    ? { type: 'local', command: [command.command, ...command.args], environment: command.env, enabled: true }
    : { type: 'stdio', command: command.command, args: command.args, env: command.env };
  if (JSON.stringify(collection[SERVER_NAME]) === JSON.stringify(definition)) return { ...status, installed: true, changed: false, detail: 'Configuration is already current' };
  collection[SERVER_NAME] = definition;
  config[key] = collection;
  const backupPath = writeObject(status.configPath, config);
  return { ...status, installed: true, changed: true, backupPath, detail: 'Installed without changing unrelated settings', instructions: [CLIENT_INSTRUCTION_SNIPPET] };
}

export function installClient(client: ClientId, command: ServerCommand, options: InstallerOptions = {}): InstallResult {
  if (!path.isAbsolute(command.command) || !fs.existsSync(command.command)) throw new Error('MCP command must be an existing absolute path');
  const status = clientStatus(client, options);
  if (client === 'opencode' || client === 'vscode') return installJsonClient(client, command, status);
  if (!status.binary) {
    return { ...status, changed: false, instructions: [`Install ${binaryName(client)} or configure ${SERVER_NAME} as a stdio server running:`, commandInstruction(command), CLIENT_INSTRUCTION_SNIPPET] };
  }
  if (status.installed) return { ...status, changed: false, detail: 'Configuration is already present', instructions: [CLIENT_INSTRUCTION_SNIPPET] };
  const backupPath = backup(status.configPath);
  const envArgs = Object.entries(command.env).flatMap(([key, value]) => client === 'claude' ? ['-e', `${key}=${value}`] : ['--env', `${key}=${value}`]);
  const args = client === 'claude'
    ? ['mcp', 'add', '--scope', 'user', SERVER_NAME, ...envArgs, '--', command.command, ...command.args]
    : ['mcp', 'add', ...envArgs, SERVER_NAME, '--', command.command, ...command.args];
  runCli(status.binary, args, options.env ?? process.env);
  return { ...clientStatus(client, options), installed: true, changed: true, backupPath, detail: 'Installed through the client CLI', instructions: [CLIENT_INSTRUCTION_SNIPPET] };
}

export function installAllClients(command: ServerCommand, options: InstallerOptions = {}): InstallResult[] {
  return CLIENT_IDS.map((client) => {
    try { return installClient(client, command, options); }
    catch (error) {
      const status = clientStatus(client, options);
      return { ...status, changed: false, detail: error instanceof Error ? error.message : String(error), instructions: [CLIENT_INSTRUCTION_SNIPPET] };
    }
  });
}

function uninstallJsonClient(client: 'opencode' | 'vscode', status: ClientStatus): InstallResult {
  const config = readObject(status.configPath);
  const key = client === 'opencode' ? 'mcp' : 'servers';
  const collection = { ...((config[key] as Record<string, unknown> | undefined) ?? {}) };
  if (!collection[SERVER_NAME]) return { ...status, changed: false };
  delete collection[SERVER_NAME];
  config[key] = collection;
  const backupPath = writeObject(status.configPath, config);
  return { ...status, installed: false, changed: true, backupPath, detail: 'Removed Singularity Knowledge and preserved unrelated settings' };
}

export function uninstallClient(client: ClientId, options: InstallerOptions = {}): InstallResult {
  const status = clientStatus(client, options);
  if (client === 'opencode' || client === 'vscode') return uninstallJsonClient(client, status);
  if (!status.installed) return { ...status, changed: false };
  if (!status.binary) return { ...status, changed: false, instructions: [`Remove ${SERVER_NAME} from ${status.configPath} without changing other servers.`] };
  const backupPath = backup(status.configPath);
  const args = client === 'claude' ? ['mcp', 'remove', '--scope', 'user', SERVER_NAME] : ['mcp', 'remove', SERVER_NAME];
  runCli(status.binary, args, options.env ?? process.env);
  return { ...clientStatus(client, options), installed: false, changed: true, backupPath, detail: 'Removed through the client CLI' };
}
