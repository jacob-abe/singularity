import React, { useState } from 'react';

interface CommandCardProps {
  command: string;
  exitCode?: number;
  output?: string;
}

export function CommandCard({ command, exitCode, output }: CommandCardProps) {
  const [showOutput, setShowOutput] = useState(false);
  const success = exitCode === undefined || exitCode === 0;

  return (
    <div className="command-card">
      <div className="command-card__header">
        <span className="command-card__prompt">$</span>
        <code className="command-card__text">{command.length > 80 ? command.slice(0, 80) + '...' : command}</code>
        {exitCode !== undefined && (
          <span className={`command-card__exit ${success ? 'command-card__exit--ok' : 'command-card__exit--fail'}`}>
            {success ? '\u2713' : `\u2717 ${exitCode}`}
          </span>
        )}
      </div>
      {output && (
        <>
          <button
            className="command-card__toggle"
            onClick={(e) => { e.stopPropagation(); setShowOutput(!showOutput); }}
          >
            {showOutput ? 'Hide output' : 'Show output'}
          </button>
          {showOutput && (
            <pre className="command-card__output">{output.slice(0, 1000)}</pre>
          )}
        </>
      )}
    </div>
  );
}
