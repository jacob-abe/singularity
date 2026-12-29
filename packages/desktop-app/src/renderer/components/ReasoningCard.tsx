import React, { useState } from 'react';

interface ReasoningCardProps {
  text: string;
  maxLength?: number;
}

export function ReasoningCard({ text, maxLength = 300 }: ReasoningCardProps) {
  const [expanded, setExpanded] = useState(false);
  const needsTruncate = text.length > maxLength;
  const displayText = expanded ? text : text.slice(0, maxLength);

  return (
    <div className="reasoning-card">
      <div className="reasoning-card__text">
        {displayText}
        {needsTruncate && !expanded && '...'}
      </div>
      {needsTruncate && (
        <button
          className="command-card__toggle"
          onClick={(e) => { e.stopPropagation(); setExpanded(!expanded); }}
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
}
