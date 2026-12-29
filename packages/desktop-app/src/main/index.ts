/**
 * Singularity - Main Electron process
 */

import { app, BrowserWindow, nativeImage, shell } from 'electron';
import * as path from 'path';
import { TrayManager } from './tray';
import { setupIpcHandlers } from './ipc-handlers';
import { MonitorManager } from './monitor-manager';
import { InferenceManager } from './inference-manager';
import { NotificationManager } from './notification-manager';
import { InterventionManager } from './intervention-manager';
import { CaffeineManager } from './caffeine-manager';
import { ShortcutManager } from './shortcuts';
import { PillWindow } from './pill-window';
import { store } from './store';
import { closeDbHandle, getDbHandle } from './db-handle';
import { runStartupDataTruth, startStatusSweep, stopStatusSweep } from './data-truth';
import { startSafetyServer, stopSafetyServer } from './safety-server';
import { installSafetyHook } from './hook-installer';
import { UpdateManager } from './update-manager';
import { SessionRegistry } from '@singularity/core';
import { DEFAULT_PORT, LLMClient } from '@singularity/llm';
import { EvalScheduler } from './eval-scheduler';
import { InterruptionDispatcher } from './interruption-dispatcher';
import { SessionOrchestrator } from './session-orchestrator';
import { CodexHistoryReconciler } from './codex-history-reconciler';
import { KnowledgeService } from './knowledge-service';

// Set app name before anything else
app.name = 'Singularity';

let mainWindow: BrowserWindow | null = null;
let trayManager: TrayManager | null = null;
let monitorManager: MonitorManager | null = null;
let inferenceManager: InferenceManager | null = null;
let notificationManager: NotificationManager | null = null;
let interventionManager: InterventionManager | null = null;
let caffeineManager: CaffeineManager | null = null;
let shortcutManager: ShortcutManager | null = null;
let pillWindow: PillWindow | null = null;
let updateManager: UpdateManager | null = null;
let knowledgeService: KnowledgeService | null = null;
let sessionRegistry: SessionRegistry | null = null;
let evalScheduler: EvalScheduler | null = null;
let interruptionDispatcher: InterruptionDispatcher | null = null;
let sessionOrchestrator: SessionOrchestrator | null = null;
let safetyLLMClient: LLMClient | null = null;
let codexHistoryReconciler: CodexHistoryReconciler | null = null;
let isQuitting = false;

const isDev = process.env.NODE_ENV === 'development';

function createWindow(): BrowserWindow {
  const iconPath = path.join(__dirname, '../../../assets/icon.png');
  let windowIcon: Electron.NativeImage | undefined;
  try {
    const img = nativeImage.createFromPath(iconPath);
    if (!img.isEmpty()) windowIcon = img;
  } catch { /* icon missing */ }

  mainWindow = new BrowserWindow({
    width: 1240,
    height: 780,
    minWidth: 720,
    minHeight: 600,
    title: 'Singularity',
    icon: windowIcon,
    show: true,
    frame: true,
    // macOS: hidden inset titlebar with custom traffic light position
    // Windows: hidden titlebar with native overlay controls (min/max/close)
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform === 'darwin' && {
      trafficLightPosition: { x: 15, y: 15 },
    }),
    ...(process.platform === 'win32' && {
      titleBarOverlay: {
        color: '#09090B',        // zinc-950 (Event Horizon background)
        symbolColor: '#ffffff',  // white window controls
        height: 36,
      },
    }),
    backgroundColor: '#09090B',
    webPreferences: {
      preload: path.join(__dirname, '../../preload/preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (isDev) {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools({ mode: 'right' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '../../renderer/index.html'));
  }

  // Allow Razorpay checkout popup to open in a new BrowserWindow
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.includes('razorpay.com') || url.includes('api.razorpay.com')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 500,
          height: 700,
          title: 'Razorpay Checkout',
          backgroundColor: '#09090B',
          autoHideMenuBar: true,
        },
      };
    }
    // Open other external links in system browser
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  return mainWindow;
}

