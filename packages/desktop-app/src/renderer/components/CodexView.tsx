import React, { useState, useEffect, useCallback, useRef } from 'react';

interface CodexPage {
  id: string;
  title: string;
  type: string;
  tags: string[];
  body: string;
  updated: string;
  sessions: string[];
}

interface CodexSearchResult {
  id: string;
  title: string;
  type: string;
  score: number;
  tags: string[];
}

interface CodexStats {
  totalPages: number;
  entityCount: number;
  patternCount: number;
  decisionCount: number;
  sessionCount: number;
  synthesisCount: number;
  totalSizeBytes: number;
  lastCompiled: string | null;
}

interface CodexProcessingProgress {
  processed: number;
  total: number;
  currentSession?: string;
  running: boolean;
}

interface CodexQueryResult {
  answer: string;
  sources: Array<{
    id: string;
    title: string;
    type: string;
  }>;
  error?: string;
}

const TYPE_ICONS: Record<string, string> = {
  entity: '\u25C6',    // diamond
  pattern: '\u25B2',   // triangle
  decision: '\u25CF',  // circle
  session: '\u25A0',   // square
  synthesis: '\u2726', // star
};

interface CodexViewProps {
  onClose: () => void;
}

/**
 * Render markdown text into React elements.
 * Handles headings, lists, code blocks, bold, inline code, and paragraphs.
 */
