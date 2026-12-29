/**
 * Brand marks for the supervised coding tools. The Claude family (Claude Code CLI, Claude Code Desktop)
 * uses Anthropic's real Claude logo in its terracotta brand color, which reads
 * well on the Event Horizon zinc background. Cursor / VS Code use clean,
 * recognizable brand-colored marks. Codex and unknown tools use a neutral
 * terminal glyph.
 */

import React from 'react';
import type { ToolSource } from '@singularity/core';

interface MarkProps {
  size?: number;
}

/** Anthropic Claude logo (verbatim path from the dashboard asset). */
export function ClaudeMark({ size = 17 }: MarkProps) {
  return (
    <svg viewBox="0 0 19.4852 19.5" width={size} height={size} fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path
        d="M3.82305 12.9638L7.65596 10.8131L7.72009 10.6256L7.65596 10.522H7.46851L6.82722 10.4825L4.63698 10.4233L2.73779 10.3444L0.897799 10.2458L0.434101 10.1471L0 9.57488L0.0443967 9.28877L0.434101 9.02732L0.991525 9.07665L2.22477 9.16051L4.07463 9.28877L5.41639 9.3677L7.40438 9.57488H7.72009L7.76448 9.44662L7.65596 9.3677L7.5721 9.28877L5.65811 7.9914L3.58626 6.62004L2.50101 5.83076L1.91399 5.43119L1.61801 5.05629L1.48975 4.23741L2.02251 3.65039L2.73779 3.69972L2.92031 3.74905L3.64546 4.30648L5.19441 5.50519L7.21692 6.99494L7.5129 7.24159L7.63129 7.15773L7.64609 7.09853L7.5129 6.87655L6.41285 4.88857L5.23881 2.86605L4.71591 2.02745L4.57779 1.52429C4.52846 1.3171 4.49393 1.14445 4.49393 0.93233L5.10068 0.108525L5.43612 0L6.24513 0.108525L6.5855 0.404503L7.08867 1.55388L7.90261 3.36428L9.16544 5.82583L9.53542 6.55591L9.73273 7.23172L9.80673 7.43891H9.93499V7.32052L10.0386 5.93435L10.231 4.23248L10.4184 2.04225L10.4825 1.42563L10.7884 0.685682L11.3951 0.286112L11.8687 0.513028L12.2584 1.07045L12.2041 1.43056L11.9723 2.93511L11.5185 5.29307L11.2225 6.87162H11.3951L11.5925 6.6743L12.3916 5.61371L13.7334 3.9365L14.3253 3.27055L15.0159 2.53554L15.4599 2.1853H16.2985L16.9151 3.10283L16.6389 4.04996L15.7756 5.14508L15.0603 6.07248L14.0343 7.45371L13.393 8.55869L13.4522 8.64748L13.6051 8.63268L15.9236 8.13939L17.1766 7.91247L18.6713 7.65596L19.3471 7.97167L19.4211 8.29231L19.1547 8.94839L17.5564 9.34303L15.6819 9.71794L12.8898 10.379L12.8553 10.4036L12.8948 10.4529L14.1527 10.5713L14.6904 10.6009H16.0075L18.4591 10.7835L19.1004 11.2077L19.4852 11.7257L19.4211 12.1203L18.4345 12.6235L17.1026 12.3077L13.9948 11.5678L12.9293 11.3014H12.7813V11.3902L13.6692 12.2584L15.2971 13.7284L17.3344 15.6227L17.438 16.0913L17.1766 16.4613L16.9003 16.4218L15.1097 15.0751L14.419 14.4684L12.8553 13.1513H12.7517V13.2894L13.1118 13.8172L15.0159 16.6783L15.1146 17.5564L14.9765 17.8425L14.4832 18.0152L13.9406 17.9165L12.8257 16.3528L11.6763 14.5917L10.7489 13.0132L10.6355 13.0773L10.0879 18.9722L9.83139 19.2731L9.23944 19.5L8.74614 19.1251L8.4847 18.5183L8.74614 17.3196L9.06185 15.7559L9.31837 14.5128L9.55022 12.9688L9.68834 12.4557L9.67847 12.4212L9.56501 12.436L8.40084 14.0343L6.6299 16.4268L5.22894 17.9264L4.8935 18.0596L4.31141 17.7587L4.36567 17.221L4.69125 16.7425L6.6299 14.276L7.79901 12.7468L8.55376 11.8638L8.54882 11.7355H8.50443L3.35441 15.0801L2.43688 15.1985L2.04225 14.8285L2.09158 14.2217L2.27903 14.0244L3.82798 12.9589L3.82305 12.9638Z"
        fill="#d97757"
      />
    </svg>
  );
}

/** Cursor — angular cursor mark. */
export function CursorMark({ size = 18 }: MarkProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M12 2 21 7v10l-9 5-9-5V7l9-5Z" fill="#E4E4E7" fillOpacity="0.18" />
      <path d="M12 2 21 7l-9 5L3 7l9-5ZM3 7l9 5v10L3 17V7Zm18 0-9 5v10l9-5V7Z" stroke="#E4E4E7" strokeWidth="1.1" strokeLinejoin="round" />
    </svg>
  );
}

/** VS Code — simplified ribbon mark in brand blue. */
export function VSCodeMark({ size = 18 }: MarkProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M17.5 3 8 11.2 4.3 8.4 3 9.2v5.6l1.3.8L8 12.8 17.5 21l3.5-1.6V4.6L17.5 3Zm0 4.3v9.4L11 12l6.5-4.7Z" fill="#3BA1E3" />
    </svg>
  );
}

export function CodexMark({ size = 18 }: MarkProps) {
  return <TerminalMark size={size} />;
}

/** Neutral terminal glyph — fallback for unknown tools. */
export function TerminalMark({ size = 18 }: MarkProps) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" stroke="#A1A1AA" strokeWidth="1.4" />
      <path d="m7 9.5 3 2.7-3 2.7" stroke="#A1A1AA" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M12.5 15h4.5" stroke="#A1A1AA" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/** Map a tool source to its brand mark. */
export function ToolIcon({ source, size = 18 }: { source?: ToolSource; size?: number }) {
  switch (source) {
    case 'claude-code':
    case 'claude-code-desktop':
      return <ClaudeMark size={Math.round(size * 0.94)} />;
    case 'codex':
      return <CodexMark size={size} />;
    case 'opencode':
      return <TerminalMark size={size} />;
    case 'cursor':
      return <CursorMark size={size} />;
    case 'vscode-copilot':
      return <VSCodeMark size={size} />;
    default:
      return <TerminalMark size={size} />;
  }
}
