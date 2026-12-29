/**
 * System discovery for Ollama prerequisites.
 *
 * Checks whether Ollama is running and which models are available.
 * Replaces the old Python/mlx-lm discovery with Ollama-native checks.
 */

import type { LLMStatus } from '@singularity/core';
import * as http from 'http';
import * as os from 'os';
import { OLLAMA_BASE_URL } from './config';

// ============================================================================
// Ollama Server Check
// ============================================================================

/**
 * Checks if the Ollama server is running and reachable.
 * Returns the version string if available.
 */
export async function checkOllama(): Promise<{
  running: boolean;
  version?: string;
}> {
  try {
    const response = await ollamaGet('/api/version');
    const data = JSON.parse(response);
    return { running: true, version: data.version };
  } catch {
    // Fall back to basic health check (GET / returns "Ollama is running")
    try {
      const body = await ollamaGet('/');
      if (body.includes('Ollama')) {
        return { running: true };
      }
    } catch {
      // Not running
    }
    return { running: false };
  }
}

// ============================================================================
// Model Check
// ============================================================================

/**
 * Lists all locally available models in Ollama.
 */
export async function getAvailableModels(): Promise<
  Array<{ name: string; size: number; modified_at: string }>
> {
  try {
    const response = await ollamaGet('/api/tags');
    const data = JSON.parse(response);
    return data.models ?? [];
  } catch {
    return [];
  }
}

/**
 * Checks whether a specific model is available locally.
 */
export async function isModelAvailable(modelId: string): Promise<boolean> {
  const models = await getAvailableModels();
  return models.some(
    (m) =>
      m.name === modelId ||
      m.name === `${modelId}:latest` ||
      modelId.startsWith(m.name.split(':')[0]),
  );
}

// ============================================================================
// System RAM
// ============================================================================

/**
 * Returns the total system RAM in gigabytes.
 * Works cross-platform via os.totalmem().
 */
export function getSystemRAM(): number {
  return Math.round(os.totalmem() / (1024 * 1024 * 1024));
}

// ============================================================================
// Comprehensive Status
// ============================================================================

/**
 * Runs all discovery checks and returns a comprehensive LLMStatus.
 * This is the main entry point for the UI to display readiness.
 */
export async function getLLMStatus(): Promise<LLMStatus> {
  const ollama = await checkOllama();
  const models = ollama.running ? await getAvailableModels() : [];
  const hasModel = models.length > 0;
  const firstModel = hasModel ? models[0].name : undefined;

  return {
    available: ollama.running && hasModel,
    ollamaRunning: ollama.running,
    ollamaVersion: ollama.version,
    modelLoaded: hasModel,
    modelName: firstModel,
    serverRunning: ollama.running,
  };
}

// ============================================================================
// HTTP Helper
// ============================================================================

function ollamaGet(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      `${OLLAMA_BASE_URL}${path}`,
      { timeout: 5_000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
  });
}
