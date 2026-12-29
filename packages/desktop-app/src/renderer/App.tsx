import React, { useMemo } from 'react';
import { AppProvider, useApp } from './context/AppContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Sidebar } from './components/Sidebar';
import { SessionDetail } from './components/SessionDetail';
import { SettingsPanel } from './components/SettingsPanel';
import { OnboardingWizard } from './components/OnboardingWizard';
import { InterventionComposer } from './components/InterventionComposer';
import { InsightsPage } from './components/InsightsPage';
import { RulesPage } from './components/RulesPage';
import { OverviewPage } from './components/OverviewPage';
import { UpgradeModal } from './components/UpgradeModal';
import { ProGate } from './components/ProGate';
import { KnowledgeView } from './components/KnowledgeView';

function AppContent() {
  const { state, dispatch } = useApp();
  const isRunning = state.monitorStatus?.running || false;
  const supervision = useMemo(() => {
    if (!isRunning) {
      return { label: 'Paused', detail: 'Session watching is off', tone: 'muted' } as const;
    }
    if (!state.llmStatus) {
      return { label: 'Starting analysis', detail: 'Connecting to the local model', tone: 'live' } as const;
    }
    if (state.llmStatus.warmingUp) {
      return { label: 'Warming up', detail: 'The local model is reachable and completing its readiness check', tone: 'live' } as const;
    }
    if (state.llmStatus.available) {
      return { label: 'Supervising', detail: 'Local analysis is ready', tone: 'verified' } as const;
    }
    return { label: 'Watching only', detail: 'Local analysis is unavailable', tone: 'warning' } as const;
  }, [isRunning, state.llmStatus]);

  const handleOnboardingComplete = () => {
    dispatch({ type: 'SET_ONBOARDING_COMPLETED', completed: true });
  };

  // Show onboarding wizard if not completed
  if (!state.onboardingCompleted) {
    return <OnboardingWizard onComplete={handleOnboardingComplete} />;
  }

  return (
    <div className="app-container">
      {/* Title bar */}
      <div className="titlebar">
        <div aria-hidden="true" />
        <div className="titlebar-brand">
          <span className="titlebar-mark" aria-hidden="true"><span /></span>
          <span className="titlebar-title">Singularity</span>
        </div>
        <div className="titlebar-status" title={supervision.detail} aria-label={`${supervision.label}. ${supervision.detail}`}>
          <span className={`supervision-state__dot supervision-state__dot--${supervision.tone}`} />
          <span className="titlebar-status__label">{supervision.label}</span>
          {state.interventionMode && (
            <span className="titlebar-mode-badge">Auto-steer on</span>
          )}
        </div>
      </div>

      {/* Main layout: sidebar + content */}
      <div className="app-layout">
        <Sidebar />
        <div className="content-area">
          {state.showKnowledge ? (
            <ErrorBoundary componentName="KnowledgeView">
              <KnowledgeView />
            </ErrorBoundary>
          ) : state.showRules ? (
            <ProGate feature="rules-editor">
              <ErrorBoundary componentName="RulesPage">
                <RulesPage onClose={() => dispatch({ type: 'SET_SHOW_RULES', show: false })} />
              </ErrorBoundary>
            </ProGate>
          ) : state.showInsights ? (
            <ProGate feature="reports">
              <ErrorBoundary componentName="InsightsPage">
                <InsightsPage onClose={() => dispatch({ type: 'SET_SHOW_INSIGHTS', show: false })} />
              </ErrorBoundary>
            </ProGate>
          ) : state.showSettings ? (
            <ErrorBoundary componentName="SettingsPanel">
              <SettingsPanel />
            </ErrorBoundary>
          ) : state.selectedSessionId ? (
            <ErrorBoundary componentName="SessionDetail">
              <SessionDetail sessionId={state.selectedSessionId} />
            </ErrorBoundary>
          ) : (
            <OverviewPage />
          )}
        </div>
      </div>

      {/* Upgrade modal (listens for custom events from useProGate) */}
      <UpgradeModal />

      {/* Modal overlays */}
      {state.showInterventionComposer && state.pendingIntervention && (
        <InterventionComposer
          sessionId={state.selectedSessionId || state.pendingIntervention.session_id}
          classification={state.pendingIntervention.classification}
          confidence={state.pendingIntervention.confidence}
          reason={state.pendingIntervention.reason}
          turnNumber={state.pendingIntervention.turn_number}
          initialPrompt={state.pendingIntervention.suggested_action}
          onClose={() => dispatch({ type: 'SET_SHOW_INTERVENTION_COMPOSER', show: false })}
        />
      )}

    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary componentName="App">
      <AppProvider>
        <AppContent />
      </AppProvider>
    </ErrorBoundary>
  );
}
