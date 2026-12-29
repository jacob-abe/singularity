/**
 * IPC Handlers - thin orchestrator that delegates to domain-specific modules
 */

import { BrowserWindow } from 'electron';
import type { MonitorManager } from './monitor-manager';
import type { TrayManager } from './tray';
import type { InferenceManager } from './inference-manager';
import type { InterventionManager } from './intervention-manager';
import type { PillWindow } from './pill-window';
import type { UpdateManager } from './update-manager';
import type { InterruptionDispatcher } from './interruption-dispatcher';
import type { LLMClient } from '@singularity/llm';
import { registerSettingsHandlers } from './ipc/settings-handlers';
import { registerMonitorHandlers } from './ipc/monitor-handlers';
import { registerLlmHandlers } from './ipc/llm-handlers';
import { registerWindowHandlers } from './ipc/window-handlers';
import { registerDbHandlers } from './ipc/db-handlers';
import { registerInsightsHandlers } from './ipc/insights-handlers';
import { registerOnboardingHandlers } from './ipc/onboarding-handlers';
import { registerInterventionHandlers } from './ipc/intervention-handlers';
import { registerPillHandlers } from './ipc/pill-handlers';
import { registerSelfEvolutionHandlers } from './ipc/self-evolution-handlers';
import { registerLicenseHandlers } from './ipc/license-handlers';
import { registerSafetyHandlers } from './ipc/safety-handlers';
import { registerPaymentHandlers } from './ipc/payment-handlers';
import { registerUpdateHandlers } from './ipc/update-handlers';
import { registerToolsHandlers } from './ipc/tools-handlers';
import { registerKnowledgeHandlers } from './ipc/knowledge-handlers';
import type { KnowledgeService } from './knowledge-service';

export function setupIpcHandlers(
  mainWindow: BrowserWindow,
  monitorManager: MonitorManager,
  trayManager: TrayManager,
  inferenceManager: InferenceManager,
  interventionManager?: InterventionManager,
  pillWindow?: PillWindow,
  updateManager?: UpdateManager,
  interruptionDispatcher?: InterruptionDispatcher,
  safetyLLMClient?: LLMClient,
  knowledgeService?: KnowledgeService,
): void {
  registerSettingsHandlers({ inferenceManager });
  registerMonitorHandlers({ monitorManager, trayManager });
  registerLlmHandlers({ inferenceManager });
  registerWindowHandlers({ mainWindow });
  registerDbHandlers({ inferenceManager });
  registerInsightsHandlers();
  registerOnboardingHandlers({ mainWindow, monitorManager, inferenceManager });
  registerInterventionHandlers({ interventionManager, interruptionDispatcher });
  registerPillHandlers({ pillWindow });
  registerSelfEvolutionHandlers();
  registerLicenseHandlers();
  registerPaymentHandlers();
  registerSafetyHandlers({ llmClient: safetyLLMClient });
  registerToolsHandlers();
  if (knowledgeService) registerKnowledgeHandlers(knowledgeService);
  if (updateManager) {
    registerUpdateHandlers({ updateManager });
  }
}
