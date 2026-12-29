/**
 * Intervention Manager - composes and delivers corrective prompts to Claude Code.
 * Supports both manual composer delivery and staged supervisor interventions.
 *
 * Auto mode: detect alert → compose prompt → find terminal → activate → paste
 *
 * Platform-specific operations (window activation, keystroke injection, permissions)
 * are delegated to the PlatformAdapter so this works on macOS and (future) Windows.
 */

import { BrowserWindow } from 'electron';
import { store } from './store';
import { IPC_CHANNELS } from '../shared/types';
import { getDbHandle } from './db-handle';
import { getPlatformAdapter } from './platforms';
import type { MacOSPlatformAdapter } from './platforms/macos';

interface AlertContext {
  classification: string;
  confidence: number;
  reason: string;
  severity: string;
  turnNumber: number;
  sessionId: string;
  violatedRules?: string[];
}

const TRIGGER_CLASSIFICATIONS = ['DEBUG_LOOP', 'PLAN_ABANDON', 'RULE_BREAK', 'BLOCKED', 'DRIFTING', 'SCOPE_CREEP'];

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export class InterventionManager {
  private mainWindow: BrowserWindow | null = null;
  /** Cooldown: don't auto-intervene more than once per 60s per session */
  private lastAutoIntervention = new Map<string, number>();
  private static readonly AUTO_COOLDOWN_MS = 60_000;

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  // ===========================================================================
  // Accessibility
  // ===========================================================================

  /**
   * Check if the app has the required permissions for terminal intervention.
   * On macOS, this is Accessibility permission. On Windows, always true.
   */
  static hasAccessibilityPermission(): boolean {
    const platform = getPlatformAdapter();
    return platform.hasRequiredPermissions();
  }

  /**
   * Prompt the user to grant required permissions.
   * On macOS, opens System Preferences to the Privacy pane.
   */
  static requestAccessibilityPermission(): boolean {
    const platform = getPlatformAdapter();
    // requestPermissions is async but the existing API is sync — fire and forget
    // (the macOS implementation underneath is actually synchronous)
    let result = false;
    if (process.platform === 'darwin') {
      // On macOS, systemPreferences.isTrustedAccessibilityClient(true) is sync
      result = platform.hasRequiredPermissions();
      if (!result) {
        platform.requestPermissions().catch(() => { /* ignore */ });
      }
    }
    return result;
  }

  // ===========================================================================
  // Should intervene
  // ===========================================================================

  /**
   * Gate auto-intervention on RULE SEVERITY + VERIFIED EVIDENCE, tuned by the
   * user's alert-sensitivity slider and the per-class sensitivity_offset.
   *
   * We deliberately do NOT gate on raw model confidence (the old 0.6 threshold
   * was uncalibrated and gameable). The score comes from the rule's severity
   * and whether the alert carries verified evidence; the user's controls then
   * shift the bar.
   *
   * @param classification the alert classification (must be a trigger class)
   * @param opts.severity  the rule severity ('high' | 'medium' | 'low')
   * @param opts.hasVerifiedEvidence true when the alert carries post-verified
   *        quoted evidence (Tier-1 gates and evidence-verified adjudications).
   */
  shouldIntervene(
    classification: string,
    opts: { severity?: string; hasVerifiedEvidence?: boolean } = {},
  ): boolean {
    if (!store.get('interventionMode', false)) return false;
    if (!TRIGGER_CLASSIFICATIONS.includes(classification)) return false;

    return this.passesSensitivityGate(classification, opts);
  }

  /**
   * Whether an alert of this classification/severity should surface a
   * notification. Same severity + sensitivity math as shouldIntervene, minus
   * the intervention-mode requirement.
   */
  shouldNotify(
    classification: string,
    opts: { severity?: string; hasVerifiedEvidence?: boolean } = {},
  ): boolean {
    return this.passesSensitivityGate(classification, opts);
  }

  /**
   * Core severity + sensitivity gate shared by shouldIntervene/shouldNotify.
   *
   * score  = severity base (high 0.9 / medium 0.6 / low 0.35), minus 0.2 when
   *          the alert lacks verified evidence.
   * bar    = 0.5, shifted DOWN by the sensitivity slider (−1..+1 → ±0.3) and
   *          the per-class sensitivity_offset (both: more sensitive ⇒ lower bar).
   * fires  when score >= bar and the class is not suppressed.
   */
  private passesSensitivityGate(
    classification: string,
    opts: { severity?: string; hasVerifiedEvidence?: boolean },
  ): boolean {
    const db = getDbHandle();
    const tuning = db.getAlertTuningForClassification(classification);
    if (tuning?.suppressed) return false;

    const severityBase: Record<string, number> = { high: 0.9, medium: 0.6, low: 0.35 };
    let score = severityBase[(opts.severity ?? 'medium').toLowerCase()] ?? 0.6;
    if (opts.hasVerifiedEvidence === false) score -= 0.2;

    const slider = clamp(store.get('alertSensitivity', 0), -1, 1); // −1..+1
    const offset = tuning?.sensitivity_offset ?? 0;
    const bar = 0.5 - slider * 0.3 - offset;

    return score >= bar;
  }

  // ===========================================================================
  // Prompt composition
  // ===========================================================================

  composePrompt(alert: AlertContext, rules?: string[]): string {
    const sections: string[] = [];

    sections.push(`[SINGULARITY INTERVENTION - ${alert.classification}]`);
    sections.push('');
    sections.push(`Context: At turn ${alert.turnNumber}, behavior classified as ${alert.classification} (${Math.round(alert.confidence * 100)}% confidence).`);
    sections.push('');
    sections.push(`Problem: ${alert.reason}`);
    sections.push('');

    switch (alert.classification) {
      case 'DEBUG_LOOP':
        sections.push('Guidance: You appear to be in a debug loop. Stop and reassess:');
        sections.push('1. What is the actual root cause?');
        sections.push('2. Try a fundamentally different approach.');
        sections.push('3. Run the test suite to establish a baseline.');
        break;
      case 'PLAN_ABANDON':
      case 'DRIFTING':
        sections.push('Guidance: You are drifting from the plan. Please:');
        sections.push('1. Re-read the original task/plan description.');
        sections.push('2. State which step you are on.');
        sections.push('3. Re-anchor before continuing.');
        break;
      case 'RULE_BREAK':
        sections.push('Guidance: A coding guideline was violated:');
        sections.push('1. Review the rule(s) listed below.');
        sections.push('2. Fix the violation before continuing.');
        break;
      case 'BLOCKED':
        sections.push('Guidance: You appear stuck. Consider:');
        sections.push('1. Ask the user for clarification.');
        sections.push('2. Break the problem into smaller steps.');
        sections.push('3. Search docs or examples.');
        break;
      case 'SCOPE_CREEP':
        sections.push('Guidance: You are expanding beyond the original scope:');
        sections.push('1. Stop adding features not explicitly requested.');
        sections.push('2. Focus on the current task only.');
        break;
      default:
        sections.push('Guidance: Review your current approach and ensure alignment with task goals.');
    }
    sections.push('');

    if (rules && rules.length > 0) {
      sections.push('Relevant rules:');
      for (const rule of rules.slice(0, 5)) {
        sections.push(`  - ${rule}`);
      }
      sections.push('');
    }

    return sections.join('\n');
  }

  // ===========================================================================
  // Terminal detection & activation
  // ===========================================================================

  /**
   * Find which terminal app is running a Claude process and return its name.
   * Falls back to checking which terminal apps are running.
   */
  private async findTerminalApp(): Promise<string | null> {
    const platform = getPlatformAdapter();

    // On macOS, use the dedicated findTerminalApp helper which preserves
    // the original behavior (check frontmost first, then scan running apps).
    if (process.platform === 'darwin') {
      return (platform as MacOSPlatformAdapter).findTerminalApp();
    }

    // On other platforms, check if the active window is a terminal
    const activeWindow = await platform.getActiveWindow();
    if (activeWindow) {
      return activeWindow.processName;
    }

    return null;
  }

  // ===========================================================================
  // Execute intervention
  // ===========================================================================

  /**
   * Execute an intervention by pasting text into the terminal.
   * 1. Find the terminal running Claude
   * 2. Activate it (bring to front)
   * 3. Paste via clipboard + keyboard shortcut
   * 4. Optionally press Return to submit
   */
  async executeIntervention(promptText: string, options: { submit: boolean }): Promise<void> {
    const platform = getPlatformAdapter();

    // Check permissions
    if (!platform.hasRequiredPermissions()) {
      await platform.requestPermissions();
      if (!platform.hasRequiredPermissions()) {
        throw new Error(
          process.platform === 'darwin'
            ? 'Accessibility permission required. Go to System Settings → Privacy & Security → Accessibility and enable Singularity (or Electron).'
            : 'Required permissions not available for intervention.'
        );
      }
    }

    // Find and activate the terminal
    const terminalApp = await this.findTerminalApp();
    if (terminalApp) {
      await platform.activateWindow(terminalApp);
      // Wait for the terminal to come to the front
      await new Promise(r => setTimeout(r, 400));
    }

    // Paste the intervention text
    await platform.pasteText(promptText);

    // Optionally press Enter to submit
    if (options.submit) {
      await platform.pressEnter();
    }
  }

  // ===========================================================================
  // Auto-intervention (stage-only legacy path)
  // ===========================================================================

  /**
   * Automatically compose a prompt and stage it in the terminal.
   * Called directly from handleClassification when shouldIntervene() is true.
   * Returns true if intervention was executed, false if skipped.
   */
  async autoIntervene(alert: AlertContext): Promise<boolean> {
    // Cooldown check
    const now = Date.now();
    const lastTime = this.lastAutoIntervention.get(alert.sessionId) || 0;
    if (now - lastTime < InterventionManager.AUTO_COOLDOWN_MS) {
      return false;
    }

    // Check accessibility
    if (!InterventionManager.hasAccessibilityPermission()) {
      // Notify the user to grant permissions instead of silently failing
      this.notifyAccessibilityNeeded();
      return false;
    }

    // Compose the prompt
    const prompt = this.composePrompt(alert, alert.violatedRules);

    try {
      // Execute: activate terminal and paste. Submission requires explicit user action.
      await this.executeIntervention(prompt, { submit: false });

      // Record in DB
      this.lastAutoIntervention.set(alert.sessionId, now);
      this.recordIntervention(
        alert.sessionId,
        undefined,
        prompt,
        'immediate',
        'type_only',
        alert.classification,
      );

      // Notify renderer that an auto-intervention happened
      this.sendAutoInterventionEvent(alert, prompt);

      return true;
    } catch (err) {
      // Notify renderer about the failure
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send(IPC_CHANNELS.SUPERVISOR_EVENT, {
          type: 'alert',
          sessionId: alert.sessionId,
          message: `Auto-intervention failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return false;
    }
  }

  private notifyAccessibilityNeeded(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(IPC_CHANNELS.SUPERVISOR_EVENT, {
        type: 'alert',
        message: 'Accessibility permission needed for auto-intervention. Go to System Settings → Privacy & Security → Accessibility.',
      });
    }
  }

  private sendAutoInterventionEvent(alert: AlertContext, prompt: string): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(IPC_CHANNELS.SUPERVISOR_EVENT, {
        type: 'alert',
        sessionId: alert.sessionId,
          message: `Intervention staged: ${alert.classification}`,
        data: {
          ...alert,
          autoIntervened: true,
          promptSent: prompt.slice(0, 200),
        },
      });
    }
  }

  // ===========================================================================
  // Record & track
  // ===========================================================================

  recordIntervention(
    sessionId: string,
    alertId: string | undefined,
    promptText: string,
    timing: 'immediate' | 'after_next_turn',
    delivery: 'type_only' | 'type_and_submit',
    classificationBefore: string
  ): number {
    const db = getDbHandle();
    return db.insertIntervention({
      session_id: sessionId,
      alert_id: alertId,
      prompt_text: promptText,
      timing,
      delivery,
      classification_before: classificationBefore,
      timestamp: new Date().toISOString(),
    });
  }

  trackEffectiveness(interventionId: number, classificationAfter: string): void {
    const db = getDbHandle();
    const effective = classificationAfter === 'ON_TRACK';
    db.updateInterventionEffectiveness(interventionId, effective, classificationAfter);
  }

  /**
   * Notify renderer to open intervention composer (manual mode fallback)
   */
  notifyComposer(alert: AlertContext): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(IPC_CHANNELS.SUPERVISOR_EVENT, {
        type: 'alert',
        sessionId: alert.sessionId,
        message: 'Intervention triggered',
        data: { ...alert, interventionTriggered: true },
      });
    }
  }
}
