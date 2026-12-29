/**
 * Extractor test suite
 */

import {
  findProjectDirectories,
  findSessionFiles,
  findSubAgentFiles,
  parseJsonlFile,
  extractStructuredData,
  isClaudeCodeInstalled,
  getSessionDir,
} from '@singularity/extractor';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

export async function runExtractorTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // Test 1: isClaudeCodeInstalled
  try {
    const installed = isClaudeCodeInstalled();
    assert(typeof installed === 'boolean', 'isClaudeCodeInstalled returns boolean');
    tests['isClaudeCodeInstalled'] = 'OK';
    passed++;
  } catch (e) {
    tests['isClaudeCodeInstalled'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 2: findProjectDirectories
  try {
    const dirs = findProjectDirectories();
    assert(Array.isArray(dirs), 'findProjectDirectories returns array');
    tests['findProjectDirectories'] = `OK (${dirs.length} projects)`;
    passed++;
  } catch (e) {
    tests['findProjectDirectories'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 3: findSessionFiles
  try {
    const dirs = findProjectDirectories();
    if (dirs.length > 0) {
      const files = findSessionFiles(dirs[0]);
      assert(Array.isArray(files), 'findSessionFiles returns array');
      assert(files.every(f => f.endsWith('.jsonl')), 'All session files are .jsonl');
      tests['findSessionFiles'] = `OK (${files.length} sessions in first project)`;
    } else {
      tests['findSessionFiles'] = 'SKIP (no projects found)';
    }
    passed++;
  } catch (e) {
    tests['findSessionFiles'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 4: findSubAgentFiles
  try {
    const dirs = findProjectDirectories();
    let totalSubAgents = 0;
    for (const dir of dirs) {
      const sessions = findSessionFiles(dir);
      for (const session of sessions) {
        const sessionDir = getSessionDir(session);
        const subAgentFiles = findSubAgentFiles(sessionDir);
        totalSubAgents += subAgentFiles.length;
      }
    }
    tests['findSubAgentFiles'] = `OK (${totalSubAgents} sub-agent files found)`;
    passed++;
  } catch (e) {
    tests['findSubAgentFiles'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 5: parseJsonlFile
  try {
    const dirs = findProjectDirectories();
    if (dirs.length > 0) {
      const files = findSessionFiles(dirs[0]);
      if (files.length > 0) {
        const events = await parseJsonlFile(files[0]);
        assert(Array.isArray(events), 'parseJsonlFile returns array');
        assert(events.length > 0, 'parseJsonlFile returns events');
        assert(events[0].type !== undefined, 'Events have type field');
        tests['parseJsonlFile'] = `OK (${events.length} events)`;
      } else {
        tests['parseJsonlFile'] = 'SKIP (no session files)';
      }
    } else {
      tests['parseJsonlFile'] = 'SKIP (no projects)';
    }
    passed++;
  } catch (e) {
    tests['parseJsonlFile'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 6: extractStructuredData
  try {
    const toolUseContent = [
      { type: 'text', text: 'Let me edit that file.' },
      { type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: '/tmp/test.ts' } },
      { type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'echo hello' } },
      { type: 'tool_use', id: 'tu3', name: 'TaskCreate', input: { id: '1', subject: 'Test task' } },
      { type: 'thinking', thinking: 'I should test this' },
    ];
    const extracted = extractStructuredData(toolUseContent as never);
    assert(extracted.toolsUsed.length === 3, 'Extracted 3 tools');
    assert(extracted.filesChanged.length === 1, 'Extracted 1 file change');
    assert(extracted.commandsRun.length === 1, 'Extracted 1 command');
    assert(extracted.tasksCreated.length === 1, 'Extracted 1 task creation');
    assert(extracted.thinkingLogs.length === 1, 'Extracted 1 thinking log');
    tests['extractStructuredData'] = 'OK';
    passed++;
  } catch (e) {
    tests['extractStructuredData'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
