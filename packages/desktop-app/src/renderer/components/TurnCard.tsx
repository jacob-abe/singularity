import React, { useState } from 'react';
import { CommandCard } from './CommandCard';
import { FileChangeCard } from './FileChangeCard';
import { ReasoningCard } from './ReasoningCard';

interface TurnCardProps {
  turnIndex: number;
  role: 'user' | 'assistant';
  contentText?: string;
  toolsUsed?: string;
  filesChanged?: string;
  commandsRun?: string;
  thinkingLogs?: string;
  classification?: string;
  timestamp: string;
  isSubAgent?: boolean;
  /** LLM-generated explanation for this turn */
  explanation?: string;
  /** Whether the LLM is currently generating an explanation */
  explanationLoading?: boolean;
}

interface ToolItem {
  tool_name?: string;
  name?: string;
  input_summary?: string;
  status?: string;
  output?: string;
}

interface FileItem {
  file_path?: string;
  diff_string?: string;
  lines_added?: number;
  lines_removed?: number;
}

interface CommandItem {
  command?: string;
  output?: string;
  exit_code?: number;
}

interface ThinkingItem {
  text?: string;
}

function parseJsonItems<T>(json?: string): T[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function classificationColor(cls?: string): string {
  if (!cls) return 'transparent';
  const upper = cls.toUpperCase();
  if (upper === 'ON_TRACK' || upper === 'PHASE_DONE') return 'var(--success)';
  if (upper === 'DRIFTING' || upper === 'SESSION_ENDING') return 'var(--warning)';
  return 'var(--error)';
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + '...';
}

function shortenPath(p: string): string {
  const parts = p.split('/');
  return parts.length > 2 ? parts.slice(-2).join('/') : p;
}

/** Describe a tool action concisely */
function describeToolAction(tool: ToolItem, files: FileItem[], commands: CommandItem[]): string {
  const name = tool.tool_name || tool.name || 'tool';
  if (name === 'Edit' || name === 'Write') {
    const file = files.find(f => f.file_path);
    return file ? `${name} ${shortenPath(file.file_path!)}` : name;
  }
  if (name === 'Read') {
    return tool.input_summary ? `Read ${shortenPath(tool.input_summary)}` : 'Read file';
  }
  if (name === 'Glob') {
    return tool.input_summary ? `Glob ${truncateText(tool.input_summary, 40)}` : 'Glob search';
  }
  if (name === 'Grep') {
    return tool.input_summary ? `Grep "${truncateText(tool.input_summary, 30)}"` : 'Grep search';
  }
  if (name === 'Bash') {
    const cmd = commands.find(c => c.command);
    return cmd ? `$ ${truncateText(cmd.command!, 50)}` : 'Ran command';
  }
  if (name === 'Task') {
    return tool.input_summary ? `Sub-agent: ${truncateText(tool.input_summary, 40)}` : 'Spawned sub-agent';
  }
  return name;
}

/** Build the "What" section for user turns (text-only) */
function buildUserWhat(tools: ToolItem[], contentText?: string): string[] {
  if (contentText && contentText.trim()) {
    return [truncateText(contentText.trim(), 200)];
  }
  if (tools.length > 0) {
    const toolNames = tools.map(t => t.tool_name || t.name || 'tool');
    return [`Results from: ${toolNames.join(', ')}`];
  }
  return ['[Tool response]'];
}

export function TurnCard({
  turnIndex, role, contentText, toolsUsed, filesChanged,
  commandsRun, thinkingLogs, classification, timestamp, isSubAgent,
  explanation, explanationLoading,
}: TurnCardProps) {
  const [expanded, setExpanded] = useState(false);
  const tools = parseJsonItems<ToolItem>(toolsUsed);
  const files = parseJsonItems<FileItem>(filesChanged);
  const commands = parseJsonItems<CommandItem>(commandsRun);
  const thinking = parseJsonItems<ThinkingItem>(thinkingLogs);

  const isToolResult = role === 'user' && (!contentText || !contentText.trim());

  // Prefer LLM explanation, then thinking logs
  const thinkingWhy = role === 'assistant' && thinking.length > 0 ? thinking[0]?.text || '' : '';
  const why = explanation || thinkingWhy;
  const showLoading = explanationLoading && !explanation;

  // For assistant turns, check if we have rich data to render
  const hasRichCommands = commands.some(c => c.exit_code !== undefined || c.output);
  const hasRichFiles = files.some(f => f.lines_added !== undefined || f.diff_string);

  return (
    <div
      className={`turn-card ${isSubAgent ? 'turn-card--sub-agent' : ''} ${isToolResult ? 'turn-card--tool-result' : ''}`}
      style={{ borderLeftColor: classificationColor(classification) }}
    >
      {/* Header */}
      <div className="turn-card__header">
        <span className="turn-card__role">
          {isToolResult ? 'Response' : role === 'user' ? 'User' : 'Assistant'}
        </span>
        <span className="turn-card__index">#{turnIndex}</span>
        {classification && classification !== 'ON_TRACK' && (
          <span className="turn-card__classification" style={{ color: classificationColor(classification) }}>
            {classification}
          </span>
        )}
        <span className="turn-card__time">
          {new Date(timestamp).toLocaleTimeString()}
        </span>
      </div>

      {/* Two-column body: What | Why */}
      <div className="turn-card__body">
        {/* Left: What happened */}
        <div className="turn-card__what">
          {role === 'user' ? (
            // User turns: simple text
            buildUserWhat(tools, contentText).map((item, i) => (
              <div key={i} className="turn-card__action">{item}</div>
            ))
          ) : (
            // Assistant turns: rich cards for commands and files
            <>
              {/* Tool action descriptions for non-command/file tools */}
              {tools.filter(t => {
                const n = t.tool_name || t.name || '';
                return n !== 'Bash' && n !== 'Edit' && n !== 'Write';
              }).map((t, i) => (
                <div key={`tool-${i}`} className="turn-card__action">
                  {describeToolAction(t, files, commands)}
                </div>
              ))}

              {/* Rich command cards */}
              {hasRichCommands ? (
                commands.map((cmd, i) => (
                  <CommandCard
                    key={`cmd-${i}`}
                    command={cmd.command || ''}
                    exitCode={cmd.exit_code}
                    output={cmd.output}
                  />
                ))
              ) : commands.length > 0 ? (
                // Fallback: plain text commands
                commands.map((cmd, i) => (
                  <div key={`cmd-${i}`} className="turn-card__action">
                    $ {truncateText(cmd.command || '', 60)}
                  </div>
                ))
              ) : null}

              {/* Rich file change cards */}
              {hasRichFiles ? (
                files.map((f, i) => (
                  <FileChangeCard
                    key={`file-${i}`}
                    filePath={f.file_path || ''}
                    linesAdded={f.lines_added}
                    linesRemoved={f.lines_removed}
                    diffString={f.diff_string}
                  />
                ))
              ) : files.length > 0 ? (
                // Fallback: file chips
                <div className="turn-card__chips">
                  {files.slice(0, 3).map((f, i) => (
                    <span key={i} className="turn-card__chip turn-card__chip--file">
                      {shortenPath(f.file_path || 'file')}
                    </span>
                  ))}
                  {files.length > 3 && (
                    <span className="turn-card__chip">+{files.length - 3}</span>
                  )}
                </div>
              ) : null}

              {/* If no tools at all, show text content */}
              {tools.length === 0 && contentText && contentText.trim() && (
                <div className="turn-card__action">
                  {truncateText(contentText.trim(), 150)}
                </div>
              )}

              {tools.length === 0 && !contentText?.trim() && (
                <div className="turn-card__action">[No action]</div>
              )}
            </>
          )}
        </div>

        {/* Right: Why / reasoning */}
        {(why || showLoading) && (
          <div className="turn-card__why">
            {showLoading ? (
              <div className="turn-card__why-loading">
                <span className="turn-card__spinner" />
                Analyzing...
              </div>
            ) : explanation ? (
              <ReasoningCard text={explanation} />
            ) : (
              <>
                <div
                  className={`turn-card__why-text ${expanded ? 'turn-card__why-text--expanded' : ''}`}
                  onClick={() => why.length > 200 && setExpanded(!expanded)}
                  style={why.length > 200 ? { cursor: 'pointer' } : undefined}
                >
                  {expanded ? why : truncateText(why, 200)}
                </div>
                {why.length > 200 && (
                  <button
                    className="turn-card__expand"
                    onClick={(e) => { e.stopPropagation(); setExpanded(!expanded); }}
                  >
                    {expanded ? 'Show less' : 'Show more'}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
