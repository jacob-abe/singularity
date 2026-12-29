import React, { useState, useEffect } from 'react';
import type { CommandDecisionData } from '../../shared/types';
import { LoadingState, EmptyState } from './LoadingState';

interface SafetyTabProps {
  sessionId: string;
}

function formatTimestamp(ts: string): string {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function decisionColor(decision: string): string {
  switch (decision) {
    case 'APPROVE': return 'safety-decision--approved';
    case 'BLOCK': return 'safety-decision--blocked';
    case 'ASK_USER': return 'safety-decision--asked';
    default: return '';
  }
}

function tierLabel(tier: number): string {
  switch (tier) {
    case 1: return 'Pattern (Safe)';
    case 2: return 'LLM';
    case 3: return 'Pattern (Block)';
    default: return `Tier ${tier}`;
  }
}

export function SafetyTab({ sessionId }: SafetyTabProps) {
  const [decisions, setDecisions] = useState<CommandDecisionData[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    window.singularity.safety.getDecisions(sessionId).then((data) => {
      setDecisions(data ?? []);
      setLoading(false);
    });
  }, [sessionId]);

  // Refresh periodically for active sessions
  useEffect(() => {
    const interval = setInterval(async () => {
      const data = await window.singularity.safety.getDecisions(sessionId);
      if (data) setDecisions(data);
    }, 5000);
    return () => clearInterval(interval);
  }, [sessionId]);

  if (loading) {
    return (
      <div className="safety-tab">
        <LoadingState message="Loading command decisions..." sentinel="calm" />
      </div>
    );
  }

  if (decisions.length === 0) {
    return (
      <div className="safety-tab">
        <EmptyState message="No command decisions recorded for this session." sentinel="calm" />
      </div>
    );
  }

  // Aggregate stats
  const approved = decisions.filter((d) => d.decision === 'APPROVE').length;
  const blocked = decisions.filter((d) => d.decision === 'BLOCK').length;
  const asked = decisions.filter((d) => d.decision === 'ASK_USER').length;
  const avgLatency = decisions.length > 0
    ? decisions.filter((d) => d.tier === 2).length
    : 0;

  return (
    <div className="safety-tab">
      {/* Aggregate stats bar */}
      <div className="safety-tab__stats">
        <span className="safety-stat safety-stat--approved">{approved} approved</span>
        <span className="safety-stat safety-stat--blocked">{blocked} blocked</span>
        <span className="safety-stat safety-stat--asked">{asked} asked</span>
        <span className="safety-stat safety-stat--total">{decisions.length} total</span>
        <span className="safety-stat safety-stat--llm">{avgLatency} LLM calls</span>
      </div>

      {/* Decision log */}
      <div className="safety-tab__list">
        {decisions.map((d) => (
          <div key={d.id ?? d.timestamp} className={`safety-card ${decisionColor(d.decision)}`}>
            <div className="safety-card__header">
              <span className={`safety-card__decision ${decisionColor(d.decision)}`}>
                {d.decision}
              </span>
              <span className="safety-card__tier">{tierLabel(d.tier)}</span>
              {d.confidence != null && d.tier === 2 && (
                <span className="safety-card__confidence">
                  {(d.confidence * 100).toFixed(0)}%
                </span>
              )}
              <span className="safety-card__time">{formatTimestamp(d.timestamp)}</span>
            </div>
            <div className="safety-card__command">
              <code>{d.command.length > 200 ? d.command.substring(0, 200) + '...' : d.command}</code>
            </div>
            <div className="safety-card__reason">{d.reason}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
