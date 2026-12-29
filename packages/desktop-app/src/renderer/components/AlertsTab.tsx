import React from 'react';
import { useSessionAlerts } from '../hooks/useSessionAlerts';
import { AlertCard } from './AlertCard';
import { LoadingState, EmptyState } from './LoadingState';

interface AlertsTabProps {
  sessionId: string;
}

export function AlertsTab({ sessionId }: AlertsTabProps) {
  const {
    activeAlerts, legacyAlerts, dismissedAlerts, loading,
    handleDismiss, submitFeedback, feedbackMap, severityCounts,
  } = useSessionAlerts(sessionId);

  if (loading) {
    return (
      <div className="alerts-tab">
        <LoadingState message="Analyzing session..." sentinel="calm" />
      </div>
    );
  }

  if (activeAlerts.length === 0 && legacyAlerts.length === 0 && dismissedAlerts.length === 0) {
    return (
      <div className="alerts-tab">
        <EmptyState message="No findings were recorded for this session." sentinel="calm" />
      </div>
    );
  }

  return (
    <div className="alerts-tab">
      <div className="alerts-tab__header">
        <span className="alerts-tab__count">{activeAlerts.length} verified finding{activeAlerts.length !== 1 ? 's' : ''}</span>
        <div className="alerts-tab__breakdown">
          {severityCounts.critical > 0 && <span className="severity-badge severity-badge--critical">{severityCounts.critical} critical</span>}
          {severityCounts.high > 0 && <span className="severity-badge severity-badge--high">{severityCounts.high} high</span>}
          {severityCounts.medium > 0 && <span className="severity-badge severity-badge--medium">{severityCounts.medium} med</span>}
          {severityCounts.low > 0 && <span className="severity-badge severity-badge--low">{severityCounts.low} low</span>}
        </div>
      </div>

      <div className="alerts-tab__list">
        {activeAlerts.map((alert) => {
          const info = feedbackMap.get(alert.id);
          return (
            <AlertCard
              key={alert.id}
              id={alert.id}
              classification={alert.classification}
              confidence={alert.confidence}
              reason={alert.reason}
              severity={alert.severity}
              violatedRules={alert.violated_rules}
              suggestedAction={alert.suggested_action}
              turnNumber={alert.turn_number}
              timestamp={alert.timestamp}
              label={alert.label}
              detectorId={alert.detector_id}
              source={alert.source}
              evidence={alert.evidence}
              analysisVersion={alert.analysis_version}
              dismissed={false}
              onDismiss={handleDismiss}
              userFeedback={info?.feedback ?? null}
              onFeedback={submitFeedback}
              contextSummary={info?.contextSummary}
            />
          );
        })}
        {legacyAlerts.length > 0 && (
          <>
            <div className="alerts-tab__divider">Archived signals ({legacyAlerts.length}) · no stored evidence</div>
            {legacyAlerts.map((alert) => (
              <AlertCard
                key={alert.id}
                id={alert.id}
                classification={alert.classification}
                confidence={alert.confidence}
                reason={alert.reason}
                severity={alert.severity}
                turnNumber={alert.turn_number}
                timestamp={alert.timestamp}
                dismissed={false}
                source="legacy"
                onDismiss={handleDismiss}
              />
            ))}
          </>
        )}
        {dismissedAlerts.length > 0 && (
          <>
            <div className="alerts-tab__divider">Dismissed ({dismissedAlerts.length})</div>
            {dismissedAlerts.map((alert) => (
              <AlertCard
                key={alert.id}
                id={alert.id}
                classification={alert.classification}
                confidence={alert.confidence}
                reason={alert.reason}
                severity={alert.severity}
                turnNumber={alert.turn_number}
                timestamp={alert.timestamp}
                dismissed={true}
                onDismiss={handleDismiss}
              />
            ))}
          </>
        )}
      </div>
    </div>
  );
}
