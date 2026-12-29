import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDefaultRegistry, OpenCodeAdapter } from '@singularity/adapters';
import { SingularityDB } from '@singularity/db';

type TestResult = { success: boolean; data?: unknown; error?: string };

interface FixtureDb {
  exec(sql: string): void;
  close(): void;
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function createFixture(root: string): { sourceDb: string; repoRoot: string; cwd: string } {
  const repoRoot = path.join(root, 'repo');
  const cwd = path.join(repoRoot, 'packages', 'app');
  fs.mkdirSync(cwd, { recursive: true });
  execFileSync('git', ['init', '-b', 'fixture-branch', repoRoot], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'fixture@example.invalid']);
  execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'Fixture']);
  fs.writeFileSync(path.join(repoRoot, 'README.md'), 'fixture\n');
  execFileSync('git', ['-C', repoRoot, 'add', 'README.md']);
  execFileSync('git', ['-C', repoRoot, 'commit', '-m', 'fixture'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoRoot, 'remote', 'add', 'origin', 'https://example.invalid/acme/repo.git']);

  const sqlPath = path.join(__dirname, 'fixtures', 'opencode-1.17.18.sql');
  const escapedCwd = cwd.replace(/'/g, "''");
  const sql = fs.readFileSync(sqlPath, 'utf8').replaceAll('__ROOT_CWD__', escapedCwd);
  const sourceDb = path.join(root, 'opencode.db');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Database = require('better-sqlite3') as new (filename: string) => FixtureDb;
  const fixtureDb = new Database(sourceDb);
  fixtureDb.exec(sql);
  fixtureDb.close();
  return { sourceDb, repoRoot, cwd };
}

export async function runOpenCodeTests(): Promise<TestResult> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-opencode-'));
  let appDb: SingularityDB | null = null;
  try {
    const fixture = createFixture(root);
    appDb = new SingularityDB(path.join(root, 'singularity.db'));
    const callbacks = { onMessage: () => {}, onEvent: () => {} };
    const adapter = new OpenCodeAdapter(appDb, callbacks, fixture.sourceDb);

    assert(adapter.detect(), 'A fresh OpenCode database is auto-detected without relying on PATH');
    assert(adapter.getStorageRoot() === fixture.sourceDb, 'Adapter reports its native SQLite source');

    const sessions = adapter.listSessions();
    assert(sessions.length === 2, `Expected two native sessions, got ${sessions.length}`);
    assert(sessions.map(session => session.id).join(',') === 'ses_root_native,ses_child_native', 'Native ids and creation ordering are stable');
    assert(adapter.listSessions().map(session => session.id).join(',') === sessions.map(session => session.id).join(','), 'Repeated discovery keeps stable native ids');

    const rootSession = sessions[0];
    const childSession = sessions[1];
    assert(rootSession.sessionType === 'chat', 'Root session remains a root chat');
    assert(childSession.sessionType === 'sub_agent', 'Explicit parent_id classifies a child session');
    assert(childSession.parentSessionId === rootSession.id, 'Only native parent_id establishes lineage');
    assert(rootSession.projectPath === fixture.cwd, 'Legacy projectPath preserves the native cwd');
    assert(rootSession.workspace?.cwd === fixture.cwd, 'Captured workspace preserves native cwd');
    assert(rootSession.workspace?.projectId === 'project-root', 'Native OpenCode project scope is preserved');
    assert(rootSession.workspace?.vcs === 'git', 'Native project VCS signal is preserved');
    assert(rootSession.workspace?.projectRoot === '/native/opencode/project-root', 'OpenCode project root is preserved independently');
    assert(rootSession.workspace?.nativeRoot === '/native/opencode/message-root', 'OpenCode message root is preserved independently');
    assert(rootSession.workspace?.repoRoot === fs.realpathSync(fixture.repoRoot), 'Git repo root is resolved from cwd without guessing');
    assert(rootSession.workspace?.branch === 'native/feature', 'Stored OpenCode workspace branch is preserved');
    assert(rootSession.workspace?.head === 'native-head-123', 'Stored OpenCode workspace head is preserved');
    assert(rootSession.workspace?.gitBranch === 'fixture-branch', 'Current Git branch remains a separate live signal');
    assert(rootSession.workspace?.gitHead?.length === 40, 'Current Git head is captured when resolvable');
    assert(rootSession.workspace?.gitRemote === 'https://example.invalid/acme/repo.git', 'Git remote is captured when resolvable');
    assert(rootSession.workspace?.provenance.vcs === 'opencode-project', 'VCS provenance is explicit');
    assert(rootSession.workspace?.provenance.projectRoot === 'opencode-project', 'Project-root provenance is explicit');
    assert(rootSession.workspace?.provenance.repoRoot === 'git', 'Repo-root provenance is explicit');
    assert(rootSession.workspace?.provenance.branch === 'opencode-workspace', 'Native branch provenance is explicit');
    assert(childSession.workspace?.repoRoot === undefined, 'Unresolvable child repo root stays unknown');

    const history = await adapter.extractHistory('ses_root_native');
    assert(history.length === 3, `Expected three observable messages, got ${history.length}`);
    assert(history.map(message => message.turnIndex).join(',') === '1,2,3', 'Messages use stable time_created + id ordering');
    assert(history.map(message => message.turn.role).join(',') === 'user,assistant,user', 'Message roles preserve native ordering');
    assert(history[0].timestamp === new Date(1000).toISOString(), 'User timestamp comes from native message time');
    assert(history[1].timestamp === new Date(2000).toISOString(), 'Assistant freshness comes from native completed time');
    assert(history.every(message => message.raw === undefined), 'Raw source records are not exposed');

    const assistant = history[1].turn;
    assert(assistant.tools_used?.map(tool => tool.tool_name).join(',') === 'bash,edit,read', 'Observable tool names and order are captured');
    assert(assistant.commands_run?.[0]?.exit_code === 0, 'Command exit status is captured');
    assert(assistant.files_changed?.[0]?.file_path === '/repo/src/index.ts', 'Edited file target is captured');
    assert(assistant.files_mentioned?.[0]?.file_path === '/repo/README.md', 'Read file target is captured');

    const serialized = JSON.stringify({ sessions, history });
    for (const forbidden of [
      'message-secret',
      'title-secret',
      'command-secret',
      'flag-secret',
      'abcdefghijklmnop',
      'PRIVATE_REASONING_MUST_NOT_ESCAPE',
      'RAW_TOOL_OUTPUT_SECRET',
      'NESTED_RAW_OUTPUT_SECRET',
      'PRIVATE_OLD_FILE_CONTENT',
      'PRIVATE_NEW_FILE_CONTENT',
      'PRIVATE_DIFF_OUTPUT',
      'PRIVATE_DIFF',
      'PRIVATE_FILE_CONTENT',
      'PRIVATE_PREVIEW',
    ]) {
      assert(!serialized.includes(forbidden), `Forbidden reasoning/output/secret escaped: ${forbidden}`);
    }
    assert(serialized.includes('[REDACTED]'), 'Redaction preserves useful surrounding evidence');

    const registry = createDefaultRegistry(appDb, callbacks);
    assert(registry.get('opencode')?.displayName === 'OpenCode', 'Default registry includes OpenCode');
    await registry.disposeAll();
    await adapter.dispose();

    return {
      success: true,
      data: {
        passed: 1,
        failed: 0,
        tests: { opencode_provider_capture: 'OK' },
      },
    };
  } catch (error) {
    return {
      success: false,
      data: { passed: 0, failed: 1 },
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    appDb?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
