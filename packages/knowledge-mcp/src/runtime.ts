import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const SERVER_NAME = 'singularity-knowledge';
export const SERVER_VERSION = '0.1.0';
export const DEFAULT_VAULT_ROOT = path.join(os.homedir(), '.singularity', 'knowledge');

export interface ServerCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface PackagedCommandOptions {
  executablePath: string;
  serverBundlePath: string;
  vaultRoot?: string;
  electronRunAsNode?: boolean;
}

function requireAbsoluteExistingFile(value: string, label: string): string {
  const resolved = path.resolve(value);
  if (!path.isAbsolute(value) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`${label} must be an existing absolute file path`);
  }
  return resolved;
}

/** Metadata consumed by the desktop app when the bundled server is an extraResource. */
export function createPackagedServerCommand(options: PackagedCommandOptions): ServerCommand {
  const command = requireAbsoluteExistingFile(options.executablePath, 'executablePath');
  const bundle = requireAbsoluteExistingFile(options.serverBundlePath, 'serverBundlePath');
  const vaultRoot = path.resolve(options.vaultRoot ?? DEFAULT_VAULT_ROOT);
  return {
    command,
    args: [bundle, 'serve'],
    env: {
      SINGULARITY_KNOWLEDGE_ROOT: vaultRoot,
      ...(options.electronRunAsNode === false ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
    },
  };
}

export function createDevelopmentServerCommand(vaultRoot = DEFAULT_VAULT_ROOT): ServerCommand {
  const bundle = path.resolve(__dirname, 'singularity-knowledge-mcp.cjs');
  return {
    command: process.execPath,
    args: [bundle, 'serve'],
    env: { SINGULARITY_KNOWLEDGE_ROOT: path.resolve(vaultRoot) },
  };
}
