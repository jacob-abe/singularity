import React, { useState, useCallback } from 'react';
import { LoadingState, EmptyState } from './LoadingState';
import {
  useInsightsData,
  type DateRange,
  type TrendDirection,
  type InsightCard,
  type SensitivityAdjustment,
} from '../hooks/useInsightsData';

interface InsightsPageProps {
  onClose: () => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round((seconds / 3600) * 10) / 10}h`;
}

function TrendArrow({ direction, label }: { direction: TrendDirection; label?: string }) {
  const symbols: Record<TrendDirection, string> = { up: '\u2191', down: '\u2193', flat: '\u2192' };
  return (
    <span className={`trend-arrow trend-arrow--${direction}`} title={label}>
      {symbols[direction]}
    </span>
  );
}

function fpRateClass(rate: number): string {
  if (rate >= 50) return 'rule-health__fp-rate--high';
  if (rate >= 25) return 'rule-health__fp-rate--medium';
  return 'rule-health__fp-rate--low';
}

function suggestionLabel(suggestion: string): string {
  switch (suggestion) {
    case 'lower_severity': return 'Lower severity';
    case 'raise_severity': return 'Raise severity';
    case 'disable': return 'Disable rule';
    default: return suggestion;
  }
}

const DATE_RANGE_OPTIONS: { value: DateRange; label: string }[] = [
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: 'all', label: 'All time' },
];

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function DateRangeFilter({
  value,
  onChange,
}: {
  value: DateRange;
  onChange: (range: DateRange) => void;
}) {
  return (
    <div className="insights-filter">
      {DATE_RANGE_OPTIONS.map((opt) => (
        <button
          key={opt.value}
          className={`insights-filter__btn${value === opt.value ? ' insights-filter__btn--active' : ''}`}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

function InsightCardComponent({ card }: { card: InsightCard }) {
  const severityIcon: Record<string, string> = {
    info: '\u2139\uFE0F',
    warning: '\u26A0',
    success: '\u2713',
  };

  return (
    <div className={`insight-card insight-card--${card.severity}`}>
      <div className="insight-card__header">
        <span className="insight-card__icon">{severityIcon[card.severity] || ''}</span>
        <span className="insight-card__title">{card.title}</span>
      </div>
      <p className="insight-card__description">{card.description}</p>
      {card.action && (
        <span className="insight-card__action">{card.action}</span>
      )}
    </div>
  );
}

function RuleHealthCard({
  adjustment,
  onApply,
  onDismiss,
}: {
  adjustment: SensitivityAdjustment;
  onApply: (ruleId: string, suggestion: string) => void;
  onDismiss: (ruleId: string) => void;
}) {
  return (
    <div className="rule-health__card">
      <div className="rule-health__header">
        <span className="rule-health__name" title={adjustment.ruleId}>
          {adjustment.ruleName}
        </span>
        <span className="rule-health__severity">{adjustment.currentSeverity}</span>
      </div>
      <div className="rule-health__stats">
        <span className={`rule-health__fp-rate ${fpRateClass(adjustment.confidence * 100)}`}>
          Confidence: {Math.round(adjustment.confidence * 100)}%
        </span>
      </div>
      <div className="rule-health__suggestion">
        <strong>{suggestionLabel(adjustment.suggestion)}</strong>
        <span className="rule-health__reason">{adjustment.reason}</span>
      </div>
      <div className="rule-health__actions">
        <button
          className="btn btn-sm btn-primary"
          onClick={() => onApply(adjustment.ruleId, adjustment.suggestion)}
        >
          Apply
        </button>
        <button
          className="btn btn-sm btn-secondary"
          onClick={() => onDismiss(adjustment.ruleId)}
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export function InsightsPage({ onClose }: InsightsPageProps) {
  const {
    loading,
    stats,
    violatedRules,
    patterns,
    effectiveness,
    trends,
    insightCards,
    ruleAdjustments,
    dateRange,
    setDateRange,
    handleApplyPattern,
    handleApplyAdjustment,
    handleDismissAdjustment,
    searchQuery,
    setSearchQuery,
    searchResults,
    handleSearch,
  } = useInsightsData();

  const maxRuleCount = violatedRules.length > 0 ? violatedRules[0].count : 1;

  // Expand/collapse state for sections
  const [ruleHealthExpanded, setRuleHealthExpanded] = useState(true);

  const handleSearchKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') handleSearch();
    },
    [handleSearch],
  );

  // ----------------------------------
  // Loading state
  // ----------------------------------

  if (loading) {
    return (
      <div className="insights-page">
        <div className="insights-page__header">
          <h2 className="insights-page__title">Insights</h2>
          <button className="btn btn-sm btn-secondary" onClick={onClose}>Close</button>
        </div>
        <LoadingState message="Loading insights..." />
      </div>
    );
  }

  // ----------------------------------
  // Empty state
  // ----------------------------------

  const hasData = stats !== null || violatedRules.length > 0 || patterns.length > 0;

  if (!hasData) {
    return (
      <div className="insights-page">
        <div className="insights-page__header">
          <h2 className="insights-page__title">Insights</h2>
          <button className="btn btn-sm btn-secondary" onClick={onClose}>Close</button>
        </div>
        <EmptyState message="Insights build up as you use Singularity across sessions." />
      </div>
    );
  }

  // ----------------------------------
  // Full render
  // ----------------------------------

  return (
    <div className="insights-page">
      {/* Header + date filter */}
      <div className="insights-page__header">
        <h2 className="insights-page__title">Insights</h2>
        <div className="insights-page__header-actions">
          <DateRangeFilter value={dateRange} onChange={setDateRange} />
          <button className="btn btn-sm btn-secondary" onClick={onClose}>Close</button>
        </div>
      </div>

      {/* Actionable insight cards */}
      {insightCards.length > 0 && (
        <div className="insights-section">
          <div className="insights-section__title">Actionable Insights</div>
          <div className="insights-cards">
            {insightCards.map((card) => (
              <InsightCardComponent key={card.id} card={card} />
            ))}
          </div>
        </div>
      )}

      {/* Stats cards with trend arrows */}
      {stats && (
        <div className="insights-stats">
          <div className="insights-stat-card">
            <div className="insights-stat-card__value">
              {stats.totalSessions}
              {trends && (
                <TrendArrow
                  direction={trends.sessionsPerPeriod.direction}
                  label={`Previous period: ${trends.sessionsPerPeriod.prev}`}
                />
              )}
            </div>
            <div className="insights-stat-card__label">Sessions</div>
          </div>
          <div className="insights-stat-card">
            <div className="insights-stat-card__value">{stats.totalTurns}</div>
            <div className="insights-stat-card__label">Total Turns</div>
          </div>
          <div className="insights-stat-card">
            <div className="insights-stat-card__value">{formatDuration(stats.avgDuration)}</div>
            <div className="insights-stat-card__label">Avg Duration</div>
          </div>
          <div className="insights-stat-card">
            <div className="insights-stat-card__value">
              {stats.avgPlanCompletion}%
              {trends && (
                <TrendArrow
                  direction={trends.avgPlanCompletion.direction}
                  label={`Previous period: ${trends.avgPlanCompletion.prev}%`}
                />
              )}
            </div>
            <div className="insights-stat-card__label">Plan Completion</div>
          </div>
          <div className="insights-stat-card">
            <div className="insights-stat-card__value">{stats.avgCodexAdherence}%</div>
            <div className="insights-stat-card__label">Codex Adherence</div>
          </div>
          {trends && (
            <div className="insights-stat-card">
              <div className="insights-stat-card__value">
                {trends.alertFrequency.value}
                <TrendArrow
                  direction={trends.alertFrequency.direction}
                  label={`Previous period: ${trends.alertFrequency.prev}`}
                />
              </div>
              <div className="insights-stat-card__label">Alerts</div>
            </div>
          )}
        </div>
      )}

      {/* Patterns detected */}
      {patterns.length > 0 && (
        <div className="insights-section">
          <div className="insights-section__title">Patterns Detected</div>
          <div className="insights-patterns">
            {patterns.map((p) => (
              <div
                key={p.id}
                className={`insights-pattern-card ${p.applied ? 'insights-pattern-card--applied' : ''}`}
              >
                <div className="insights-pattern-card__type">
                  {p.pattern_type.replace(/_/g, ' ')}
                </div>
                <div className="insights-pattern-card__desc">{p.description}</div>
                {p.suggestion && (
                  <div className="insights-pattern-card__suggestion">{p.suggestion}</div>
                )}
                <div className="insights-pattern-card__footer">
                  <span>
                    Frequency: {p.frequency} | Sessions: {p.sessions_observed}
                  </span>
                  {!p.applied ? (
                    <button
                      className="btn btn-sm btn-primary"
                      onClick={() => handleApplyPattern(p.id)}
                    >
                      Apply
                    </button>
                  ) : (
                    <span className="text-success">Applied</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Most violated rules - CSS bar chart */}
      {violatedRules.length > 0 && (
        <div className="insights-section">
          <div className="insights-section__title">Most Violated Rules</div>
          <div className="insights-bar-chart">
            {violatedRules.map((r, i) => (
              <div key={i} className="insights-bar-row">
                <div className="insights-bar-label" title={r.rule}>
                  {r.rule}
                </div>
                <div className="insights-bar-track">
                  <div
                    className="insights-bar-fill"
                    style={{ width: `${(r.count / maxRuleCount) * 100}%` }}
                  />
                </div>
                <div className="insights-bar-count">{r.count}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Rule Health Dashboard (Self-Evolution) */}
      {ruleAdjustments.length > 0 && (
        <div className="insights-section">
          <div
            className="insights-section__title insights-section__title--collapsible"
            onClick={() => setRuleHealthExpanded(!ruleHealthExpanded)}
          >
            Rule Health
            <span className="insights-section__toggle">
              {ruleHealthExpanded ? '\u25BC' : '\u25B6'}
            </span>
          </div>
          {ruleHealthExpanded && (
            <div className="rule-health">
              {ruleAdjustments.map((adj) => (
                <RuleHealthCard
                  key={adj.ruleId}
                  adjustment={adj}
                  onApply={handleApplyAdjustment}
                  onDismiss={handleDismissAdjustment}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Intervention effectiveness */}
      {effectiveness && effectiveness.total > 0 && (
        <div className="insights-section">
          <div className="insights-section__title">Intervention Effectiveness</div>
          <div className="insights-effectiveness">
            <div className="insights-stat-card">
              <div className="insights-stat-card__value">{effectiveness.total}</div>
              <div className="insights-stat-card__label">Total</div>
            </div>
            <div className="insights-stat-card">
              <div className="insights-stat-card__value">{effectiveness.effective}</div>
              <div className="insights-stat-card__label">Effective</div>
            </div>
            <div className="insights-stat-card">
              <div className="insights-stat-card__value">{effectiveness.rate}%</div>
              <div className="insights-stat-card__label">Success Rate</div>
            </div>
          </div>
        </div>
      )}

      {/* Knowledge base search */}
      <div className="insights-section">
        <div className="insights-section__title">Knowledge Base</div>
        <div className="insights-search">
          <input
            type="text"
            placeholder="Search explainers across all sessions..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            className="sidebar__search"
            style={{ marginBottom: 8 }}
          />
          <button className="btn btn-sm btn-primary" onClick={handleSearch}>
            Search
          </button>
        </div>
        {searchResults.length > 0 && (
          <div className="insights-search-results">
            {(searchResults as Array<{ title: string; content: string; session_id: string }>).map(
              (r, i) => (
                <div key={i} className="insights-search-result">
                  <div className="insights-search-result__title">{r.title}</div>
                  <div className="insights-search-result__content">
                    {r.content.slice(0, 200)}...
                  </div>
                </div>
              ),
            )}
          </div>
        )}
      </div>
    </div>
  );
}
