#!/usr/bin/env npx tsx
/**
 * Codex Quality Evaluation — scores the codex search index without requiring Ollama.
 *
 * Runs a battery of diverse search queries against the codex and scores results on:
 *   - Relevance:  Does the top result match the query intent?
 *   - Coverage:   Are related pages found? (multiple hits)
 *   - Richness:   Average content length of matched pages (proxy for compilation quality)
 *
 * Computes aggregate metrics:
 *   - Precision@3:  Fraction of top-3 results that are plausibly relevant
 *   - Avg richness: Mean page content length across all results
 *   - Coverage:     Fraction of queries that return 3+ results
 *   - Hit rate:     Fraction of queries that return any result
 *
 * Prints a report card with letter grades.
 *
 * Usage:
 *   npx tsx packages/desktop-app/cli/codex-eval.ts
 *   npx tsx packages/desktop-app/cli/codex-eval.ts --codex-dir ~/.singularity/codex/all-sessions
 */

import * as os from 'os';
import * as path from 'path';
import { CodexEngine } from '@singularity/codex';
import type { CodexSearchResult, CodexPage } from '@singularity/codex';

// =============================================================================
// Configuration
// =============================================================================

const DEFAULT_CODEX_DIR = path.join(os.homedir(), '.singularity', 'codex', 'all-sessions');

/**
 * 20 diverse search queries spanning different categories.
 * Each has a description of expected results for relevance scoring.
 */
const EVAL_QUERIES: Array<{
  query: string;
  category: string;
  /** Keywords that a relevant result title or body should contain */
  relevanceKeywords: string[];
}> = [
  // Architecture & design
  { query: 'electron main process IPC', category: 'architecture', relevanceKeywords: ['electron', 'ipc', 'main'] },
  { query: 'RAG index builder hierarchical', category: 'architecture', relevanceKeywords: ['rag', 'index', 'builder', 'hierarchical'] },
  { query: 'SQLite database schema migration', category: 'architecture', relevanceKeywords: ['sqlite', 'database', 'schema', 'migration'] },
  { query: 'LLM supervision pipeline evaluation', category: 'architecture', relevanceKeywords: ['llm', 'supervision', 'pipeline', 'evaluation'] },

  // File operations
  { query: 'supervisor.ts', category: 'files', relevanceKeywords: ['supervisor'] },
  { query: 'package.json dependencies', category: 'files', relevanceKeywords: ['package', 'dependencies'] },
  { query: 'tsconfig compiler options', category: 'files', relevanceKeywords: ['tsconfig', 'compiler'] },

  // Common tasks
  { query: 'build error TypeScript compilation', category: 'errors', relevanceKeywords: ['build', 'error', 'typescript', 'compilation'] },
  { query: 'test failure assertion', category: 'errors', relevanceKeywords: ['test', 'failure', 'assertion'] },
  { query: 'pnpm install native module rebuild', category: 'errors', relevanceKeywords: ['pnpm', 'install', 'native', 'rebuild'] },

  // Features
  { query: 'safety gate command filtering', category: 'features', relevanceKeywords: ['safety', 'command', 'filter'] },
  { query: 'notification alert dismissed', category: 'features', relevanceKeywords: ['notification', 'alert'] },
  { query: 'session plan completion tracking', category: 'features', relevanceKeywords: ['session', 'plan', 'completion'] },
  { query: 'codex knowledge base wiki', category: 'features', relevanceKeywords: ['codex', 'knowledge', 'wiki'] },

  // Tools & workflow
  { query: 'git commit build deploy', category: 'workflow', relevanceKeywords: ['git', 'commit', 'build', 'deploy'] },
  { query: 'React component state management', category: 'workflow', relevanceKeywords: ['react', 'component', 'state'] },
  { query: 'CSS styling design tokens', category: 'workflow', relevanceKeywords: ['css', 'styling', 'design', 'tokens'] },

  // Debugging
  { query: 'memory leak performance profiling', category: 'debugging', relevanceKeywords: ['memory', 'leak', 'performance'] },
  { query: 'process spawn child exit code', category: 'debugging', relevanceKeywords: ['process', 'spawn', 'exit'] },
  { query: 'JSON parse error malformed', category: 'debugging', relevanceKeywords: ['json', 'parse', 'error'] },
];

// =============================================================================
// Scoring functions
// =============================================================================

interface QueryScore {
  query: string;
  category: string;
  hitCount: number;
  /** Fraction of top-3 results with at least one relevance keyword match */
  precision3: number;
  /** Average content length of results (bytes) */
  avgRichness: number;
  /** Whether 3+ results were returned */
  hasCoverage: boolean;
  topResults: Array<{ title: string; score: number; type: string; contentLength: number; relevant: boolean }>;
}

