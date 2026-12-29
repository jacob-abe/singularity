/**
 * Rules Engine test suite
 *
 * Tests the markdown rule parser and the RuleEngine for loading, toggling,
 * pattern evaluation, and context-aware rule selection. All tests use
 * inline markdown strings -- no external fixtures required.
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { parseMarkdownRules, RuleEngine } from '@singularity/rules';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

export async function runRulesTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // Test 1: parse_markdown_basic
  try {
    const testMd = [
      '# Code Quality',
      '- Always run tests before committing',
      '- Never leave debug logs',
      '',
      '# Workflow',
      '- Follow the master workflow',
    ].join('\n');

    const rules = parseMarkdownRules(testMd, 'test.md');
    assert(rules.length === 3, `Expected 3 rules, got ${rules.length}`);
    assert(rules[0].sourceFile === 'test.md', 'Source file should be test.md');
    assert(typeof rules[0].id === 'string' && rules[0].id.startsWith('rule-'), 'Rule ID should start with rule-');
    assert(typeof rules[0].name === 'string' && rules[0].name.length > 0, 'Rule name should be non-empty');
    assert(typeof rules[0].category === 'string', 'Rule should have a category');
    assert(rules[0].enabled === true, 'Rules should be enabled by default');
    assert(typeof rules[0].detectionMethod === 'string', 'Rule should have a detectionMethod');

    tests['parse_markdown_basic'] = 'OK';
    passed++;
  } catch (e) {
    tests['parse_markdown_basic'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 2: parse_codex_format
  try {
    const codexMd = [
      '## Rule: Verify before pushing',
      '- **Category**: quality',
      '- **Detection**: heuristic',
      '- **Pattern**: git push',
      '- Always run the test suite before pushing changes',
      '',
      '## Rule: Follow architecture patterns',
      '- **Category**: architecture',
      '- **Detection**: llm',
      '- Keep components in the correct layer',
    ].join('\n');

    const rules = parseMarkdownRules(codexMd, 'codex.md');
    assert(rules.length === 2, `Expected 2 codex rules, got ${rules.length}`);

    const first = rules[0];
    assert(first.name === 'Verify before pushing', `Expected name 'Verify before pushing', got '${first.name}'`);
    assert(first.category === 'quality', `Expected category 'quality', got '${first.category}'`);
    assert(first.detectionMethod === 'heuristic', `Expected detection 'heuristic', got '${first.detectionMethod}'`);
    assert(first.pattern === 'git push', `Expected pattern 'git push', got '${first.pattern}'`);

    const second = rules[1];
    assert(second.category === 'architecture', `Expected category 'architecture', got '${second.category}'`);
    assert(second.detectionMethod === 'llm', `Expected detection 'llm', got '${second.detectionMethod}'`);

    tests['parse_codex_format'] = 'OK';
    passed++;
  } catch (e) {
    tests['parse_codex_format'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 3: infer_category
  try {
    const categoryTestMd = [
      '# Code Quality',
      '- Rule under code quality',
      '',
      '# Workflow',
      '- Rule under workflow',
      '',
      '# Architecture',
      '- Rule under architecture',
      '',
      '# Testing Guidelines',
      '- Rule under testing',
      '',
      '# Behavioral',
      '- Rule under behavioral',
      '',
      '# Random Custom Header',
      '- Rule under custom header',
    ].join('\n');

    const rules = parseMarkdownRules(categoryTestMd, 'categories.md');
    assert(rules.length === 6, `Expected 6 rules, got ${rules.length}`);
    assert(rules[0].category === 'quality', `Code Quality -> quality, got '${rules[0].category}'`);
    assert(rules[1].category === 'workflow', `Workflow -> workflow, got '${rules[1].category}'`);
    assert(rules[2].category === 'architecture', `Architecture -> architecture, got '${rules[2].category}'`);
    assert(rules[3].category === 'quality', `Testing Guidelines -> quality, got '${rules[3].category}'`);
    assert(rules[4].category === 'behavioral', `Behavioral -> behavioral, got '${rules[4].category}'`);
    assert(rules[5].category === 'random custom header', `Custom header should pass through normalized, got '${rules[5].category}'`);

    tests['infer_category'] = 'OK';
    passed++;
  } catch (e) {
    tests['infer_category'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 4: infer_detection_method
  try {
    const detectionMd = [
      '# Rules',
      '- Always run tests before committing',
      '- Never leave console.log in production',
      '- Must review PRs before merging',
      '- Pattern: `console\\.log`',
      '- Consider using dependency injection for services',
    ].join('\n');

    const rules = parseMarkdownRules(detectionMd, 'detection.md');
    assert(rules.length === 5, `Expected 5 rules, got ${rules.length}`);

    // "Always" -> heuristic
    assert(rules[0].detectionMethod === 'heuristic', `'Always...' should be heuristic, got '${rules[0].detectionMethod}'`);
    // "Never" -> heuristic
    assert(rules[1].detectionMethod === 'heuristic', `'Never...' should be heuristic, got '${rules[1].detectionMethod}'`);
    // "Must" -> heuristic
    assert(rules[2].detectionMethod === 'heuristic', `'Must...' should be heuristic, got '${rules[2].detectionMethod}'`);
    // "Pattern:" -> pattern
    assert(rules[3].detectionMethod === 'pattern', `'Pattern:...' should be pattern, got '${rules[3].detectionMethod}'`);
    // No keywords -> llm
    assert(rules[4].detectionMethod === 'llm', `Generic text should be llm, got '${rules[4].detectionMethod}'`);

    tests['infer_detection_method'] = 'OK';
    passed++;
  } catch (e) {
    tests['infer_detection_method'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 5: rule_engine_load
  try {
    const tmpFile = path.join(os.tmpdir(), `singularity-rules-test-${Date.now()}.md`);
    const mdContent = [
      '# Quality',
      '- Always write tests',
      '- Never commit broken code',
      '',
      '# Workflow',
      '- Follow the review process',
    ].join('\n');

    fs.writeFileSync(tmpFile, mdContent, 'utf-8');

    try {
      const engine = new RuleEngine();
      const loaded = await engine.loadFromMarkdown(tmpFile);
      assert(loaded.length === 3, `Expected 3 loaded rules, got ${loaded.length}`);

      const allRules = engine.getAllRules();
      assert(allRules.length === 3, `Expected 3 total rules, got ${allRules.length}`);

      const activeRules = engine.getActiveRules();
      assert(activeRules.length === 3, `Expected 3 active rules, got ${activeRules.length}`);

      tests['rule_engine_load'] = 'OK';
      passed++;
    } finally {
      try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    }
  } catch (e) {
    tests['rule_engine_load'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 6: rule_engine_toggle
  try {
    const tmpFile = path.join(os.tmpdir(), `singularity-rules-toggle-${Date.now()}.md`);
    const mdContent = [
      '# Quality',
      '- Always write tests',
      '- Never commit broken code',
    ].join('\n');

    fs.writeFileSync(tmpFile, mdContent, 'utf-8');

    try {
      const engine = new RuleEngine();
      const loaded = await engine.loadFromMarkdown(tmpFile);
      assert(loaded.length === 2, `Expected 2 rules, got ${loaded.length}`);

      // Disable the first rule
      const ruleId = loaded[0].id;
      engine.toggleRule(ruleId, false);

      const active = engine.getActiveRules();
      assert(active.length === 1, `Expected 1 active rule after toggle, got ${active.length}`);
      assert(active[0].id !== ruleId, 'Toggled rule should not be in active list');

      const all = engine.getAllRules();
      assert(all.length === 2, `Total rules should still be 2, got ${all.length}`);

      // Re-enable
      engine.toggleRule(ruleId, true);
      const reactivated = engine.getActiveRules();
      assert(reactivated.length === 2, `Expected 2 active rules after re-toggle, got ${reactivated.length}`);

      tests['rule_engine_toggle'] = 'OK';
      passed++;
    } finally {
      try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    }
  } catch (e) {
    tests['rule_engine_toggle'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 7: evaluate_pattern
  try {
    const engine = new RuleEngine();

    // Substring match (case-insensitive)
    assert(engine.evaluatePattern('There is a console.log here', 'console.log') === true, 'Substring match should work');
    assert(engine.evaluatePattern('There is a CONSOLE.LOG here', 'console.log') === true, 'Substring match should be case-insensitive');
    assert(engine.evaluatePattern('No match here', 'console.log') === false, 'Non-matching substring should return false');

    // Regex match
    assert(engine.evaluatePattern('console.log("test")', '/console\\.log/') === true, 'Regex match should work');
    assert(engine.evaluatePattern('Console.Log("test")', '/console\\.log/i') === true, 'Regex match with i flag should be case-insensitive');
    assert(engine.evaluatePattern('consolexlog("test")', '/console\\.log/') === false, 'Regex dot should be literal');

    tests['evaluate_pattern'] = 'OK';
    passed++;
  } catch (e) {
    tests['evaluate_pattern'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 8: context_filtering
  try {
    const tmpFile = path.join(os.tmpdir(), `singularity-rules-ctx-${Date.now()}.md`);
    const mdContent = [
      '# Code Quality',
      '- Always run tests',
      '',
      '# Workflow',
      '- Follow review process',
      '',
      '# Architecture',
      '- Keep modules decoupled',
      '',
      '# Behavioral',
      '- Be respectful in comments',
    ].join('\n');

    fs.writeFileSync(tmpFile, mdContent, 'utf-8');

    try {
      const engine = new RuleEngine();
      await engine.loadFromMarkdown(tmpFile);

      // Editing a test file should return quality + behavioral rules
      const testFileRules = engine.getRulesForContext({ fileBeingEdited: 'src/api.test.ts' });
      const testCategories = new Set(testFileRules.map(r => r.category));
      assert(testCategories.has('quality'), 'Test file context should include quality rules');
      assert(testCategories.has('behavioral'), 'Test file context should include behavioral rules');

      // Planning phase should return workflow + behavioral rules
      const planRules = engine.getRulesForContext({ currentPhase: 'planning' });
      const planCategories = new Set(planRules.map(r => r.category));
      assert(planCategories.has('workflow'), 'Planning phase should include workflow rules');
      assert(planCategories.has('behavioral'), 'Planning phase should include behavioral rules');

      // No context should return all active rules
      const allRules = engine.getRulesForContext({});
      assert(allRules.length === 4, `No context should return all 4 rules, got ${allRules.length}`);

      tests['context_filtering'] = 'OK';
      passed++;
    } finally {
      try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    }
  } catch (e) {
    tests['context_filtering'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
