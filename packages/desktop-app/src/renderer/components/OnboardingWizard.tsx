import React, { useState, useEffect, useCallback } from 'react';
import type { HardwareInfo, ConnectionStatus, ToolConnectionStatus } from '../../shared/types';
import { SentinelMascot } from './SentinelMascot';
import { ToolConnectionsPanel } from './ToolConnectionsPanel';
import { getToolPresentation } from '../lib/toolPresentation';

interface OnboardingWizardProps {
  onComplete: () => void;
}

export function OnboardingWizard({ onComplete }: OnboardingWizardProps) {
  const [step, setStep] = useState(0);

  // Step 2 state
  const [ruleFiles, setRuleFiles] = useState<string[]>([]);
  const [ruleCount, setRuleCount] = useState(0);

  // Step 3 state
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [modelDownloaded, setModelDownloaded] = useState(false);

  // Step 4 state
  const [connection, setConnection] = useState<ConnectionStatus | null>(null);
  const [toolConnections, setToolConnections] = useState<ToolConnectionStatus[]>([]);
  const [verifying, setVerifying] = useState(false);

  // Load hardware info when reaching step 3
  useEffect(() => {
    if (step === 2) {
      window.singularity.onboarding.getHardwareInfo().then(setHardware);
    }
    if (step === 4) {
      handleVerify();
    }
  }, [step]);

  const handlePickFiles = useCallback(async () => {
    const paths = await window.singularity.onboarding.pickFiles();
    if (paths.length > 0) {
      setRuleFiles(paths);
      const result = await window.singularity.onboarding.loadRulesFiles(paths);
      setRuleCount(result.count);
    }
  }, []);

  const handleDownloadModel = useCallback(async () => {
    if (!hardware) return;
    setDownloading(true);
    setDownloadProgress(0);

    const cleanup = window.singularity.llm.onSupervisorEvent((data) => {
      if (data.message?.includes('Download') && data.data) {
        const progress = (data.data as Record<string, unknown>).progress;
        if (typeof progress === 'number') {
          setDownloadProgress(progress);
          if (progress >= 100) {
            setDownloading(false);
            setModelDownloaded(true);
          }
        }
      }
    });

    await window.singularity.llm.downloadModel(hardware.recommendedModel);

    return () => cleanup();
  }, [hardware]);

  const handleVerify = useCallback(async () => {
    setVerifying(true);
    const [status, tools] = await Promise.all([
      window.singularity.onboarding.verifyConnection(),
      window.singularity.onboarding.detectTools(),
    ]);
    setConnection(status);
    setToolConnections(tools);
    setVerifying(false);
  }, []);

  const handleComplete = useCallback(async () => {
    await window.singularity.settings.save({
      onboardingCompleted: true,
      onboardingStep: 5,
    });
    onComplete();
  }, [onComplete]);

  const canNext = () => {
    if (step === 0) return true;
    if (step === 1) return true; // rules are optional
    if (step === 2) return !downloading && modelDownloaded; // model is required
    if (step === 3) return true;
    if (step === 4) return true;
    return false;
  };

  const enabledTools = toolConnections.filter((tool) => tool.enabled);
  const hasPassingTool = enabledTools.some((tool) => tool.installed && tool.dataPathFound);

  return (
    <div className="onboarding-overlay">
      <div className="onboarding-card">
        {/* Step dots */}
        <div className="onboarding-dots">
          {[0, 1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className={`onboarding-dot ${step === i ? 'onboarding-dot--active' : ''} ${step > i ? 'onboarding-dot--done' : ''}`}
            />
          ))}
        </div>

        {/* Step 1: Welcome */}
        {step === 0 && (
          <div className="onboarding-step">
            <SentinelMascot state="calm" size={80} />
            <h2>Welcome to Singularity</h2>
            <p className="onboarding-step__desc">
              Singularity monitors AI coding sessions across your tools, classifying behavior,
              detecting drift from plans, and staging interventions to keep assistants on track.
            </p>
            <ul className="onboarding-features">
              <li>Multi-tool session monitoring and classification</li>
              <li>Alert system with configurable sensitivity</li>
              <li>Stage-only intervention mode for corrective prompts</li>
              <li>Cross-session learning and insights</li>
            </ul>
          </div>
        )}

        {/* Step 2: Ground Rules */}
        {step === 1 && (
          <div className="onboarding-step">
            <h2>Ground Rules</h2>
            <p className="onboarding-step__desc">
              Select markdown files containing your coding rules and guidelines.
              These are used to detect rule violations during sessions.
            </p>
            <button className="btn btn-primary" onClick={handlePickFiles} style={{ marginBottom: 16 }}>
              Select Rule Files
            </button>
            {ruleFiles.length > 0 && (
              <div className="onboarding-file-list">
                {ruleFiles.map((f, i) => (
                  <div key={i} className="onboarding-file-item">
                    {f.split('/').pop()}
                  </div>
                ))}
                <div className="onboarding-rule-count">
                  {ruleCount} rule{ruleCount !== 1 ? 's' : ''} loaded
                </div>
              </div>
            )}
          </div>
        )}

        {/* Step 3: Model Download (Required) */}
        {step === 2 && (
          <div className="onboarding-step">
            <h2>Local LLM Setup</h2>
            <p className="onboarding-step__desc">
              Singularity requires a local LLM for session supervision. Download the recommended
              model to get started.
            </p>
            {hardware && (
              <div className="onboarding-hardware">
                <div className="onboarding-hw-row">
                  <span>CPU</span>
                  <span>{hardware.cpuModel}</span>
                </div>
                <div className="onboarding-hw-row">
                  <span>Cores</span>
                  <span>{hardware.cpuCores}</span>
                </div>
                <div className="onboarding-hw-row">
                  <span>Memory</span>
                  <span>{hardware.totalMemoryGB} GB</span>
                </div>
                <div className="onboarding-hw-row">
                  <span>Recommended</span>
                  <span className="text-success">{hardware.recommendedModel}</span>
                </div>
              </div>
            )}
            {!downloading ? (
              <button className="btn btn-primary" onClick={handleDownloadModel} style={{ marginTop: 16 }}>
                Download Recommended Model
              </button>
            ) : (
              <div className="onboarding-progress">
                <div className="onboarding-progress__bar">
                  <div
                    className="onboarding-progress__fill"
                    style={{ width: `${downloadProgress}%` }}
                  />
                </div>
                <span className="onboarding-progress__text">{downloadProgress}%</span>
              </div>
            )}
          </div>
        )}

        {/* Step 4: Connect Tools */}
        {step === 3 && (
          <div className="onboarding-step">
            <h2>Connect Tools</h2>
            <p className="onboarding-step__desc">
              Choose which AI coding tools Singularity should monitor. You can change this later in Settings.
            </p>
            <ToolConnectionsPanel mode="onboarding" onConnectionsChange={setToolConnections} />
          </div>
        )}

        {/* Step 5: Verify Connections */}
        {step === 4 && (
          <div className="onboarding-step">
            <SentinelMascot state={hasPassingTool || connection?.claudeProjectsDir ? 'celebrating' : 'concerned'} size={64} />
            <h2>Verify Connections</h2>
            <p className="onboarding-step__desc">
              Checking that Singularity can read session data from enabled tools.
            </p>
            {verifying ? (
              <div className="onboarding-verifying">Verifying...</div>
            ) : connection ? (
              <div className="onboarding-checklist">
                {(enabledTools.length ? enabledTools : toolConnections).map((tool) => {
                  const pass = tool.installed && tool.dataPathFound;
                  const warn = tool.installed && !tool.dataPathFound;
                  return (
                    <div
                      key={tool.source}
                      className={`onboarding-check ${pass ? 'onboarding-check--pass' : warn ? 'onboarding-check--warn' : 'onboarding-check--fail'}`}
                    >
                      <span>{pass ? '\u2713' : warn ? '\u2014' : '\u2717'}</span>
                      {getToolPresentation(tool.source).label}: {pass ? 'session data accessible' : warn ? 'installed, no sessions found yet' : 'not detected'}
                    </div>
                  );
                })}
              </div>
            ) : null}
            <button className="btn btn-sm btn-secondary" onClick={handleVerify} style={{ marginTop: 12 }}>
              Re-check
            </button>
          </div>
        )}

        {/* Navigation */}
        <div className="onboarding-nav">
          {step > 0 && (
            <button className="btn btn-sm btn-secondary" onClick={() => setStep(step - 1)}>
              Back
            </button>
          )}
          <div style={{ flex: 1 }} />
          {step < 4 && step !== 2 && (
            <button className="btn btn-sm btn-secondary" onClick={handleComplete} style={{ marginRight: 8 }}>
              Skip
            </button>
          )}
          {step < 4 ? (
            <button className="btn btn-sm btn-primary" onClick={() => setStep(step + 1)} disabled={!canNext()}>
              Next
            </button>
          ) : (
            <button className="btn btn-sm btn-success" onClick={handleComplete}>
              Get Started
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
