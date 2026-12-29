/**
 * IPC handlers for LLM / inference server control via Ollama
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS, type LLMStatusData } from '../../shared/types';
import type { InferenceManager } from '../inference-manager';
import { getLLMStatus, getDownloadedModels, deleteModel, AVAILABLE_MODELS } from '@singularity/llm';
import type { ModelCatalogEntry } from '../../shared/types';

interface LlmDeps {
  inferenceManager: InferenceManager;
}

export function registerLlmHandlers({ inferenceManager }: LlmDeps): void {
  ipcMain.handle(IPC_CHANNELS.GET_LLM_STATUS, async (): Promise<LLMStatusData> => {
    try {
      const status = await getLLMStatus();

      // Merge with server running state from inference manager
      const cached = inferenceManager.getStatus();
      return {
        // Reachability is not readiness: only the worker's real inference
        // probe may mark the model available for supervision.
        available: cached.available,
        ollamaRunning: status.ollamaRunning,
        ollamaVersion: status.ollamaVersion,
        modelLoaded: status.modelLoaded,
        modelName: cached.modelName ?? status.modelName,
        serverRunning: cached.serverRunning,
        warmingUp: cached.warmingUp,
        queueDepth: cached.queueDepth,
        error: cached.error,
      };
    } catch {
      return inferenceManager.getStatus();
    }
  });

  ipcMain.handle(IPC_CHANNELS.START_LLM_SERVER, async () => {
    try {
      const result = await inferenceManager.startLLMServer();
      return result;
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.STOP_LLM_SERVER, async () => {
    try {
      inferenceManager.stopLLMServer();
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.DOWNLOAD_MODEL, async (_event, modelId: string) => {
    try {
      inferenceManager.downloadModel(modelId);
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.GENERATE_SESSION_TITLES, async () => {
    await inferenceManager.backfillSessionTitles();
  });

  ipcMain.handle(IPC_CHANNELS.DELETE_MODEL, async (_event, modelId: string) => {
    try {
      await deleteModel(modelId);
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.GET_AVAILABLE_MODELS, async (): Promise<ModelCatalogEntry[]> => {
    let downloadedNames: string[] = [];
    try {
      downloadedNames = await getDownloadedModels();
    } catch {
      // Ollama not running — no downloaded models
    }

    return AVAILABLE_MODELS.map((model) => {
      const isDownloaded = downloadedNames.some(
        (d) => d === model.id || d === `${model.id}:latest` || model.id.startsWith(d.split(':')[0]),
      );
      return {
        id: model.id,
        name: model.name,
        size: model.size,
        description: model.description,
        minRamGB: model.minRamGB,
        downloaded: isDownloaded,
      };
    });
  });
}
