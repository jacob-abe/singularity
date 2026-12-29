import { useState, useEffect, useCallback } from 'react';
import type { LicenseStatusData } from '../../shared/types';

const PRO_FEATURES = [
  'intervention',
  'notifications',
  'reports',
  'plan-tracking',
  'rules-editor',
  'pill-ui',
  'safety-gate',
] as const;

export type ProFeature = typeof PRO_FEATURES[number];

const FEATURE_LABELS: Record<ProFeature, string> = {
  'intervention': 'Terminal Intervention',
  'notifications': 'macOS Notifications',
  'reports': 'Session Reports & Insights',
  'plan-tracking': 'Plan Tracking & Deviation Alerts',
  'rules-editor': 'Rules as Markdown Editor',
  'pill-ui': 'Floating Pill UI',
  'safety-gate': 'Command Safety Gate',
};

export function getFeatureLabel(feature: ProFeature): string {
  return FEATURE_LABELS[feature];
}

// Custom event for showing upgrade modal
const UPGRADE_EVENT = 'singularity:show-upgrade';

export function onUpgradeRequest(callback: (feature: ProFeature) => void): () => void {
  const handler = (e: Event) => callback((e as CustomEvent<ProFeature>).detail);
  window.addEventListener(UPGRADE_EVENT, handler);
  return () => window.removeEventListener(UPGRADE_EVENT, handler);
}

export function useProGate(): {
  isPro: boolean;
  canUse: (feature: ProFeature) => boolean;
  showUpgrade: (feature: ProFeature) => void;
} {
  const [status, setStatus] = useState<LicenseStatusData | null>(null);

  useEffect(() => {
    window.singularity.license.getStatus().then(setStatus);
  }, []);

  const isPro = status?.tier === 'pro' && status?.status === 'valid';

  const canUse = useCallback(
    (feature: ProFeature) => isPro,
    [isPro],
  );

  const showUpgrade = useCallback((feature: ProFeature) => {
    window.dispatchEvent(new CustomEvent<ProFeature>(UPGRADE_EVENT, { detail: feature }));
  }, []);

  return { isPro, canUse, showUpgrade };
}
