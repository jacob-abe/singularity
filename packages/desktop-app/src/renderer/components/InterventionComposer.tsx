import React, { useState, useCallback } from 'react';
import { useApp } from '../context/AppContext';

interface InterventionComposerProps {
  sessionId: string;
  classification: string;
  confidence: number;
  reason: string;
  turnNumber: number;
  initialPrompt?: string;
  onClose: () => void;
}

const QUICK_TEMPLATES = [
  { label: 'Re-anchor to plan', text: 'Please stop and review the original plan. Re-read the task description and ensure your next actions align with the current step. Do not continue until you have explicitly confirmed which step you are working on.' },
  { label: 'Load codex', text: 'Please re-read the CLAUDE.md and any project rules files before continuing. Ensure your approach follows all established guidelines.' },
  { label: 'Stop and ask me', text: 'STOP. Do not make any more changes. I need to review your current approach. Please summarize what you have done so far and what you plan to do next, then wait for my response.' },
  { label: 'Run tests', text: 'Before continuing, please run the full test suite and report the results. Do not make any new changes until all existing tests pass.' },
];

export function InterventionComposer({
  sessionId,
  classification,
  confidence,
  reason,
  turnNumber,
  initialPrompt,
  onClose,
}: InterventionComposerProps) {
  const { dispatch } = useApp();
  const [prompt, setPrompt] = useState(initialPrompt || '');
  const [timing, setTiming] = useState<'immediate' | 'after_next_turn'>('immediate');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSend = useCallback(async () => {
    if (!prompt.trim()) return;
    setSending(true);
    setError(null);

    try {
      const result = await window.singularity.interventions.execute({
        sessionId,
        promptText: prompt,
        timing,
        delivery: 'type_only',
        classificationBefore: classification,
      });
      if (result.success) {
        onClose();
      } else {
        setError(result.error || 'Failed to send intervention');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unknown error');
    } finally {
      setSending(false);
    }
  }, [prompt, timing, sessionId, classification, onClose]);

  const handleTemplate = useCallback((text: string) => {
    setPrompt(text);
  }, []);

  return (
    <div className="intervention-overlay" onClick={onClose}>
      <div className="intervention-composer" onClick={(e) => e.stopPropagation()}>
        <div className="intervention-composer__header">
          <h3>Intervention Composer</h3>
          <button className="btn btn-sm btn-secondary" onClick={onClose}>&times;</button>
        </div>

        {/* Trigger info */}
        <div className="intervention-trigger">
          <span className="intervention-trigger__class">{classification.replace(/_/g, ' ')}</span>
          <span className="intervention-trigger__confidence">{Math.round(confidence * 100)}%</span>
          <span className="intervention-trigger__turn">Turn {turnNumber}</span>
        </div>
        <div className="intervention-reason">{reason}</div>

        {/* Quick templates */}
        <div className="intervention-templates">
          {QUICK_TEMPLATES.map((t) => (
            <button
              key={t.label}
              className="btn btn-sm btn-secondary"
              onClick={() => handleTemplate(t.text)}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Prompt editor */}
        <textarea
          className="intervention-textarea"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Type your intervention prompt..."
          rows={8}
        />

        {/* Options */}
        <div className="intervention-options">
          <div className="intervention-option-group">
            <label className="intervention-label">Timing</label>
            <select
              className="settings-row__input"
              value={timing}
              onChange={(e) => setTiming(e.target.value as 'immediate' | 'after_next_turn')}
            >
              <option value="immediate">Send now</option>
              <option value="after_next_turn">After next turn</option>
            </select>
          </div>
        </div>

        {error && <div className="intervention-error">{error}</div>}

        {/* Send */}
        <div className="intervention-actions">
          <button className="btn btn-sm btn-secondary" onClick={onClose}>Cancel</button>
          <button
            className="btn btn-sm btn-primary"
            onClick={handleSend}
            disabled={!prompt.trim() || sending}
          >
            {sending ? 'Staging...' : 'Stage Intervention'}
          </button>
        </div>
      </div>
    </div>
  );
}
