/**
 * Extract structured data from Claude Code session events
 * (stripped ZIP/export functions from the original converter)
 * Enhanced with Task tool handling for sub-agent discovery
 */

import type { ContentBlock, SessionEvent } from './session';
import { CLAUDE_CODE_TOOLS, type ToolSummaryExtractor } from './tool-config';

// ============================================================================
// Extracted data types
// ============================================================================

export interface ToolUsed {
  tool_name: string;
  input_summary?: string;
  params?: unknown;
  result?: unknown;
  output?: string;
  status: string;
  block_id: string;
}

export interface FileChanged {
  file_path: string;
  diff_string?: string;
  lines_added?: number;
  lines_removed?: number;
  block_id: string;
}

export interface CommandRun {
  command: string;
  output?: string;
  exit_code?: number;
  block_id: string;
}

export interface ThinkingLog {
  text: string;
  triggers: string[];
  block_id: string;
}

// Task tool types
export interface TaskCreated {
  task_id: string;
  subject?: string;
  description?: string;
  block_id: string;
}

export interface TaskUpdated {
  task_id: string;
  status?: string;
  blocked_by?: string[];
  block_id: string;
}

export interface SubAgentRef {
  agent_id: string;
  description?: string;
  block_id: string;
}

export interface ExtractedStructuredData {
  toolsUsed: ToolUsed[];
  filesChanged: FileChanged[];
  commandsRun: CommandRun[];
  thinkingLogs: ThinkingLog[];
  tasksCreated: TaskCreated[];
  tasksUpdated: TaskUpdated[];
  subAgentsDiscovered: SubAgentRef[];
}

/**
 * Extract structured data from content blocks
 */
export function extractStructuredData(content: ContentBlock[] | string, toolConfig: Record<string, ToolSummaryExtractor> = CLAUDE_CODE_TOOLS): ExtractedStructuredData {
  const result: ExtractedStructuredData = {
    toolsUsed: [],
    filesChanged: [],
    commandsRun: [],
    thinkingLogs: [],
    tasksCreated: [],
    tasksUpdated: [],
    subAgentsDiscovered: [],
  };

  if (typeof content === 'string') {
    return result;
  }

  let blockCount = 0;

  // First pass: index tool_use blocks by their ID for result correlation
  const toolUseMap = new Map<string, { name: string; input: Record<string, unknown>; blockId: string }>();

  for (const block of content) {
    blockCount++;
    const blockId = `block-${String(blockCount).padStart(3, '0')}`;

    if (block.type === 'tool_use') {
      const toolName = block.name || '';
      const input = (block.input as Record<string, unknown>) || {};

      if (block.id) {
        toolUseMap.set(block.id, { name: toolName, input, blockId });
      }

      // Build concise summary of key params via tool config
      const toolExtractor = toolConfig[toolName];
      const inputSummary = toolExtractor?.getInputSummary(input);

      result.toolsUsed.push({
        tool_name: toolName,
        input_summary: inputSummary,
        params: input,
        status: 'completed',
        block_id: blockId,
      });

      // File changes (via config, with Edit diff as special case)
      const fileChangePath = toolExtractor?.isFileChange(input);
      if (fileChangePath) {
        const fc: FileChanged = { file_path: fileChangePath, block_id: blockId };

        // Compute diff stats for Edit tool (config can't express this)
        if (toolName === 'Edit') {
          const oldStr = (input.old_string as string) || '';
          const newStr = (input.new_string as string) || '';
          if (oldStr || newStr) {
            const oldLines = oldStr ? oldStr.split('\n') : [];
            const newLines = newStr ? newStr.split('\n') : [];
            fc.lines_removed = oldLines.length;
            fc.lines_added = newLines.length;
            fc.diff_string = `-${oldStr}\n+${newStr}`;
          }
        }

        result.filesChanged.push(fc);
      }

      // Commands (via config)
      const commandStr = toolExtractor?.isCommand(input);
      if (commandStr) {
        result.commandsRun.push({
          command: commandStr,
          block_id: blockId,
        });
      }

      // Task tool handling
      if (toolName === 'TaskCreate') {
        result.tasksCreated.push({
          task_id: (input.id as string) || '',
          subject: (input.subject as string) || undefined,
          description: (input.description as string) || undefined,
          block_id: blockId,
        });
      }

      if (toolName === 'TaskUpdate') {
        const blockedBy = input.addBlockedBy as string[] | undefined;
        result.tasksUpdated.push({
          task_id: (input.taskId as string) || '',
          status: (input.status as string) || undefined,
          blocked_by: blockedBy,
          block_id: blockId,
        });
      }
    } else if (block.type === 'tool_result' && block.tool_use_id) {
      // Correlate tool_result with its tool_use to extract output/exit_code
      const toolUse = toolUseMap.get(block.tool_use_id);
      if (toolUse) {
        const resultText = typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.filter(b => b.type === 'text').map(b => b.text || '').join('\n')
            : '';

        if (toolUse.name === 'Bash' && resultText) {
          // Find the matching command and populate output/exit_code
          const cmd = result.commandsRun.find(c => c.block_id === toolUse.blockId);
          if (cmd) {
            cmd.output = resultText.slice(0, 2000); // Truncate large outputs
            // Try to extract exit code from result text
            const exitMatch = resultText.match(/exit code[:\s]*(\d+)/i);
            if (exitMatch) {
              cmd.exit_code = parseInt(exitMatch[1], 10);
            } else if (resultText.includes('Command failed') || resultText.includes('Error:')) {
              cmd.exit_code = 1;
            } else {
              cmd.exit_code = 0;
            }
          }
        }

        // Also store output on the tool entry
        const toolEntry = result.toolsUsed.find(t => t.block_id === toolUse.blockId);
        if (toolEntry) {
          toolEntry.output = resultText.slice(0, 500);
        }
      }
    } else if (block.type === 'thinking' && block.thinking) {
      result.thinkingLogs.push({
        text: block.thinking,
        triggers: [],
        block_id: blockId,
      });
    }
  }

  return result;
}

/**
 * Extract structured data from a full event, including toolUseResult
 * for Task tool responses that contain sub-agent discovery info.
 */
export function extractStructuredDataFromEvent(event: SessionEvent): ExtractedStructuredData {
  const content = event.message?.content;
  const result = extractStructuredData(
    typeof content === 'string' ? content : (content || [])
  );

  // Check toolUseResult for TaskCreate results (contain task IDs)
  if (event.toolUseResult?.task) {
    const task = event.toolUseResult.task;
    if (task.id && !result.tasksCreated.some(t => t.task_id === task.id)) {
      result.tasksCreated.push({
        task_id: task.id,
        subject: task.subject,
        description: task.description,
        block_id: 'result',
      });
    }

    // Discover sub-agents from TaskList results
    if (task.task_type === 'local_agent' && task.id) {
      result.subAgentsDiscovered.push({
        agent_id: task.id,
        description: task.subject || task.description,
        block_id: 'result',
      });
    }
  }

  return result;
}

/**
 * Extract text content from content blocks
 */
export function extractTextFromContent(content: ContentBlock[] | string): string {
  if (typeof content === 'string') {
    return content;
  }

  const textParts: string[] = [];
  for (const block of content) {
    if (block.type === 'text' && block.text) {
      textParts.push(block.text);
    }
  }
  return textParts.join('\n').trim();
}
