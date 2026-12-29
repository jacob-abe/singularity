import React from 'react';
import type { SessionSummary } from '../types';
import { getToolPresentation } from '../lib/toolPresentation';
import { ToolIcon } from './toolIcons';

interface ToolBadgeProps {
  ideSource?: SessionSummary['ide_source'];
  size?: 'sm' | 'md';
  showLabel?: boolean;
}

/**
 * Tool identity chip: brand icon instead of text initials. Tooltip always carries the tool name; label optional.
 */
export function ToolBadge({ ideSource, size = 'md', showLabel = false }: ToolBadgeProps) {
  const presentation = getToolPresentation(ideSource);
  const iconSize = size === 'sm' ? 15 : 18;
  return (
    <span className={`tool-badge tool-badge--${size} tool-badge--icon`} title={presentation.label}>
      <ToolIcon source={ideSource} size={iconSize} />
      {showLabel && <span className="tool-badge__label">{presentation.label}</span>}
    </span>
  );
}
