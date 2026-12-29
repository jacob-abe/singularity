/**
 * IPC handlers for onboarding flow (hardware check, connection verify, rules loading)
 */

import { ipcMain, BrowserWindow, dialog } from 'electron';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { IPC_CHANNELS, type HardwareInfo, type ConnectionStatus } from '../../shared/types';
import type { MonitorManager } from '../monitor-manager';
import type { InferenceManager } from '../inference-manager';
import { getDbHandle } from '../db-handle';
import { parseMarkdownRules } from '@singularity/rules';
import { getRecommendedModel } from '@singularity/llm';

interface OnboardingDeps {
  mainWindow: BrowserWindow;
  monitorManager: MonitorManager;
  inferenceManager: InferenceManager;
}

export function registerOnboardingHandlers({ mainWindow, monitorManager, inferenceManager }: OnboardingDeps): void {
  ipcMain.handle(IPC_CHANNELS.GET_HARDWARE_INFO, (): HardwareInfo => {
    const cpus = os.cpus();
    const totalMem = os.totalmem();
    const memGB = Math.round(totalMem / (1024 * 1024 * 1024) * 10) / 10;
    const cores = cpus.length;

    const recommended = getRecommendedModel(memGB);
    const recommendedModel = recommended.id;

    return {
      cpuModel: cpus[0]?.model || 'Unknown',
      cpuCores: cores,
      totalMemoryGB: memGB,
      arch: os.arch(),
      platform: os.platform(),
      recommendedModel,
    };
  });

  ipcMain.handle(IPC_CHANNELS.VERIFY_CONNECTION, (): ConnectionStatus => {
    const claudeDir = path.join(os.homedir(), '.claude', 'projects');
    const claudeProjectsDir = fs.existsSync(claudeDir);
    let jsonlAccess = false;
    let activeSessionDetected = false;

    if (claudeProjectsDir) {
      try {
        // Check for any .jsonl files
        const walkForJsonl = (dir: string, depth = 0): boolean => {
          if (depth > 3) return false;
          try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
              if (entry.isFile() && entry.name.endsWith('.jsonl')) return true;
              if (entry.isDirectory() && depth < 3) {
                if (walkForJsonl(path.join(dir, entry.name), depth + 1)) return true;
              }
            }
          } catch { /* permission error */ }
          return false;
        };
        jsonlAccess = walkForJsonl(claudeDir);
        // Check if monitor has active sessions
        activeSessionDetected = (monitorManager.getStatus().sessionCount || 0) > 0;
      } catch { /* ignore */ }
    }

    return { claudeProjectsDir, jsonlAccess, activeSessionDetected };
  });

  ipcMain.handle(IPC_CHANNELS.LOAD_RULES_FILES, (_event, paths: string[]) => {
    let count = 0;
    const db = getDbHandle();
    for (const p of paths) {
      try {
        // Parse markdown and save rules to DB
        const content = fs.readFileSync(p, 'utf-8');
        const parsed = parseMarkdownRules(content, p);
        for (const rule of parsed) {
          db.upsertRule({
            id: rule.id,
            name: rule.name,
            description: rule.description || undefined,
            category: rule.category,
            detection_method: rule.detectionMethod,
            pattern: rule.pattern || undefined,
            source_file: rule.sourceFile || p,
            enabled: 1,
          });
          count++;
        }
        // Also send to worker thread for live classification
        inferenceManager.loadRules(p);
      } catch { /* skip invalid */ }
    }
    return { count };
  });

  ipcMain.handle(IPC_CHANNELS.PICK_FILES, async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    return result.filePaths;
  });
}
