/**
 * Markdown parsing utilities for codex pages.
 *
 * Handles frontmatter extraction, wikilink parsing, heading extraction,
 * and page construction from raw markdown files.
 */

import matter from 'gray-matter';
import type { CodexPage, CodexFrontmatter } from './types';

/** Regex for wikilinks: [[target]] or [[target|alias]], excluding embeds ![[...]] */
const WIKILINK_RE = /(?<!!)\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;

/** Regex for markdown headings */
const HEADING_RE = /^#{1,6}\s+(.+)$/gm;

/**
 * Parse a raw markdown file into a CodexPage.
 *
 * @param id - Relative path from codex root (e.g., "entities/auth.md")
 * @param raw - Raw file content (with frontmatter)
 * @param mtime - File modification time in ms since epoch
 */
export function parsePage(id: string, raw: string, mtime: number): CodexPage {
  const { data, content } = matter(raw);
  const fm = data as Partial<CodexFrontmatter>;

  // Extract title: prefer frontmatter, fall back to first H1, then filename
  let title = fm.title ?? '';
  if (!title) {
    const h1Match = content.match(/^#\s+(.+)$/m);
    title = h1Match ? h1Match[1].trim() : id.replace(/\.md$/, '').split('/').pop() ?? id;
  }

  // Extract headings for search weighting
  const headings: string[] = [];
  let headingMatch;
  HEADING_RE.lastIndex = 0;
  while ((headingMatch = HEADING_RE.exec(content)) !== null) {
    headings.push(headingMatch[1].trim());
  }

  // Extract wikilinks
  const wikilinks: string[] = [];
  let wlMatch;
  WIKILINK_RE.lastIndex = 0;
  while ((wlMatch = WIKILINK_RE.exec(content)) !== null) {
    wikilinks.push(wlMatch[1].trim());
  }

  // Infer type from frontmatter or path
  const type: CodexFrontmatter['type'] = fm.type ?? inferTypeFromPath(id);

  return {
    id,
    title,
    type,
    tags: fm.tags ?? [],
    headings: headings.join(' '),
    body: content,
    mtime,
    wikilinks,
    related: fm.related ?? [],
    sessions: fm.sessions ?? [],
    created: fm.created ?? new Date(mtime).toISOString().split('T')[0],
    updated: fm.updated ?? new Date(mtime).toISOString().split('T')[0],
  };
}

/**
 * Infer the page type from its directory path.
 */
function inferTypeFromPath(id: string): CodexFrontmatter['type'] {
  if (id.startsWith('entities/')) return 'entity';
  if (id.startsWith('patterns/')) return 'pattern';
  if (id.startsWith('decisions/')) return 'decision';
  if (id.startsWith('sessions/')) return 'session';
  if (id.startsWith('synthesis/')) return 'synthesis';
  return 'entity'; // default
}

/**
 * Generate markdown content for a codex page from structured data.
 */
export function renderPage(page: Pick<CodexPage, 'title' | 'type' | 'tags' | 'sessions' | 'related'>, body: string): string {
  const now = new Date().toISOString().split('T')[0];
  // Always quote title — user messages can contain any YAML-special character
  const safeTitle = `"${page.title.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;


  const frontmatter = [
    '---',
    `title: ${safeTitle}`,
    `type: ${page.type}`,
    `created: "${now}"`,
    `updated: "${now}"`,
  ];

  if (page.sessions && page.sessions.length > 0) {
    frontmatter.push(`sessions: [${page.sessions.map(quoteYaml).join(', ')}]`);
  }
  if (page.tags && page.tags.length > 0) {
    frontmatter.push(`tags: [${page.tags.map(quoteYaml).join(', ')}]`);
  }
  if (page.related && page.related.length > 0) {
    frontmatter.push(`related: [${page.related.map(quoteYaml).join(', ')}]`);
  }

  frontmatter.push('---');
  frontmatter.push('');

  return frontmatter.join('\n') + body;
}

/** Quote a string for safe YAML inline list usage */
function quoteYaml(s: string): string {
  if (/[:#,\[\]{}'"&*!|>%@`\-]/.test(s) || s.trim() !== s || s === '') {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}