async function initialize(): Promise<void> {
  // Clean up any stale LLM server from previous instance
  InferenceManager.cleanupStaleLLMServer();

  // Data truth: backfill session dates/status from real turn timestamps and
  // fix stuck-active rows from previous runs, then keep statuses honest with
  // a periodic sweep.
  try {
    const summary = runStartupDataTruth(getDbHandle());
    console.log('[Main] Data-truth backfill:', summary);
  } catch (e) {
    console.warn('[Main] Data-truth backfill failed:', e);
  }
  startStatusSweep(getDbHandle(), () => mainWindow);

  // Create managers
  monitorManager = new MonitorManager();
  inferenceManager = new InferenceManager();
  notificationManager = new NotificationManager();
  interventionManager = new InterventionManager();
  caffeineManager = new CaffeineManager();
  shortcutManager = new ShortcutManager();
  sessionRegistry = new SessionRegistry();
  evalScheduler = new EvalScheduler(inferenceManager);
  interruptionDispatcher = new InterruptionDispatcher(sessionRegistry, interventionManager);
  sessionOrchestrator = new SessionOrchestrator(sessionRegistry, evalScheduler, interruptionDispatcher);
  safetyLLMClient = new LLMClient(DEFAULT_PORT);
  knowledgeService = new KnowledgeService(getDbHandle(), undefined, safetyLLMClient);

  // Create main window
  createWindow();
  monitorManager.setMainWindow(mainWindow!);
  inferenceManager.setMainWindow(mainWindow!);
  notificationManager.setMainWindow(mainWindow!);
  interventionManager.setMainWindow(mainWindow!);
  interruptionDispatcher.setMainWindow(mainWindow!);
  sessionOrchestrator.setMainWindow(mainWindow!);

  // Reconcile the complete active + archived Codex corpus on every launch,
  // regardless of whether live monitoring is enabled. This is CPU/IO-heavy,
  // so it runs in a one-shot worker after the window exists. Monitor startup
  // waits on the same promise to avoid two concurrent history writers.
  codexHistoryReconciler = new CodexHistoryReconciler();
  const codexHistoryReady = codexHistoryReconciler.run()
    .then(({ result, durationMs }) => {
      console.log('[Main] Codex history reconciled:', { ...result, durationMs });
      monitorManager?.notifyStatusChange(
        `Session history reconciled: ${result.rootSessions} task${result.rootSessions === 1 ? '' : 's'}, `
        + `${result.childSessions} agent branch${result.childSessions === 1 ? '' : 'es'}`,
      );
    })
    .catch((error) => {
      console.warn('[Main] Codex history reconciliation failed:', error);
      // A status-change intentionally triggers a renderer refresh even after a
      // partial/best-effort pass, while the monitor remains available.
      monitorManager?.notifyStatusChange('Session history reconciliation finished with an error');
    });
  monitorManager.setStartupBarrier(codexHistoryReady);

  // Wire inference manager dependencies
  inferenceManager.setNotificationManager(notificationManager);
  inferenceManager.setInterventionManager(interventionManager);
  inferenceManager.setInterruptionDispatcher(interruptionDispatcher);
  inferenceManager.setEvalScheduler(evalScheduler);
  inferenceManager.setCaffeineManager(caffeineManager);

  // Wire monitor events to inference thread and caffeine
  monitorManager.setInferenceManager(inferenceManager);
  monitorManager.setSessionOrchestrator(sessionOrchestrator);
  monitorManager.setCaffeineManager(caffeineManager);

  // Create pill window (Pro only)
  const license = getDbHandle().getLicense();
  const isPro = license?.tier === 'pro' && license?.status === 'valid';
  if (isPro) {
    pillWindow = new PillWindow();
    pillWindow.create();
    monitorManager.setPillWindow(pillWindow);
    inferenceManager.setPillWindow(pillWindow);
  }

  // Create tray
  trayManager = new TrayManager(mainWindow!, monitorManager);
  if (pillWindow) trayManager.setPillWindow(pillWindow);
  trayManager.create();

  // Register global shortcuts
  shortcutManager.register({
    mainWindow: mainWindow!,
    pillWindow: pillWindow ?? undefined,
    onToggleInterventionMode: () => {
      const mode = store.get('interventionMode', false);
      mainWindow?.webContents.send('intervention-mode-changed', mode);
    },
    onForceIntervene: () => {
      mainWindow?.webContents.send('force-intervene');
    },
  });

  // Create update manager
  updateManager = new UpdateManager();
  updateManager.setMainWindow(mainWindow!);
  updateManager.initialize();

  // Setup IPC handlers
  setupIpcHandlers(
    mainWindow!,
    monitorManager,
    trayManager,
    inferenceManager,
    interventionManager,
    pillWindow ?? undefined,
    updateManager,
    interruptionDispatcher,
    safetyLLMClient ?? undefined,
    knowledgeService,
  );

  // Start inference thread (runs supervisor even without LLM)
  try {
    await inferenceManager.start();
  } catch (e) {
    console.warn('[Main] Failed to start inference thread:', e);
  }

  // Build the fresh project/repository-scoped graph after session history is
  // reconciled. The legacy Codex compiler is intentionally not started.
  void codexHistoryReady.then(async () => {
    if (isQuitting) return;
    try {
      const dashboard = await knowledgeService?.dashboard();
      if (!dashboard?.lastRebuiltAt
        || dashboard.staleNodes > 0
        || dashboard.totalSessions !== dashboard.capturedSessions + dashboard.failedSessions + dashboard.unresolvedSessions) {
        await knowledgeService?.rebuild();
      }
      knowledgeService?.startAutoMaintenance();
    } catch (e) {
      console.warn('[Main] Knowledge graph initialization failed:', e);
    }
  });

  // Auto-start monitor if enabled
  if (store.get('monitorEnabled', false)) {
    // Do not await this on Electron's startup path. Re-check the preference
    // after reconciliation in case the user disabled monitoring while the
    // worker was running.
    void codexHistoryReady.then(async () => {
      if (isQuitting || !store.get('monitorEnabled', false)) return;
      try {
        const result = await monitorManager?.start();
        if (result && !result.success) {
          console.warn('[Main] Failed to auto-start monitor:', result.error);
        }
      } catch (e) {
        console.warn('[Main] Failed to auto-start monitor:', e);
      }
    });
  }

  // Start safety gate if enabled
  if (store.get('safetyGateEnabled', true)) {
    try {
      await startSafetyServer({ llmClient: safetyLLMClient });
      installSafetyHook();
    } catch (e) {
      console.warn('[Main] Failed to start safety gate:', e);
    }
  }
}

