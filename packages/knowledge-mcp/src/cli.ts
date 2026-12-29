#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  CLIENT_IDS,
  clientStatus,
  detectClients,
  installAllClients,
  installClient,
  uninstallClient,
  type ClientId,
} from './installers.js';
import { createPackagedServerCommand, DEFAULT_VAULT_ROOT, type ServerCommand } from './runtime.js';
import { runStdioServer } from './server.js';

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function runtimeCommand(): ServerCommand {
  const vaultRoot = path.resolve(option('--vault') ?? process.env.SINGULARITY_KNOWLEDGE_ROOT ?? DEFAULT_VAULT_ROOT);
  const executable = option('--executable');
  const bundle = option('--bundle');
  if (executable || bundle) {
    if (!executable || !bundle) throw new Error('Use --executable and --bundle together');
    return createPackagedServerCommand({
      executablePath: path.resolve(executable),
      serverBundlePath: path.resolve(bundle),
      vaultRoot,
      electronRunAsNode: process.argv.includes('--electron'),
    });
  }
  const currentBundle = path.resolve(process.argv[1]);
  if (!fs.existsSync(currentBundle)) throw new Error('Unable to locate the MCP server bundle');
  return { command: process.execPath, args: [currentBundle, 'serve'], env: { SINGULARITY_KNOWLEDGE_ROOT: vaultRoot } };
}

function clientArgument(): ClientId | 'all' {
  const value = process.argv[3] ?? 'all';
  if (value === 'all' || CLIENT_IDS.includes(value as ClientId)) return value as ClientId | 'all';
  throw new Error(`Unknown client ${value}. Use ${CLIENT_IDS.join(', ')}, or all.`);
}

async function main(): Promise<void> {
  const action = process.argv[2] ?? 'serve';
  if (action === 'serve') {
    await runStdioServer();
    return;
  }
  if (action === 'status') {
    const client = clientArgument();
    process.stdout.write(`${JSON.stringify(client === 'all' ? detectClients() : clientStatus(client), null, 2)}\n`);
    return;
  }
  if (action === 'install') {
    const client = clientArgument();
    const command = runtimeCommand();
    process.stdout.write(`${JSON.stringify(client === 'all' ? installAllClients(command) : installClient(client, command), null, 2)}\n`);
    return;
  }
  if (action === 'uninstall') {
    const client = clientArgument();
    const result = client === 'all' ? CLIENT_IDS.map((id) => uninstallClient(id)) : uninstallClient(client);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (action === 'help' || action === '--help' || action === '-h') {
    process.stdout.write('Usage: singularity-knowledge [serve|status [client]|install [client]|uninstall [client]] [--vault PATH] [--executable PATH --bundle PATH --electron]\n');
    return;
  }
  throw new Error(`Unknown action: ${action}`);
}

main().catch((error) => {
  process.stderr.write(`singularity-knowledge: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
