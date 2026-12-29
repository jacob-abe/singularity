import { useState, useEffect, useCallback } from 'react';

interface TurnExplanation {
  session_id: string;
  turn_index: number;
  explanation: string;
  timestamp: string;
}

interface UseTurnExplanationsResult {
  /** Map of turnIndex -> explanation text */
  explanations: Map<number, string>;
  /** Set of turnIndexes currently being processed */
  processing: Set<number>;
}

export function useTurnExplanations(sessionId: string): UseTurnExplanationsResult {
  const [explanations, setExplanations] = useState<Map<number, string>>(new Map());
  const [processing, setProcessing] = useState<Set<number>>(new Set());

  // Load existing explanations from DB
  const loadExplanations = useCallback(async () => {
    const data = await window.singularity.sessions.getTurnExplanations(sessionId);
    const items = Array.isArray(data) ? data as TurnExplanation[] : [];
    const map = new Map<number, string>();
    for (const item of items) {
      map.set(item.turn_index, item.explanation);
    }
    setExplanations(map);
  }, [sessionId]);

  useEffect(() => {
    loadExplanations();
  }, [loadExplanations]);

  // Listen for real-time explanation events
  useEffect(() => {
    const cleanup = window.singularity.llm.onSupervisorEvent((data) => {
      if (data.type !== 'turn-explanation') return;
      const eventData = data.data as { sessionId?: string; turnIndex?: number; explanation?: string; processing?: boolean } | undefined;
      if (!eventData || eventData.sessionId !== sessionId) return;

      const turnIndex = eventData.turnIndex;
      if (turnIndex == null) return;

      if (eventData.processing) {
        // Mark as processing
        setProcessing(prev => {
          const next = new Set(prev);
          next.add(turnIndex);
          return next;
        });
      } else if (eventData.explanation) {
        // Got the explanation — remove processing, add explanation
        setProcessing(prev => {
          const next = new Set(prev);
          next.delete(turnIndex);
          return next;
        });
        setExplanations(prev => {
          const next = new Map(prev);
          next.set(turnIndex, eventData.explanation!);
          return next;
        });
      }
    });
    return cleanup;
  }, [sessionId]);

  return { explanations, processing };
}