// macOS: Set dock icon and hide if configured
app.on('ready', () => {
  if (process.platform === 'darwin') {
    const iconPath = path.join(__dirname, '../../../assets/icon.png');
    try {
      const icon = nativeImage.createFromPath(iconPath);
      if (!icon.isEmpty()) {
        app.dock.setIcon(icon);
      }
    } catch { /* icon file missing — use default */ }

    const showInDock = store.get('showInDock', true);
    if (!showInDock) {
      app.dock.hide();
    }
  }
});

// Handle single instance
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// App lifecycle
app.whenReady().then(initialize);

app.on('window-all-closed', () => {
  // Don't quit on window close - we have a tray icon
});

app.on('activate', () => {
  if (mainWindow) {
    mainWindow.show();
  }
});

app.on('before-quit', (event) => {
  if (!isQuitting) {
    isQuitting = true;
    event.preventDefault();
    shortcutManager?.unregister();
    caffeineManager?.destroy();
    pillWindow?.destroy();
    const cleanup = async () => {
      knowledgeService?.stopAutoMaintenance();
      if (codexHistoryReconciler) {
        await codexHistoryReconciler.stop();
      }
      if (monitorManager) {
        await monitorManager.stop();
      }
      if (inferenceManager) {
        await inferenceManager.stop();
      }
      stopSafetyServer();
      stopStatusSweep();
      trayManager?.destroy();
      closeDbHandle();
      app.quit();
    };
    cleanup().catch(() => app.quit());
  }
});
