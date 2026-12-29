/**
 * Codex package test suite
 *
 * Integration tests for the @singularity/codex knowledge base engine.
 * Exercises parser, search, and engine code paths with real data —
 * no mocks, no stubs. Uses temp directories for engine tests.
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { parsePage, renderPage, CodexSearch, CodexEngine } from '@singularity/codex';
import type { CodexPage } from '@singularity/codex';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

/** Create a temp directory for engine tests */
function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-codex-test-'));
}

/** Recursively remove a directory */
function rmDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* ignore */ }
}

/** Helper: build a minimal CodexPage for search tests */
function makePage(overrides: Partial<CodexPage> & { id: string }): CodexPage {
  return {
    title: '',
    type: 'entity',
    tags: [],
    headings: '',
    body: '',
    mtime: Date.now(),
    wikilinks: [],
    related: [],
    sessions: [],
    created: '2026-04-01',
    updated: '2026-04-01',
    ...overrides,
  };
}

export async function runCodexTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // ============================================================
  // Parser tests
  // ============================================================

  // Test 1: parser_frontmatter
  try {
    const md = [
      '---',
      'title: Auth Middleware',
      'type: entity',
      'tags: [auth, security]',
      'sessions: [session-001, session-002]',
      'related: [entities/jwt.md]',
      'created: "2026-03-01"',
      'updated: "2026-03-15"',
      '---',
      '',
      '# Auth Middleware',
      '',
      'Handles JWT validation for all routes.',
    ].join('\n');

    const page = parsePage('entities/auth.md', md, 1000);
    assert(page.title === 'Auth Middleware', `Expected title 'Auth Middleware', got '${page.title}'`);
    assert(page.type === 'entity', `Expected type 'entity', got '${page.type}'`);
    assert(page.tags.length === 2, `Expected 2 tags, got ${page.tags.length}`);
    assert(page.tags.includes('auth'), `Tags should include 'auth'`);
    assert(page.tags.includes('security'), `Tags should include 'security'`);
    assert(page.sessions.length === 2, `Expected 2 sessions, got ${page.sessions.length}`);
    assert(page.sessions[0] === 'session-001', `First session should be 'session-001', got '${page.sessions[0]}'`);
    assert(page.related.length === 1, `Expected 1 related, got ${page.related.length}`);
    assert(page.related[0] === 'entities/jwt.md', `Related should be 'entities/jwt.md', got '${page.related[0]}'`);
    assert(page.created === '2026-03-01', `Expected created '2026-03-01', got '${page.created}'`);
    assert(page.updated === '2026-03-15', `Expected updated '2026-03-15', got '${page.updated}'`);
    assert(page.id === 'entities/auth.md', `Expected id 'entities/auth.md', got '${page.id}'`);

    tests['parser_frontmatter'] = 'OK';
    passed++;
  } catch (e) {
    tests['parser_frontmatter'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 2: parser_wikilinks
  try {
    const md = [
      '---',
      'title: Test Links',
      'type: entity',
      '---',
      '',
      'This links to [[Page One]] and also [[Page Two|alias text]].',
      '',
      'Here is an embed: ![[Embed Image]]',
      '',
      'And another link: [[Page Three]]',
    ].join('\n');

    const page = parsePage('entities/links.md', md, 1000);
    assert(page.wikilinks.length === 3, `Expected 3 wikilinks, got ${page.wikilinks.length}: [${page.wikilinks.join(', ')}]`);
    assert(page.wikilinks.includes('Page One'), `Wikilinks should include 'Page One'`);
    assert(page.wikilinks.includes('Page Two'), `Wikilinks should include 'Page Two' (target, not alias)`);
    assert(page.wikilinks.includes('Page Three'), `Wikilinks should include 'Page Three'`);
    assert(!page.wikilinks.includes('Embed Image'), `Wikilinks should NOT include embed '![[Embed Image]]'`);

    tests['parser_wikilinks'] = 'OK';
    passed++;
  } catch (e) {
    tests['parser_wikilinks'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 3: parser_headings
  try {
    const md = [
      '---',
      'title: Heading Test',
      'type: pattern',
      '---',
      '',
      '# Main Title',
      '',
      'Some body text.',
      '',
      '## Section One',
      '',
      'More text.',
      '',
      '### Subsection Alpha',
      '',
      'Details here.',
    ].join('\n');

    const page = parsePage('patterns/headings.md', md, 1000);
    assert(page.headings.includes('Main Title'), `Headings should include 'Main Title', got '${page.headings}'`);
    assert(page.headings.includes('Section One'), `Headings should include 'Section One'`);
    assert(page.headings.includes('Subsection Alpha'), `Headings should include 'Subsection Alpha'`);

    tests['parser_headings'] = 'OK';
    passed++;
  } catch (e) {
    tests['parser_headings'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 4: parser_title_fallback
  try {
    const md = [
      '---',
      'type: entity',
      '---',
      '',
      'Just some body text, no title in frontmatter and no H1 heading.',
    ].join('\n');

    const page = parsePage('entities/my-cool-feature.md', md, 1000);
    // No frontmatter title, no H1 — should fall back to filename without extension
    assert(page.title === 'my-cool-feature', `Expected title fallback to 'my-cool-feature', got '${page.title}'`);

    tests['parser_title_fallback'] = 'OK';
    passed++;
  } catch (e) {
    tests['parser_title_fallback'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 5: render_page
  try {
    const pageData = {
      title: 'Render Test',
      type: 'pattern' as const,
      tags: ['rendering', 'test'],
      sessions: ['sess-42'],
      related: ['entities/other.md'],
    };
    const body = '\n# Render Test\n\nThis is the body.\n';

    const output = renderPage(pageData, body);

    // Verify YAML frontmatter is present
    assert(output.startsWith('---\n'), 'Output should start with YAML frontmatter delimiter');
    assert(output.includes('title: "Render Test"'), `Output should contain quoted title`);
    assert(output.includes('type: pattern'), `Output should contain 'type: pattern'`);
    assert(output.includes('tags: [rendering, test]'), `Output should contain tags array`);
    assert(output.includes('sessions: ["sess-42"]') || output.includes('sessions: [sess-42]'), `Output should contain sessions array`);
    assert(output.includes('related: [entities/other.md]'), `Output should contain related array`);
    // Verify body follows frontmatter
    assert(output.includes('# Render Test'), 'Output should contain body content');
    assert(output.includes('This is the body.'), 'Output should contain body text');

    // Verify the rendered page can be round-tripped through the parser
    const reparsed = parsePage('patterns/render-test.md', output, Date.now());
    assert(reparsed.title === 'Render Test', `Round-trip title should be 'Render Test', got '${reparsed.title}'`);
    assert(reparsed.type === 'pattern', `Round-trip type should be 'pattern', got '${reparsed.type}'`);

    tests['render_page'] = 'OK';
    passed++;
  } catch (e) {
    tests['render_page'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // ============================================================
  // Search tests
  // ============================================================

  // Test 6: search_add_query
  try {
    const search = new CodexSearch();

    search.add(makePage({ id: 'e/1.md', title: 'Authentication Service', body: 'Handles user login and OAuth flows.' }));
    search.add(makePage({ id: 'e/2.md', title: 'Database Schema', body: 'Tables for users, sessions, tokens.' }));
    search.add(makePage({ id: 'e/3.md', title: 'Rate Limiter', body: 'Prevents abuse via token bucket algorithm.' }));
    search.add(makePage({ id: 'e/4.md', title: 'OAuth Provider', body: 'Integrates with GitHub and Google OAuth.' }));
    search.add(makePage({ id: 'e/5.md', title: 'Caching Layer', body: 'Redis-backed cache for session data.' }));

    // "OAuth" appears in docs 1 and 4
    const results = search.search('OAuth');
    assert(results.length >= 2, `Expected at least 2 results for 'OAuth', got ${results.length}`);
    const ids = results.map(r => r.id);
    assert(ids.includes('e/1.md'), `Results should include 'e/1.md' (has OAuth in body)`);
    assert(ids.includes('e/4.md'), `Results should include 'e/4.md' (has OAuth in title+body)`);

    tests['search_add_query'] = 'OK';
    passed++;
  } catch (e) {
    tests['search_add_query'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 7: search_field_weighting
  try {
    const search = new CodexSearch();

    // Doc A: term "middleware" in body only
    search.add(makePage({
      id: 'e/body-match.md',
      title: 'Request Pipeline',
      body: 'The middleware handles authentication and rate limiting.',
    }));
    // Doc B: term "middleware" in title (boosted 4x)
    search.add(makePage({
      id: 'e/title-match.md',
      title: 'Middleware Architecture',
      body: 'Describes the layered request processing system.',
    }));

    const results = search.search('middleware');
    assert(results.length === 2, `Expected 2 results, got ${results.length}`);
    assert(results[0].id === 'e/title-match.md', `Title match should rank first, got '${results[0].id}'`);
    assert(results[0].score > results[1].score, `Title match score (${results[0].score}) should be higher than body match (${results[1].score})`);

    tests['search_field_weighting'] = 'OK';
    passed++;
  } catch (e) {
    tests['search_field_weighting'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 8: search_serialize_deserialize
  try {
    const original = new CodexSearch();
    original.add(makePage({ id: 'e/alpha.md', title: 'Alpha Module', body: 'First component.' }));
    original.add(makePage({ id: 'e/beta.md', title: 'Beta Module', body: 'Second component.' }));
    original.add(makePage({ id: 'e/gamma.md', title: 'Gamma Module', body: 'Third component.' }));

    // Serialize and deserialize
    const json = original.serialize();
    assert(typeof json === 'string', 'Serialized output should be a string');
    assert(json.length > 0, 'Serialized output should not be empty');

    const restored = CodexSearch.deserialize(json);
    assert(restored.size === 3, `Restored index should have 3 docs, got ${restored.size}`);

    // Search should work identically
    const originalResults = original.search('Alpha');
    const restoredResults = restored.search('Alpha');
    assert(restoredResults.length > 0, 'Restored search should find results');
    assert(restoredResults[0].id === originalResults[0].id, `Restored result should match original: '${restoredResults[0].id}' vs '${originalResults[0].id}'`);

    tests['search_serialize_deserialize'] = 'OK';
    passed++;
  } catch (e) {
    tests['search_serialize_deserialize'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 9: search_remove
  try {
    const search = new CodexSearch();
    search.add(makePage({ id: 'e/keep1.md', title: 'Keep One', body: 'Zebra crossing pattern.' }));
    search.add(makePage({ id: 'e/remove.md', title: 'Remove Me', body: 'Unique xylophone reference.' }));
    search.add(makePage({ id: 'e/keep2.md', title: 'Keep Two', body: 'Another zebra mention.' }));

    // Verify it exists before removal
    const before = search.search('xylophone');
    assert(before.length === 1, `Should find 'xylophone' before removal, got ${before.length}`);
    assert(before[0].id === 'e/remove.md', `Xylophone result should be 'e/remove.md'`);

    // Remove the document
    search.remove('e/remove.md');

    // Search should no longer find it
    const after = search.search('xylophone');
    assert(after.length === 0, `Should NOT find 'xylophone' after removal, got ${after.length}`);

    // Other docs should still be findable
    const zebras = search.search('zebra');
    assert(zebras.length === 2, `Should still find 2 zebra docs, got ${zebras.length}`);

    tests['search_remove'] = 'OK';
    passed++;
  } catch (e) {
    tests['search_remove'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // ============================================================
  // Engine tests (use temp directories)
  // ============================================================

  // Test 10: engine_init_scan
  let engineDir = '';
  try {
    engineDir = makeTmpDir();

    // Create entities/ and patterns/ subdirectories with markdown files
    const entitiesDir = path.join(engineDir, 'entities');
    const patternsDir = path.join(engineDir, 'patterns');
    fs.mkdirSync(entitiesDir, { recursive: true });
    fs.mkdirSync(patternsDir, { recursive: true });

    fs.writeFileSync(path.join(entitiesDir, 'auth.md'), [
      '---',
      'title: Auth Service',
      'type: entity',
      'tags: [auth]',
      '---',
      '',
      '# Auth Service',
      '',
      'Handles authentication.',
    ].join('\n'));

    fs.writeFileSync(path.join(entitiesDir, 'database.md'), [
      '---',
      'title: Database Layer',
      'type: entity',
      'tags: [db, storage]',
      '---',
      '',
      '# Database Layer',
      '',
      'SQLite persistence.',
    ].join('\n'));

    fs.writeFileSync(path.join(patternsDir, 'retry.md'), [
      '---',
      'title: Retry Pattern',
      'type: pattern',
      'tags: [resilience]',
      '---',
      '',
      '# Retry Pattern',
      '',
      'Exponential backoff for flaky operations.',
    ].join('\n'));

    const engine = new CodexEngine({ codexDir: engineDir, watch: false });
    await engine.init();

    const pages = engine.listPages();
    assert(pages.length === 3, `Expected 3 pages from scan, got ${pages.length}`);

    const stats = engine.getStats();
    assert(stats.totalPages === 3, `Stats totalPages should be 3, got ${stats.totalPages}`);
    assert(stats.entityCount === 2, `Stats entityCount should be 2, got ${stats.entityCount}`);
    assert(stats.patternCount === 1, `Stats patternCount should be 1, got ${stats.patternCount}`);

    // Verify individual pages are readable
    const auth = engine.readPage('entities/auth.md');
    assert(auth !== null, 'Should be able to read auth page');
    assert(auth!.title === 'Auth Service', `Auth title should be 'Auth Service', got '${auth!.title}'`);

    await engine.close();

    tests['engine_init_scan'] = 'OK';
    passed++;
  } catch (e) {
    tests['engine_init_scan'] = `FAIL: ${(e as Error).message}`;
    failed++;
  } finally {
    if (engineDir) rmDir(engineDir);
  }

  // Test 11: engine_search
  try {
    engineDir = makeTmpDir();

    const entitiesDir = path.join(engineDir, 'entities');
    fs.mkdirSync(entitiesDir, { recursive: true });

    fs.writeFileSync(path.join(entitiesDir, 'cache.md'), [
      '---',
      'title: Caching Layer',
      'type: entity',
      '---',
      '',
      'Redis-backed memoization for expensive queries.',
    ].join('\n'));

    fs.writeFileSync(path.join(entitiesDir, 'queue.md'), [
      '---',
      'title: Job Queue',
      'type: entity',
      '---',
      '',
      'Background job processing with priorities.',
    ].join('\n'));

    const engine = new CodexEngine({ codexDir: engineDir, watch: false });
    await engine.init();

    const results = engine.query('Redis');
    assert(results.length >= 1, `Should find at least 1 result for 'Redis', got ${results.length}`);
    assert(results[0].id === 'entities/cache.md', `Top result should be cache page, got '${results[0].id}'`);

    // Negative search — term not in any doc
    const noResults = engine.query('xyznonexistent');
    assert(noResults.length === 0, `Should find 0 results for nonsense term, got ${noResults.length}`);

    await engine.close();

    tests['engine_search'] = 'OK';
    passed++;
  } catch (e) {
    tests['engine_search'] = `FAIL: ${(e as Error).message}`;
    failed++;
  } finally {
    if (engineDir) rmDir(engineDir);
  }

  // Test 12: engine_write_page
  try {
    engineDir = makeTmpDir();

    const engine = new CodexEngine({ codexDir: engineDir, watch: false });
    await engine.init();

    // Initially empty
    assert(engine.listPages().length === 0, 'Should start with 0 pages');

    // Write a new page
    engine.writePage('entities/new-service.md', {
      title: 'New Service',
      type: 'entity',
      tags: ['api', 'new'],
      sessions: ['sess-100'],
      related: [],
    }, '\n# New Service\n\nA freshly created service.\n');

    // Verify file on disk
    const filePath = path.join(engineDir, 'entities', 'new-service.md');
    assert(fs.existsSync(filePath), 'Written file should exist on disk');
    const content = fs.readFileSync(filePath, 'utf-8');
    assert(content.includes('title: "New Service"'), 'File on disk should contain title');

    // Verify page appears in listPages
    const pages = engine.listPages();
    assert(pages.length === 1, `Should have 1 page after write, got ${pages.length}`);
    assert(pages[0].title === 'New Service', `Page title should be 'New Service', got '${pages[0].title}'`);

    // Verify search finds the new page
    const results = engine.query('freshly created');
    assert(results.length >= 1, `Search should find the new page, got ${results.length} results`);
    assert(results[0].id === 'entities/new-service.md', `Search result should be the new page`);

    await engine.close();

    tests['engine_write_page'] = 'OK';
    passed++;
  } catch (e) {
    tests['engine_write_page'] = `FAIL: ${(e as Error).message}`;
    failed++;
  } finally {
    if (engineDir) rmDir(engineDir);
  }

  // Test 13: engine_backlinks
  try {
    engineDir = makeTmpDir();

    const engine = new CodexEngine({ codexDir: engineDir, watch: false });
    await engine.init();

    // Page A links to B via [[b]]
    engine.writePage('entities/a.md', {
      title: 'Page A',
      type: 'entity',
      tags: [],
      sessions: [],
      related: [],
    }, '\n# Page A\n\nThis references [[b]] for details.\n');

    // Page B — the target
    engine.writePage('entities/b.md', {
      title: 'Page B',
      type: 'entity',
      tags: [],
      sessions: [],
      related: [],
    }, '\n# Page B\n\nThe target page.\n');

    // Page C also links to B
    engine.writePage('entities/c.md', {
      title: 'Page C',
      type: 'entity',
      tags: [],
      sessions: [],
      related: [],
    }, '\n# Page C\n\nAlso references [[b]] here.\n');

    const backlinks = engine.getBacklinks('entities/b.md');
    assert(backlinks.length === 2, `Expected 2 backlinks to b.md, got ${backlinks.length}: [${backlinks.join(', ')}]`);
    assert(backlinks.includes('entities/a.md'), `Backlinks should include 'entities/a.md'`);
    assert(backlinks.includes('entities/c.md'), `Backlinks should include 'entities/c.md'`);

    // Page B should NOT be in its own backlinks
    assert(!backlinks.includes('entities/b.md'), `Page should not backlink to itself`);

    await engine.close();

    tests['engine_backlinks'] = 'OK';
    passed++;
  } catch (e) {
    tests['engine_backlinks'] = `FAIL: ${(e as Error).message}`;
    failed++;
  } finally {
    if (engineDir) rmDir(engineDir);
  }

  // Test 14: engine_index_persistence
  try {
    engineDir = makeTmpDir();

    // First engine: write a page, close (persists index)
    const engine1 = new CodexEngine({ codexDir: engineDir, watch: false });
    await engine1.init();

    engine1.writePage('entities/persisted.md', {
      title: 'Persisted Page',
      type: 'entity',
      tags: ['persistence'],
      sessions: [],
      related: [],
    }, '\n# Persisted Page\n\nThis should survive engine restart.\n');

    await engine1.close();

    // Verify index files were written
    const indexPath = path.join(engineDir, 'codex-search-index.json');
    const metaPath = path.join(engineDir, 'codex-index-meta.json');
    assert(fs.existsSync(indexPath), 'Search index file should exist after close');
    assert(fs.existsSync(metaPath), 'Index meta file should exist after close');

    // Second engine: loads from persisted index
    const engine2 = new CodexEngine({ codexDir: engineDir, watch: false });
    await engine2.init();

    // Verify page is accessible
    const pages = engine2.listPages();
    assert(pages.length === 1, `Second engine should have 1 page, got ${pages.length}`);
    assert(pages[0].title === 'Persisted Page', `Page title should survive restart, got '${pages[0].title}'`);

    // Verify search works on the restored index
    const results = engine2.query('Persisted');
    assert(results.length >= 1, `Search should work on restored index, got ${results.length} results`);
    assert(results[0].id === 'entities/persisted.md', `Search should find the persisted page`);

    await engine2.close();

    tests['engine_index_persistence'] = 'OK';
    passed++;
  } catch (e) {
    tests['engine_index_persistence'] = `FAIL: ${(e as Error).message}`;
    failed++;
  } finally {
    if (engineDir) rmDir(engineDir);
  }

  // Test 15: engine_delete_page
  try {
    engineDir = makeTmpDir();

    const engine = new CodexEngine({ codexDir: engineDir, watch: false });
    await engine.init();

    // Write a page
    engine.writePage('entities/doomed.md', {
      title: 'Doomed Page',
      type: 'entity',
      tags: ['temporary'],
      sessions: [],
      related: [],
    }, '\n# Doomed Page\n\nThis page will be deleted.\n');

    // Verify it exists
    const before = engine.listPages();
    assert(before.length === 1, `Should have 1 page before delete, got ${before.length}`);
    const filePath = path.join(engineDir, 'entities', 'doomed.md');
    assert(fs.existsSync(filePath), 'File should exist on disk before delete');

    // Delete
    engine.deletePage('entities/doomed.md');

    // Verify gone from listing
    const after = engine.listPages();
    assert(after.length === 0, `Should have 0 pages after delete, got ${after.length}`);

    // Verify gone from disk
    assert(!fs.existsSync(filePath), 'File should be removed from disk after delete');

    // Verify gone from search
    const results = engine.query('Doomed');
    assert(results.length === 0, `Search should return 0 results after delete, got ${results.length}`);

    await engine.close();

    tests['engine_delete_page'] = 'OK';
    passed++;
  } catch (e) {
    tests['engine_delete_page'] = `FAIL: ${(e as Error).message}`;
    failed++;
  } finally {
    if (engineDir) rmDir(engineDir);
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
