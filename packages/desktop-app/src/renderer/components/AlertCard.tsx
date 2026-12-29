import React, { useState } from 'react';
import { formatClassification } from '../lib/sessionFormat';

interface AlertCardProps {
  id: string;
  classification: string;
  confidence: number;
  reason: string;
  severity: string;
  violatedRules?: string;
  suggestedAction?: string;
  turnNumber: number;
  timestamp: string;
  dismissed: boolean;
  onDismiss: (id: string) => void;
  /** Current user feedback state: null = no feedback yet */
  userFeedback?: 'correct' | 'false_positive' | null;
  /** Callback when user submits feedback */
  onFeedback?: (id: string, feedback: 'correct' | 'false_positive') => void;
  /** RAG context summary for evaluation detail */
  contextSummary?: string;
  label?: string;
  detectorId?: string;
  source?: string;
  evidence?: string;
  analysisVersion?: string;
}

function parseRules(json?: string): string[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function AlertCard({
  id, classification, confidence, reason, severity,
  violatedRules, suggestedAction, turnNumber, timestamp,
  dismissed, onDismiss, userFeedback, onFeedback, contextSummary,
  label, detectorId, source, evidence, analysisVersion,
}: AlertCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [contextExpanded, setContextExpanded] = useState(false);
  const rules = parseRules(violatedRules);
  const severityClass = severity === 'critical'
    ? 'alert-card--critical'
    : severity === 'high'
      ? 'alert-card--high'
      : severity === 'medium'
        ? 'alert-card--medium'
        : 'alert-card--low';
  const hasFeedback = userFeedback != null;
  const verified = source !== 'legacy' && Boolean(evidence?.trim());

  return (
    <div className={`alert-card ${severityClass} ${dismissed ? 'alert-card--dismissed' : ''} ${verified ? 'alert-card--verified' : 'alert-card--legacy'}`}>
      <div className="alert-card__header">
        <span className={`severity-badge severity-badge--${severity}`}>
          {severity.toUpperCase()}
        </span>
        <span className="alert-card__classification">{label || formatClassification(classification)}</span>
        <span className={`alert-card__provenance ${verified ? 'alert-card__provenance--verified' : ''}`}>
          {verified ? 'Verified' : 'Legacy'}
        </span>
        <span className="alert-card__confidence">{Math.round(confidence * 100)}%</span>
        <span className="alert-card__time">{new Date(timestamp).toLocaleTimeString()}</span>
      </div>

      <button
        type="button"
        className="alert-card__reason"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
      >
        {expanded ? reason : reason.slice(0, 150) + (reason.length > 150 ? '...' : '')}
      </button>

      {expanded && suggestedAction && (
        <div className="alert-card__action">
          <strong>Suggested:</strong> {suggestedAction}
        </div>
      )}

      {expanded && rules.length > 0 && (
        <div className="alert-card__rules">
          <strong>Violated rules:</strong> {rules.join(', ')}
        </div>
      )}

      {expanded && evidence && (
        <div className="alert-card__evidence">
          <strong>Evidence{detectorId ? ` · ${detectorId}` : ''}</strong>
          <p>{evidence}</p>
          {analysisVersion && <span>{analysisVersion}</span>}
        </div>
      )}

      {/* RAG context toggle */}
      {contextSummary && (
        <div className="alerts-tab__context">
          <button
            className="alerts-tab__context-toggle"
            onClick={() => setContextExpanded(!contextExpanded)}
          >
            {contextExpanded ? 'Hide' : 'Show'} evaluation context
          </button>
          {contextExpanded && (
            <div className="alerts-tab__context-detail">
              <p className="alerts-tab__context-text">{contextSummary}</p>
            </div>
          )}
        </div>
      )}

      <div className="alert-card__footer">
        <span className="alert-card__turn">Turn #{turnNumber}</span>
        <div className="alert-card__actions">
          {/* Feedback buttons */}
          {onFeedback && !dismissed && verified && (
            <div className="alert-card__feedback">
              <button
                className={`feedback-btn ${userFeedback === 'correct' ? 'feedback-btn--confirmed' : ''}`}
                onClick={() => !hasFeedback && onFeedback(id, 'correct')}
                disabled={hasFeedback}
                title={hasFeedback ? 'Feedback submitted' : 'This alert was correct'}
              >
                {userFeedback === 'correct' ? '\u2713 Correct' : 'Correct'}
              </button>
              <button
                className={`feedback-btn ${userFeedback === 'false_positive' ? 'feedback-btn--fp' : ''}`}
                onClick={() => !hasFeedback && onFeedback(id, 'false_positive')}
                disabled={hasFeedback}
                title={hasFeedback ? 'Feedback submitted' : 'This was a false positive'}
              >
                {userFeedback === 'false_positive' ? '\u2713 False positive' : 'False positive'}
              </button>
            </div>
          )}
          {!dismissed && (
            <button className="btn btn-sm btn-secondary" onClick={() => onDismiss(id)}>
              Dismiss
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
