/**
 * Test command - run test suites
 */

type TestResult = { success: boolean; data?: unknown; error?: string };

export async function runTest(type?: string): Promise<TestResult> {
  const results: Record<string, TestResult> = {};

  if (!type || type === 'extractor') {
    const { runExtractorTests } = await import('../tests/extractor.test');
    results.extractor = await runExtractorTests();
  }

  if (!type || type === 'db') {
    const { runDbTests } = await import('../tests/db.test');
    results.db = await runDbTests();
  }

  if (!type || type === 'monitor') {
    const { runMonitorTests } = await import('../tests/monitor.test');
    results.monitor = await runMonitorTests();
  }

  if (!type || type === 'rules') {
    const { runRulesTests } = await import('../tests/rules.test');
    results.rules = await runRulesTests();
  }

  if (!type || type === 'safety') {
    const { runSafetyTests } = await import('../tests/safety.test');
    results.safety = await runSafetyTests();
  }

  if (!type || type === 'supervisor') {
    const { runSupervisorTests } = await import('../tests/supervisor.test');
    results.supervisor = await runSupervisorTests();
  }

  if (!type || type === 'llm') {
    const { runLlmTests } = await import('../tests/llm.test');
    results.llm = await runLlmTests();
  }

  if (!type || type === 'ui') {
    const { runUiTests } = await import('../tests/ui.test');
    results.ui = await runUiTests();
  }

  if (!type || type === 'phase4') {
    const { runPhase4Tests } = await import('../tests/phase4.test');
    results.phase4 = await runPhase4Tests();
  }

  if (!type || type === 'rag') {
    const { runRagTests } = await import('../tests/rag.test');
    results.rag = await runRagTests();
  }

  if (!type || type === 'evaluator') {
    const { runEvaluatorTests } = await import('../tests/evaluator.test');
    results.evaluator = await runEvaluatorTests();
  }

  if (!type || type === 'summary-report') {
    const { runSummaryReportTests } = await import('../tests/summary-report.test');
    results['summary-report'] = await runSummaryReportTests();
  }

  if (!type || type === 'codex') {
    const { runCodexTests } = await import('../tests/codex.test');
    results.codex = await runCodexTests();
  }

  if (!type || type === 'codex-projector') {
    const { runCodexProjectorTests } = await import('../tests/codex-projector.test');
    results['codex-projector'] = await runCodexProjectorTests();
  }

  if (!type || type === 'codex-canonical-sync') {
    const { runCodexCanonicalSyncTests } = await import('../tests/codex-canonical-sync.test');
    results['codex-canonical-sync'] = await runCodexCanonicalSyncTests();
  }

  if (!type || type === 'opencode') {
    const { runOpenCodeTests } = await import('../tests/opencode.test');
    results.opencode = await runOpenCodeTests();
  }

  if (!type || type === 'multi-ide') {
    const { runMultiIdeTests } = await import('../tests/multi-ide.test');
    results['multi-ide'] = await runMultiIdeTests();
  }

  if (!type || type === 'e2e') {
    const { runE2eTests } = await import('../tests/e2e.test');
    results.e2e = await runE2eTests();
  }

  if (type && Object.keys(results).length === 0) {
    return { success: false, error: `Unknown test suite: ${type}` };
  }

  const passed = Object.values(results).filter(r => r.success).length;
  const failed = Object.values(results).filter(r => !r.success).length;
  const allPassed = failed === 0;

  return {
    success: allPassed,
    data: {
      passed,
      failed,
      results,
    },
    error: allPassed ? undefined : `${failed} test suite(s) failed`,
  };
}