function renderMarkdown(text: string): React.ReactNode[] {
  const lines = text.split('\n');
  const elements: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Code blocks
    if (line.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing ```
      elements.push(
        <pre key={key++} className="codex-view__code-block">
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    // Headings
    if (line.startsWith('### ')) {
      elements.push(<h3 key={key++}>{renderInline(line.slice(4))}</h3>);
      i++;
      continue;
    }
    if (line.startsWith('## ')) {
      elements.push(<h2 key={key++}>{renderInline(line.slice(3))}</h2>);
      i++;
      continue;
    }
    if (line.startsWith('# ')) {
      elements.push(<h1 key={key++}>{renderInline(line.slice(2))}</h1>);
      i++;
      continue;
    }

    // List items
    if (line.startsWith('- ')) {
      elements.push(<li key={key++}>{renderInline(line.slice(2))}</li>);
      i++;
      continue;
    }

    // Blank lines
    if (line.trim() === '') {
      i++;
      continue;
    }

    // Regular paragraph
    elements.push(<p key={key++}>{renderInline(line)}</p>);
    i++;
  }

  return elements;
}

/**
 * Render inline markdown: **bold**, `code`, and plain text.
 */
function renderInline(text: string): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let remaining = text;
  let key = 0;

  while (remaining.length > 0) {
    // Bold
    const boldMatch = remaining.match(/\*\*(.+?)\*\*/);
    // Inline code
    const codeMatch = remaining.match(/`([^`]+)`/);

    // Find the earliest match
    let earliest: { index: number; length: number; node: React.ReactNode; type: string } | null = null;

    if (boldMatch && boldMatch.index !== undefined) {
      const idx = boldMatch.index;
      if (!earliest || idx < earliest.index) {
        earliest = {
          index: idx,
          length: boldMatch[0].length,
          node: <strong key={`b${key++}`}>{boldMatch[1]}</strong>,
          type: 'bold',
        };
      }
    }

    if (codeMatch && codeMatch.index !== undefined) {
      const idx = codeMatch.index;
      if (!earliest || idx < earliest.index) {
        earliest = {
          index: idx,
          length: codeMatch[0].length,
          node: <code key={`c${key++}`} className="codex-view__inline-code">{codeMatch[1]}</code>,
          type: 'code',
        };
      }
    }

    if (earliest) {
      // Add text before the match
      if (earliest.index > 0) {
        parts.push(remaining.slice(0, earliest.index));
      }
      parts.push(earliest.node);
      remaining = remaining.slice(earliest.index + earliest.length);
    } else {
      parts.push(remaining);
      break;
    }
  }

  return parts.length === 1 ? parts[0] : <>{parts}</>;
}

export function CodexView({ onClose }: CodexViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<CodexSearchResult[] | null>(null);
  const [pages, setPages] = useState<CodexPage[]>([]);
  const [selectedPage, setSelectedPage] = useState<CodexPage | null>(null);
  const [stats, setStats] = useState<CodexStats | null>(null);
  const [progress, setProgress] = useState<CodexProcessingProgress | null>(null);
  const [loading, setLoading] = useState(false);

  // Chat state
  const [chatQuestion, setChatQuestion] = useState('');
  const [chatAnswer, setChatAnswer] = useState<CodexQueryResult | null>(null);
  const [chatLoading, setChatLoading] = useState(false);
  const chatInputRef = useRef<HTMLInputElement>(null);

  // Load stats, pages, and processing progress on mount
  useEffect(() => {
    loadStats();
    loadPages();
    loadProgress();
    // Poll progress while running
    const interval = setInterval(loadProgress, 5000);
    return () => clearInterval(interval);
  }, []);

  const loadStats = useCallback(async () => {
    try {
      const s = await window.singularity.codex.getStats() as CodexStats;
      setStats(s);
    } catch { /* codex may not exist yet */ }
  }, []);

  const loadPages = useCallback(async () => {
    try {
      const p = await window.singularity.codex.listPages() as CodexPage[];
      setPages(p.sort((a, b) => b.updated.localeCompare(a.updated)));
    } catch { /* codex may not exist yet */ }
  }, []);

  const loadProgress = useCallback(async () => {
    try {
      const p = await window.singularity.codex.getProcessingProgress();
      setProgress(p);
    } catch { /* ignore */ }
  }, []);

  const handleSearch = useCallback(async () => {
    if (!searchQuery.trim()) {
      setSearchResults(null);
      return;
    }
    setLoading(true);
    try {
      const results = await window.singularity.codex.search(searchQuery, 20) as CodexSearchResult[];
      setSearchResults(results);
    } catch {
      setSearchResults([]);
    }
    setLoading(false);
  }, [searchQuery]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') handleSearch();
    },
    [handleSearch],
  );

  const handleSelectPage = useCallback(async (pageId: string) => {
    try {
      const page = await window.singularity.codex.readPage(pageId) as CodexPage;
      setSelectedPage(page);
    } catch { /* ignore */ }
  }, []);

  const handleClearSearch = useCallback(() => {
    setSearchQuery('');
    setSearchResults(null);
    setSelectedPage(null);
  }, []);

  const handleBack = useCallback(() => {
    setSelectedPage(null);
  }, []);

  // Chat handlers
  const handleAskQuestion = useCallback(async () => {
    const question = chatQuestion.trim();
    if (!question) return;

    setChatLoading(true);
    setChatAnswer(null);

    try {
      const result = await window.singularity.codex.query(question) as CodexQueryResult;
      setChatAnswer(result);
    } catch (err) {
      setChatAnswer({
        answer: '',
        sources: [],
        error: `Query failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    setChatLoading(false);
  }, [chatQuestion]);

  const handleChatKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleAskQuestion();
      }
    },
    [handleAskQuestion],
  );

  const handleClearChat = useCallback(() => {
    setChatQuestion('');
    setChatAnswer(null);
  }, []);

  // Page reader view
  if (selectedPage) {
    return (
      <div className="codex-view">
        <div className="codex-view__header">
          <button className="btn btn-sm btn-secondary" onClick={handleBack}>
            Back
          </button>
          <span className="codex-view__page-type">
            {TYPE_ICONS[selectedPage.type] ?? ''} {selectedPage.type}
          </span>
          {selectedPage.tags.length > 0 && (
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              {selectedPage.tags.join(', ')}
            </span>
          )}
          <button
            className="btn btn-sm btn-secondary"
            onClick={onClose}
            style={{ marginLeft: 'auto' }}
          >
            Close
          </button>
        </div>
        <div className="codex-view__page-content">
          <h2>{selectedPage.title}</h2>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 12 }}>
            Updated: {selectedPage.updated} | Sessions: {selectedPage.sessions.length}
          </div>
          <div className="codex-view__markdown">
            {renderMarkdown(selectedPage.body)}
          </div>
        </div>
      </div>
    );
  }

  const displayList = searchResults ?? pages.slice(0, 50);

  return (
    <div className="codex-view">
      {/* Header with title and close */}
      <div className="codex-view__header">
        <h2 className="codex-view__title">Codex</h2>
        <span style={{ fontSize: 12, color: 'var(--text-muted)', marginLeft: 8 }}>
          Knowledge compiled across all sessions
        </span>
        <button
          className="btn btn-sm btn-secondary"
          onClick={onClose}
          style={{ marginLeft: 'auto' }}
        >
          Close
        </button>
      </div>

      {/* Processing progress banner */}
      {progress && progress.running && (
        <div className="codex-view__progress">
          Compiling: {progress.processed}/{progress.total} sessions
          {progress.currentSession && ` — ${progress.currentSession}`}
        </div>
      )}

      {/* Search bar */}
      <div className="codex-view__search">
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search knowledge base..."
          className="codex-view__search-input"
        />
        <button className="btn btn-sm btn-primary" onClick={handleSearch}>
          Search
        </button>
        {searchResults && (
          <button className="btn btn-sm btn-secondary" onClick={handleClearSearch}>
            Clear
          </button>
        )}
      </div>

      {/* Chat / Query section */}
      <div className="codex-view__chat">
        <div className="codex-view__chat-input-row">
          <input
            ref={chatInputRef}
            type="text"
            value={chatQuestion}
            onChange={(e) => setChatQuestion(e.target.value)}
            onKeyDown={handleChatKeyDown}
            placeholder="Ask a question about your sessions..."
            className="codex-view__search-input"
            disabled={chatLoading}
          />
          <button
            className="btn btn-sm btn-primary"
            onClick={handleAskQuestion}
            disabled={chatLoading || !chatQuestion.trim()}
          >
            {chatLoading ? 'Thinking...' : 'Ask'}
          </button>
          {chatAnswer && (
            <button className="btn btn-sm btn-secondary" onClick={handleClearChat}>
              Clear
            </button>
          )}
        </div>

        {/* Loading state */}
        {chatLoading && (
          <div className="codex-view__chat-loading">
            <span className="codex-view__chat-spinner" />
            Searching knowledge base and generating answer...
          </div>
        )}

        {/* Chat answer */}
        {chatAnswer && !chatLoading && (
          <div className="codex-view__chat-answer">
            {chatAnswer.error ? (
              <div className="codex-view__chat-error">
                {chatAnswer.error}
              </div>
            ) : (
              <>
                <div className="codex-view__chat-answer-body">
                  {renderMarkdown(chatAnswer.answer)}
                </div>
                {chatAnswer.sources.length > 0 && (
                  <div className="codex-view__chat-sources">
                    <span className="codex-view__chat-sources-label">Sources:</span>
                    {chatAnswer.sources.map((source) => (
                      <button
                        key={source.id}
                        className="codex-view__chat-source-link"
                        onClick={() => handleSelectPage(source.id)}
                      >
                        {TYPE_ICONS[source.type] ?? ''} {source.title}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {loading && (
        <div style={{ padding: 16, color: 'var(--text-muted)' }}>Searching...</div>
      )}

      {/* Results or recent pages */}
      <div className="codex-view__list">
        {searchResults && (
          <div style={{ fontSize: 11, color: 'var(--text-muted)', padding: '8px 0' }}>
            {searchResults.length} result{searchResults.length !== 1 ? 's' : ''}
          </div>
        )}

        {displayList.length === 0 && !loading && (
          <div className="codex-view__empty">
            {searchResults
              ? 'No results found.'
              : 'No codex pages yet. Pages will be generated automatically as you complete coding sessions.'}
          </div>
        )}

        {displayList.map((item) => {
          const page = item as CodexPage | CodexSearchResult;
          return (
            <div
              key={page.id}
              className="codex-view__item"
              onClick={() => handleSelectPage(page.id)}
            >
              <span className="codex-view__item-icon">
                {TYPE_ICONS[page.type] ?? ''}
              </span>
              <div className="codex-view__item-content">
                <span className="codex-view__item-title">{page.title}</span>
                <span className="codex-view__item-meta">
                  {page.type}
                  {page.tags.length > 0 && ` | ${page.tags.slice(0, 3).join(', ')}`}
                  {'score' in page && ` | score: ${(page as CodexSearchResult).score.toFixed(1)}`}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {/* Stats footer */}
      {stats && stats.totalPages > 0 && (
        <div className="codex-view__stats">
          {stats.totalPages} pages | {stats.entityCount} entities | {stats.patternCount} patterns |{' '}
          {Math.round(stats.totalSizeBytes / 1024)}KB
          {stats.lastCompiled && ` | Last compiled: ${stats.lastCompiled}`}
        </div>
      )}
    </div>
  );
}
