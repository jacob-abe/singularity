import React from 'react';

interface ExplainerCardProps {
  title: string;
  content: string;
  category: string;
  turnIndex?: number;
  timestamp: string;
  id?: number;
  userRating?: number;
  onRate?: (id: number, rating: number) => void;
}

const CATEGORY_ICONS: Record<string, string> = {
  architecture: '\u25B3', // triangle
  code_approach: '\u25C7', // diamond
  command: '\u25A1',      // square
  resource: '\u25CB',     // circle
};

const CATEGORY_LABELS: Record<string, string> = {
  architecture: 'Architecture',
  code_approach: 'Patterns & Approaches',
  command: 'CLI & Tools',
  resource: 'Cloud & Resources',
};

/**
 * Renders simple markdown as React elements (safe, no innerHTML).
 * Supports: code blocks, inline code, bold, italic, and bullet lists.
 */
function renderContent(text: string): React.ReactNode[] {
  const lines = text.split('\n');
  const elements: React.ReactNode[] = [];
  let inCodeBlock = false;
  let codeLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('```')) {
      if (inCodeBlock) {
        elements.push(<pre key={`code-${i}`}><code>{codeLines.join('\n')}</code></pre>);
        codeLines = [];
        inCodeBlock = false;
      } else {
        inCodeBlock = true;
      }
      continue;
    }

    if (inCodeBlock) {
      codeLines.push(line);
      continue;
    }

    if (line.startsWith('- ')) {
      elements.push(<li key={i}>{renderInline(line.slice(2))}</li>);
    } else if (line.trim() === '') {
      elements.push(<br key={i} />);
    } else {
      elements.push(<p key={i} style={{ margin: '4px 0' }}>{renderInline(line)}</p>);
    }
  }

  if (inCodeBlock && codeLines.length > 0) {
    elements.push(<pre key="code-end"><code>{codeLines.join('\n')}</code></pre>);
  }

  return elements;
}

function renderInline(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  // Split on inline code, bold, and italic via simple string scanning
  let i = 0;
  let key = 0;
  let buf = '';

  while (i < text.length) {
    // Inline code
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end !== -1) {
        if (buf) { parts.push(buf); buf = ''; }
        parts.push(<code key={key++}>{text.slice(i + 1, end)}</code>);
        i = end + 1;
        continue;
      }
    }
    // Bold
    if (text[i] === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2);
      if (end !== -1) {
        if (buf) { parts.push(buf); buf = ''; }
        parts.push(<strong key={key++}>{text.slice(i + 2, end)}</strong>);
        i = end + 2;
        continue;
      }
    }
    // Italic
    if (text[i] === '*' && text[i + 1] !== '*') {
      const end = text.indexOf('*', i + 1);
      if (end !== -1) {
        if (buf) { parts.push(buf); buf = ''; }
        parts.push(<em key={key++}>{text.slice(i + 1, end)}</em>);
        i = end + 1;
        continue;
      }
    }
    buf += text[i];
    i++;
  }

  if (buf) parts.push(buf);
  return parts;
}

export function ExplainerCard({ title, content, category, turnIndex, timestamp, id, userRating, onRate }: ExplainerCardProps) {
  const icon = CATEGORY_ICONS[category] || '\u25CF';
  const hasRated = userRating !== undefined && userRating !== null;

  return (
    <div className={`explainer-card explainer-card--${category}`}>
      <div className="explainer-card__header">
        <span className="explainer-card__icon">{icon}</span>
        <span className="explainer-card__category">{CATEGORY_LABELS[category] || category}</span>
      </div>
      <div className="explainer-card__title">{title}</div>
      <div className="explainer-card__content">
        {renderContent(content)}
      </div>
      <div className="explainer-card__footer">
        <div className="explainer-card__meta">
          {turnIndex !== undefined && <span>Turn #{turnIndex}</span>}
          <span>{new Date(timestamp).toLocaleTimeString()}</span>
        </div>
        {id !== undefined && onRate && (
          <div className="explainer-card__feedback">
            <button
              className={`feedback-btn ${userRating === 1 ? 'feedback-btn--useful' : ''}`}
              onClick={() => !hasRated && onRate(id, 1)}
              disabled={hasRated}
              title="Useful"
            >
              {'\u25B2'}
            </button>
            <button
              className={`feedback-btn ${userRating === -1 ? 'feedback-btn--not-useful' : ''}`}
              onClick={() => !hasRated && onRate(id, -1)}
              disabled={hasRated}
              title="Not useful"
            >
              {'\u25BC'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
