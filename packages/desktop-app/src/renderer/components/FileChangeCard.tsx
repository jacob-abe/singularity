import React, { useState } from 'react';

interface FileChangeCardProps {
  filePath: string;
  linesAdded?: number;
  linesRemoved?: number;
  diffString?: string;
}

function shortenPath(p: string): string {
  const parts = p.split('/');
  return parts.length > 2 ? parts.slice(-2).join('/') : p;
}

export function FileChangeCard({ filePath, linesAdded, linesRemoved, diffString }: FileChangeCardProps) {
  const [showDiff, setShowDiff] = useState(false);
  const hasStats = linesAdded !== undefined || linesRemoved !== undefined;

  return (
    <div className="file-card">
      <div className="file-card__header">
        <span className="file-card__path">{shortenPath(filePath)}</span>
        {hasStats && (
          <span className="file-card__stats">
            {linesAdded !== undefined && linesAdded > 0 && (
              <span className="file-card__added">+{linesAdded}</span>
            )}
            {linesRemoved !== undefined && linesRemoved > 0 && (
              <span className="file-card__removed">-{linesRemoved}</span>
            )}
          </span>
        )}
      </div>
      {diffString && (
        <>
          <button
            className="command-card__toggle"
            onClick={(e) => { e.stopPropagation(); setShowDiff(!showDiff); }}
          >
            {showDiff ? 'Hide diff' : 'Show diff'}
          </button>
          {showDiff && (
            <pre className="file-card__diff">
              {diffString.split('\n').slice(0, 30).map((line, i) => (
                <div
                  key={i}
                  className={
                    line.startsWith('+') ? 'file-card__diff-add' :
                    line.startsWith('-') ? 'file-card__diff-rm' : ''
                  }
                >
                  {line}
                </div>
              ))}
            </pre>
          )}
        </>
      )}
    </div>
  );
}