/**
 * Score a single query result for relevance.
 * A result is "relevant" if its title or body contains any of the relevance keywords.
 */
function isRelevant(
  page: CodexPage | null,
  result: CodexSearchResult,
  keywords: string[],
): boolean {
  if (!page && !result.title) return false;
  const haystack = [
    result.title.toLowerCase(),
    (page?.body ?? '').toLowerCase(),
    (page?.headings ?? '').toLowerCase(),
    (result.tags ?? []).join(' ').toLowerCase(),
  ].join(' ');

  // A result is relevant if it matches at least one keyword
  return keywords.some((kw) => haystack.includes(kw.toLowerCase()));
}

/**
 * Run a single eval query and score the results.
 */
function scoreQuery(
  engine: CodexEngine,
  evalQuery: typeof EVAL_QUERIES[number],
): QueryScore {
  const results = engine.query(evalQuery.query, 10);

  const topResults: QueryScore['topResults'] = [];
  let relevantInTop3 = 0;
  let totalContentLength = 0;

  for (let i = 0; i < Math.min(results.length, 10); i++) {
    const r = results[i];
    const page = engine.readPage(r.id);
    const contentLength = page ? Buffer.byteLength(page.body, 'utf-8') : 0;
    const relevant = isRelevant(page, r, evalQuery.relevanceKeywords);

    if (i < 3 && relevant) relevantInTop3++;
    totalContentLength += contentLength;

    if (i < 5) {
      topResults.push({
        title: r.title,
        score: r.score,
        type: r.type,
        contentLength,
        relevant,
      });
    }
  }

  const top3Count = Math.min(results.length, 3);
  return {
    query: evalQuery.query,
    category: evalQuery.category,
    hitCount: results.length,
    precision3: top3Count > 0 ? relevantInTop3 / top3Count : 0,
    avgRichness: results.length > 0 ? totalContentLength / results.length : 0,
    hasCoverage: results.length >= 3,
    topResults,
  };
}

// =============================================================================
// Grading
// =============================================================================

interface GradeResult {
  metric: string;
  value: number;
  grade: string;
  description: string;
}

function letterGrade(value: number, thresholds: [number, string][]): string {
  for (const [threshold, grade] of thresholds) {
    if (value >= threshold) return grade;
  }
  return 'F';
}

function gradeMetrics(scores: QueryScore[]): GradeResult[] {
  const totalQueries = scores.length;

  // 1. Hit rate: fraction of queries with any result
  const hitRate = scores.filter((s) => s.hitCount > 0).length / totalQueries;

  // 2. Coverage: fraction of queries with 3+ results
  const coverageRate = scores.filter((s) => s.hasCoverage).length / totalQueries;

  // 3. Precision@3: average precision across queries that had results
  const queriesWithResults = scores.filter((s) => s.hitCount > 0);
  const avgPrecision3 = queriesWithResults.length > 0
    ? queriesWithResults.reduce((sum, s) => sum + s.precision3, 0) / queriesWithResults.length
    : 0;

  // 4. Average richness: mean content length across all results
  const totalRichness = scores.reduce((sum, s) => sum + s.avgRichness, 0);
  const avgRichness = totalQueries > 0 ? totalRichness / totalQueries : 0;

  const gradeThresholds: [number, string][] = [
    [0.9, 'A'],
    [0.75, 'B'],
    [0.6, 'C'],
    [0.4, 'D'],
    [0, 'F'],
  ];

  const richnessThresholds: [number, string][] = [
    [2000, 'A'],
    [1000, 'B'],
    [500, 'C'],
    [200, 'D'],
    [0, 'F'],
  ];

  return [
    {
      metric: 'Hit Rate',
      value: hitRate,
      grade: letterGrade(hitRate, gradeThresholds),
      description: `${(hitRate * 100).toFixed(0)}% of queries returned results (${scores.filter((s) => s.hitCount > 0).length}/${totalQueries})`,
    },
    {
      metric: 'Coverage',
      value: coverageRate,
      grade: letterGrade(coverageRate, gradeThresholds),
      description: `${(coverageRate * 100).toFixed(0)}% of queries returned 3+ results`,
    },
    {
      metric: 'Precision@3',
      value: avgPrecision3,
      grade: letterGrade(avgPrecision3, gradeThresholds),
      description: `${(avgPrecision3 * 100).toFixed(0)}% of top-3 results are relevant (keyword match)`,
    },
    {
      metric: 'Avg Richness',
      value: avgRichness,
      grade: letterGrade(avgRichness, richnessThresholds),
      description: `${Math.round(avgRichness)} bytes avg content per result`,
    },
  ];
}

