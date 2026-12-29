/**
 * Context Checkpoint Manager
 *
 * Creates and persists context checkpoints to @singularity/db.
 * Checkpoints are compact snapshots (~2-5KB) of session state at key moments.
 */

import type { SingularityDB, CheckpointRow } from '@singularity/db';
import type {
  CheckpointType,
  ContextCheckpoint,
  SupervisorContext,
  Rule,
  TaskGraph,
  Turn,
} from '@singularity/core';

export class CheckpointManager {
  private db: SingularityDB;

  constructor(db: SingularityDB) {
    this.db = db;
  }

  /**
   * Create a checkpoint and persist it to the database
   */
  createCheckpoint(
    sessionId: string,
    type: CheckpointType,
    turnNumber: number,
    state: {
      currentPhase?: string;
      currentStep?: number;
      completedPhases?: string[];
      recentEvents?: Array<{ turnNumber: number; type: string; activity: string }>;
      metrics?: Record<string, unknown>;
      detectorStates?: Record<string, unknown>;
      summary: string;
    }
  ): void {
    const checkpoint: CheckpointRow = {
      session_id: sessionId,
      checkpoint_type: type,
      turn_number: turnNumber,
      current_phase: state.currentPhase,
      current_step: state.currentStep,
      completed_phases: state.completedPhases ? JSON.stringify(state.completedPhases) : undefined,
      recent_events: state.recentEvents ? JSON.stringify(state.recentEvents) : undefined,
      metrics_json: state.metrics ? JSON.stringify(state.metrics) : undefined,
      detector_states: state.detectorStates ? JSON.stringify(state.detectorStates) : undefined,
      summary: state.summary,
      timestamp: new Date().toISOString(),
    };

    this.db.insertCheckpoint(checkpoint);
  }

  /**
   * Auto-create a PHASE_COMPLETE checkpoint
   */
  onPhaseComplete(
    sessionId: string,
    turnNumber: number,
    phaseName: string,
    completedPhases: string[]
  ): void {
    this.createCheckpoint(sessionId, 'phase_complete' as CheckpointType, turnNumber, {
      currentPhase: phaseName,
      completedPhases,
      summary: `Phase "${phaseName}" completed. ${completedPhases.length} phases done total.`,
    });
  }

  /**
   * Create a COMPACTION_IMPENDING checkpoint with full state
   */
  onCompactionDetected(
    sessionId: string,
    turnNumber: number,
    currentPhase?: string,
    completedPhases?: string[]
  ): void {
    // Gather recent turns as activity strings
    const recentTurns = this.db.getRecentTurns(sessionId, 10);
    const recentEvents = recentTurns.map(t => ({
      turnNumber: t.turn_index,
      type: t.role,
      activity: summarizeTurnActivity(t),
    }));

    this.createCheckpoint(sessionId, 'compaction_impending' as CheckpointType, turnNumber, {
      currentPhase,
      completedPhases,
      recentEvents,
      summary: `Context compaction detected at turn ${turnNumber}. State preserved for supervisor continuity.`,
    });
  }

  /**
   * Create an INTERVENTION checkpoint
   */
  onIntervention(
    sessionId: string,
    turnNumber: number,
    alertReason: string
  ): void {
    this.createCheckpoint(sessionId, 'intervention' as CheckpointType, turnNumber, {
      summary: `Intervention triggered: ${alertReason}`,
    });
  }

  /**
   * Assemble SupervisorContext from latest checkpoint + current state
   */
  getLatestContext(sessionId: string): SupervisorContext {
    const checkpointRow = this.db.getLatestCheckpoint(sessionId);
    const recentCheckpointRows = this.db.getCheckpoints(sessionId, 5);
    const rules = this.db.getActiveRules();
    const taskGraph = this.db.getTaskGraph(sessionId);

    const checkpoint = checkpointRow ? rowToCheckpoint(checkpointRow) : null;
    const recentCheckpoints = recentCheckpointRows.map(rowToCheckpoint);

    return {
      currentTurn: null, // Filled by caller with live turn data
      checkpoint,
      relevantRules: rules.map(r => ({
        id: r.id,
        name: r.name,
        description: r.description,
        category: r.category,
        detectionMethod: r.detection_method as Rule['detectionMethod'],
        pattern: r.pattern,
        sourceFile: r.source_file,
        enabled: r.enabled === 1,
      })),
      recentCheckpoints,
      taskGraph: {
        tasks: taskGraph.tasks.map(t => ({
          taskId: t.task_id,
          subject: t.subject,
          description: undefined,
          status: t.status as 'pending' | 'in_progress' | 'completed' | undefined,
          blockedBy: t.blocked_by ? JSON.parse(t.blocked_by) : undefined,
          timestamp: t.timestamp,
        })),
        dependencies: buildDependencyMap(taskGraph.tasks),
        subAgents: taskGraph.subAgents.map(a => ({
          agentId: a.agent_id,
          sessionId: a.session_id,
          description: a.description,
          status: a.status as 'running' | 'completed' | 'failed',
          toolsUsed: a.tools_used ? JSON.parse(a.tools_used) : undefined,
          turnCount: a.turn_count,
          spawnedAt: a.spawned_at,
          completedAt: a.completed_at,
        })),
      },
    };
  }
}

// ============================================================================
// Helpers
// ============================================================================

function rowToCheckpoint(row: CheckpointRow): ContextCheckpoint {
  return {
    sessionId: row.session_id,
    checkpointType: row.checkpoint_type as CheckpointType,
    turnNumber: row.turn_number,
    timestamp: row.timestamp,
    currentPhase: row.current_phase,
    currentStep: row.current_step,
    completedPhases: row.completed_phases ? JSON.parse(row.completed_phases) : [],
    recentEvents: row.recent_events ? JSON.parse(row.recent_events) : [],
    metrics: row.metrics_json ? JSON.parse(row.metrics_json) : {},
    detectorStates: row.detector_states ? JSON.parse(row.detector_states) : {},
    summary: row.summary,
  };
}

function summarizeTurnActivity(turn: { role: string; content_text?: string; tools_used?: string; files_changed?: string; commands_run?: string }): string {
  const parts: string[] = [];

  if (turn.role === 'user') {
    const text = turn.content_text || '';
    parts.push(`User: ${text.slice(0, 80)}${text.length > 80 ? '...' : ''}`);
  } else {
    if (turn.files_changed) {
      try {
        const files = JSON.parse(turn.files_changed) as Array<{ file_path: string }>;
        parts.push(`Changed ${files.length} file(s)`);
      } catch { /* ignore */ }
    }
    if (turn.commands_run) {
      try {
        const cmds = JSON.parse(turn.commands_run) as Array<{ command: string }>;
        parts.push(`Ran ${cmds.length} command(s)`);
      } catch { /* ignore */ }
    }
    if (turn.tools_used) {
      try {
        const tools = JSON.parse(turn.tools_used) as Array<{ tool_name: string }>;
        const toolNames = [...new Set(tools.map(t => t.tool_name))];
        parts.push(`Used: ${toolNames.join(', ')}`);
      } catch { /* ignore */ }
    }
  }

  return parts.join('; ') || 'No activity recorded';
}

function buildDependencyMap(tasks: Array<{ task_id: string; blocked_by?: string }>): Record<string, string[]> {
  const deps: Record<string, string[]> = {};
  for (const task of tasks) {
    if (task.blocked_by) {
      try {
        deps[task.task_id] = JSON.parse(task.blocked_by);
      } catch { /* ignore */ }
    }
  }
  return deps;
}
