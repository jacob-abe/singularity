/**
 * Model management via Ollama API.
 *
 * Handles pulling models from the Ollama registry, listing local models,
 * and deleting models. Replaces the old HuggingFace/Python download system.
 */

import * as http from 'http';
import { OLLAMA_BASE_URL } from './config';

// ============================================================================
// Pull Model (Download)
// ============================================================================

/**
 * Pulls a model from the Ollama registry.
 * Streams progress via the onProgress callback.
 *
 * @param modelId - Ollama model identifier (e.g., "qwen3:8b")
 * @param onProgress - Optional callback for progress updates (pct 0-100, status message)
 */
export async function downloadModel(
  modelId: string,
  _targetDir?: string, // Ignored — Ollama manages its own storage. Kept for API compat.
  onProgress?: (pct: number, msg: string) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ name: modelId, stream: true });
    let settled = false;
    let sawSuccess = false;
    let lastStatus = '';

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    const req = http.request(
      `${OLLAMA_BASE_URL}/api/pull`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body).toString(),
        },
        timeout: 3_600_000, // 1 hour for large models
      },
      (res) => {
        let buffer = '';
        if (res.statusCode && res.statusCode >= 400) {
          finish(new Error(`Model download failed: HTTP ${res.statusCode}`));
        }

        res.on('data', (chunk: Buffer) => {
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const obj = JSON.parse(line);
              if (obj.error) {
                finish(new Error(String(obj.error)));
                return;
              }
              if (obj.total && obj.completed) {
                const pct = Math.round((obj.completed / obj.total) * 100);
                lastStatus = obj.status ?? 'downloading';
                onProgress?.(pct, lastStatus);
              } else if (obj.status) {
                lastStatus = obj.status;
                onProgress?.(0, lastStatus);
              }
              if (obj.status === 'success') {
                sawSuccess = true;
                onProgress?.(100, 'Download complete');
                finish();
              }
            } catch {
              // Skip malformed JSON lines
            }
          }
        });

        res.on('end', () => {
          if (sawSuccess) {
            finish();
            return;
          }
          const suffix = lastStatus ? ` Last status: ${lastStatus}.` : '';
          finish(new Error(`Model download ended before Ollama reported success.${suffix}`));
        });
        res.on('error', finish);
      },
    );

    req.on('error', finish);
    req.on('timeout', () => {
      req.destroy(new Error('Model download timed out'));
    });

    req.write(body);
    req.end();
  });
}

// ============================================================================
// Model Directory Management
// ============================================================================

/**
 * Lists locally available models via Ollama's API.
 * Returns model names (e.g., ["qwen3:8b", "nouscoder:14b"]).
 */
export function getDownloadedModels(_modelsDir?: string): Promise<string[]> {
  return new Promise((resolve) => {
    const req = http.get(
      `${OLLAMA_BASE_URL}/api/tags`,
      { timeout: 5_000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            const names = (data.models ?? []).map((m: { name: string }) => m.name);
            resolve(names);
          } catch {
            resolve([]);
          }
        });
        res.on('error', () => resolve([]));
      },
    );
    req.on('error', () => resolve([]));
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
  });
}

/**
 * Deletes a model from Ollama's local storage.
 */
export async function deleteModel(modelId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ name: modelId });
    const req = http.request(
      `${OLLAMA_BASE_URL}/api/delete`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body).toString(),
        },
        timeout: 30_000,
      },
      (res) => {
        res.resume();
        if (res.statusCode === 200) {
          resolve();
        } else {
          reject(new Error(`Failed to delete model: HTTP ${res.statusCode}`));
        }
      },
    );

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Gets the size of a model in bytes via Ollama's API.
 */
export async function getModelSize(modelId: string): Promise<number> {
  return new Promise((resolve) => {
    const req = http.get(
      `${OLLAMA_BASE_URL}/api/tags`,
      { timeout: 5_000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            const model = (data.models ?? []).find(
              (m: { name: string }) => m.name === modelId || m.name === `${modelId}:latest`,
            );
            resolve(model?.size ?? 0);
          } catch {
            resolve(0);
          }
        });
        res.on('error', () => resolve(0));
      },
    );
    req.on('error', () => resolve(0));
    req.on('timeout', () => {
      req.destroy();
      resolve(0);
    });
  });
}