function overallGrade(grades: GradeResult[]): string {
  const gradeValues: Record<string, number> = { 'A': 4, 'B': 3, 'C': 2, 'D': 1, 'F': 0 };
  const avg = grades.reduce((sum, g) => sum + (gradeValues[g.grade] ?? 0), 0) / grades.length;
  if (avg >= 3.5) return 'A';
  if (avg >= 2.5) return 'B';
  if (avg >= 1.5) return 'C';
  if (avg >= 0.5) return 'D';
  return 'F';
}

// =============================================================================
// Report
// =============================================================================

function printReport(scores: QueryScore[], grades: GradeResult[]): void {
  console.log('\n' + '='.repeat(72));
  console.log('  Codex Quality Evaluation Report');
  console.log('='.repeat(72));

  // Per-query results
  console.log('\n--- Query Results ---\n');

  const categories = [...new Set(scores.map((s) => s.category))];
  for (const cat of categories) {
    console.log(`  [${cat.toUpperCase()}]`);
    const catScores = scores.filter((s) => s.category === cat);
    for (const s of catScores) {
      const hitStr = s.hitCount > 0 ? `${s.hitCount} hits` : 'NO HITS';
      const precStr = s.hitCount > 0 ? `P@3=${(s.precision3 * 100).toFixed(0)}%` : '';
      const richStr = s.hitCount > 0 ? `${Math.round(s.avgRichness)}b avg` : '';
      console.log(`    "${s.query}"`);
      console.log(`      ${hitStr}  ${precStr}  ${richStr}`);

      // Show top 3 results
      for (const r of s.topResults.slice(0, 3)) {
        const relevantMark = r.relevant ? '+' : '-';
        console.log(`      [${relevantMark}] (${r.type}) ${r.title} — ${r.contentLength}b`);
      }
      console.log('');
    }
  }

  // Grade report card
  console.log('--- Report Card ---\n');
  for (const g of grades) {
    console.log(`  ${g.grade}  ${g.metric.padEnd(16)} ${g.description}`);
  }

  const overall = overallGrade(grades);
  console.log('');
  console.log(`  ${'='.repeat(50)}`);
  console.log(`  OVERALL GRADE: ${overall}`);
  console.log(`  ${'='.repeat(50)}`);

  // Summary stats
  const totalHits = scores.reduce((sum, s) => sum + s.hitCount, 0);
  const queriesWithHits = scores.filter((s) => s.hitCount > 0).length;
  console.log('');
  console.log(`  Queries:       ${scores.length}`);
  console.log(`  Total hits:    ${totalHits}`);
  console.log(`  Queries w/hits: ${queriesWithHits}/${scores.length}`);
  console.log(`  Avg hits/query: ${scores.length > 0 ? (totalHits / scores.length).toFixed(1) : 0}`);
  console.log('');
}

// =============================================================================
// Main
// =============================================================================

async function main(): Promise<void> {
  // Parse args
  const args = process.argv.slice(2);
  let codexDir = DEFAULT_CODEX_DIR;
  const dirIdx = args.indexOf('--codex-dir');
  if (dirIdx >= 0 && args[dirIdx + 1]) {
    codexDir = args[dirIdx + 1];
  }

  console.log('Codex Quality Evaluation');
  console.log(`Codex directory: ${codexDir}`);
  console.log(`Date: ${new Date().toISOString()}`);
  console.log(`Queries: ${EVAL_QUERIES.length}`);
  console.log('');

  // Initialize engine
  const engine = new CodexEngine({ codexDir });
  await engine.init();

  const stats = engine.getStats();
  console.log(`Codex pages: ${stats.totalPages}`);
  console.log(`  Entities:  ${stats.entityCount}`);
  console.log(`  Sessions:  ${stats.sessionCount}`);
  console.log(`  Patterns:  ${stats.patternCount}`);
  console.log(`  Decisions: ${stats.decisionCount}`);
  console.log(`  Synthesis: ${stats.synthesisCount}`);
  console.log(`  Size:      ${Math.round(stats.totalSizeBytes / 1024)}KB`);

  if (stats.totalPages === 0) {
    console.log('\nNo pages in the codex. Run the ingest pipeline first:');
    console.log('  npx tsx packages/desktop-app/cli/codex-pipeline.ts ingest');
    await engine.close();
    process.exit(1);
  }

  // Run all eval queries
  console.log('\nRunning evaluation queries...');
  const scores: QueryScore[] = [];
  for (const eq of EVAL_QUERIES) {
    const score = scoreQuery(engine, eq);
    scores.push(score);
  }

  // Grade
  const grades = gradeMetrics(scores);

  // Print report
  printReport(scores, grades);

  await engine.close();
}

main().catch((err) => {
  console.error('\nFatal error:', (err as Error).message);
  console.error((err as Error).stack);
  process.exit(1);
});
