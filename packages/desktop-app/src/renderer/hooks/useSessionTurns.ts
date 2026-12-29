import { useState, useEffect, useCallback } from 'react';

interface Turn {
  id?: number;
  session_id: string;
  turn_index: number;
  role: 'user' | 'assistant';
  content_text?: string;
  tools_used?: string;
  files_changed?: string;
  commands_run?: string;
  thinking_logs?: string;
  classification?: string;
  timestamp: string;
}

interface UseSessionTurnsResult {
  turns: Turn[];
  hasMore: boolean;
  loadMore: () => void;
}

const PAGE_SIZE = 50;

export function useSessionTurns(sessionId: string): UseSessionTurnsResult {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [hasMore, setHasMore] = useState(false);

  const loadTurns = useCallback(async (limit: number) => {
    const data = await window.singularity.sessions.getTurns(sessionId, limit);
    const fetched = Array.isArray(data) ? data as Turn[] : [];
    setTurns(fetched);
    setHasMore(fetched.length >= limit);
  }, [sessionId]);

  useEffect(() => {
    loadTurns(PAGE_SIZE);
  }, [loadTurns]);

  // Auto-refresh on new turns for ANY session status (not just active)
  useEffect(() => {
    const cleanup = window.singularity.monitor.onEvent((data) => {
      if (data.type === 'turn' && data.sessionId === sessionId) {
        loadTurns(PAGE_SIZE);
      }
    });
    return cleanup;
  }, [sessionId, loadTurns]);

  const loadMore = useCallback(() => {
    loadTurns(turns.length + PAGE_SIZE);
  }, [turns.length, loadTurns]);

  return { turns, hasMore, loadMore };
}
