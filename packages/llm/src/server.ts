/**
 * Ollama server lifecycle management.
 *
 * Manages the Ollama inference server via the electron-ollama package.
 * Handles binary download, server startup, health checking, and shutdown.
 * Extends EventEmitter to notify callers of lifecycle events (same interface
 * pattern as the old MLXServer for minimal consumer changes).
 */

import { EventEmitter } from 'events';
import * as http from 'http';
import { DEFAULT_PORT, OLLAMA_BASE_URL } from './config';

// ============================================================================
// Types
// ============================================================================

/** Version string for Ollama releases */
type OllamaVersion = `v${number}.${number}.${number}`;

export interface OllamaServerConfig {
  /** Ollama version to use (e.g., 'v0.19.0') */
  version?: OllamaVersion;
  /** Base path for storing Ollama binaries (typically app.getPath('userData')) */
  basePath: string;
  /** Model to ensure is available before reporting ready */
  modelId?: string;
}

export interface OllamaServerEvents {
  ready: [];
  error: [Error];
  exit: [number | null, string | null];
  'download-progress': [number, string];
  'pull-progress': [number, string];
}

// ============================================================================
// OllamaServer Class
// ============================================================================

/** Default Ollama version to download */
const DEFAULT_OLLAMA_VERSION: OllamaVersion = 'v0.19.0';

export class OllamaServer extends EventEmitter {
  private basePath: string;
  private version: OllamaVersion;
  private modelId: string | undefined;
  private electronOllama: unknown = null;
  private managedByUs = false;

  constructor(config: OllamaServerConfig) {
    super();
    this.basePath = config.basePath;
    this.version = config.version ?? DEFAULT_OLLAMA_VERSION;
    this.modelId = config.modelId;
  }

  /**
   * Starts the Ollama server. If an external Ollama is already running
   * on port 11434, we use it directly. Otherwise, we download and start
   * our own managed instance via electron-ollama.
   */
  async start(): Promise<void> {
    // Check if Ollama is already running (user's own installation)
    const alreadyRunning = await this.checkHealth();
    if (alreadyRunning) {
      this.managedByUs = false;
      // Ensure the target model is available
      if (this.modelId) {
        await this.ensureModel(this.modelId);
      }
      this.emit('ready');
      return;
    }

    // Import electron-ollama dynamically (it may not be available in test environments)
    try {
      const { ElectronOllama } = await import('electron-ollama');
      const eo = new ElectronOllama({ basePath: this.basePath });
      this.electronOllama = eo;

      await eo.serve(this.version, {
        serverLog: (msg: string) => {
          // Ollama server log output — useful for debugging
          if (msg.includes('error') || msg.includes('Error')) {
            console.error(`[Ollama] ${msg}`);
          }
        },
        downloadLog: (pct: number, msg: string) => {
          this.emit('download-progress', pct, msg);
        },
        timeoutSec: 30,
      });

      this.managedByUs = true;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.emit('error', error);
      throw error;
    }

    // Wait for the server to be fully responsive
    const ready = await this.waitForReady(60_000);
    if (!ready) {
      const err = new Error('Ollama server failed to respond within 60 seconds');
      this.emit('error', err);
      throw err;
    }

    // Ensure the target model is pulled
    if (this.modelId) {
      await this.ensureModel(this.modelId);
    }

    this.emit('ready');
  }

  /**
   * Stops the managed Ollama server. No-op if using an external instance.
   */
  async stop(): Promise<void> {
    if (!this.managedByUs || !this.electronOllama) {
      return;
    }

    try {
      const eo = this.electronOllama as { getServer(): { stop(): Promise<void> } | null };
      const server = eo.getServer();
      if (server) {
        await server.stop();
      }
    } catch {
      // Server may have already exited
    }

    this.electronOllama = null;
    this.managedByUs = false;
  }

  /**
   * Returns whether the Ollama API is responsive.
   */
  async isRunning(): Promise<boolean> {
    return this.checkHealth();
  }

  /**
   * Returns the configured port.
   */
  getPort(): number {
    return DEFAULT_PORT;
  }

  /**
   * Ensures a model is available locally. If not, pulls it from the
   * Ollama registry with progress events.
   */
  async ensureModel(modelId: string): Promise<void> {
    const available = await this.isModelAvailable(modelId);
    if (available) return;

    await this.pullModel(modelId);
    const availableAfterPull = await this.isModelAvailable(modelId);
    if (!availableAfterPull) {
      throw new Error(`Model ${modelId} was not available after pull completed`);
    }
  }

  /**
   * Checks if a model is already downloaded via Ollama's /api/tags endpoint.
   */
  async isModelAvailable(modelId: string): Promise<boolean> {
    try {
      const response = await this.ollamaGet('/api/tags');
      const data = JSON.parse(response);
      const models: Array<{ name: string }> = data.models ?? [];
      // Ollama model names can include :latest suffix
      return models.some(
        (m) => m.name === modelId || m.name === `${modelId}:latest` || modelId.startsWith(m.name.split(':')[0]),
      );
    } catch {
      return false;
    }
  }

  /**
   * Pulls a model from the Ollama registry. Streams progress via
   * 'pull-progress' events.
   */
  async pullModel(modelId: string): Promise<void> {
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
          timeout: 3_600_000, // 1 hour for large model downloads
        },
        (res) => {
          let buffer = '';
          if (res.statusCode && res.statusCode >= 400) {
            finish(new Error(`Model pull failed: HTTP ${res.statusCode}`));
          }

          res.on('data', (chunk: Buffer) => {
            buffer += chunk.toString();
            // Ollama streams newline-delimited JSON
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
                  this.emit('pull-progress', pct, lastStatus);
                } else if (obj.status) {
                  lastStatus = obj.status;
                  this.emit('pull-progress', 0, lastStatus);
                }
                if (obj.status === 'success') {
                  sawSuccess = true;
                  this.emit('pull-progress', 100, 'Download complete');
                  finish();
                }
              } catch {
                // Skip malformed lines
              }
            }
          });

          res.on('end', () => {
            if (sawSuccess) {
              finish();
              return;
            }
            const suffix = lastStatus ? ` Last status: ${lastStatus}.` : '';
            finish(new Error(`Model pull ended before Ollama reported success.${suffix}`));
          });
          res.on('error', finish);
        },
      );

      req.on('error', finish);
      req.on('timeout', () => {
        req.destroy(new Error('Model pull timed out'));
      });

      req.write(body);
      req.end();
    });
  }

  /**
   * Lists all locally available models.
   */
  async listModels(): Promise<Array<{ name: string; size: number; modified_at: string }>> {
    try {
      const response = await this.ollamaGet('/api/tags');
      const data = JSON.parse(response);
      return data.models ?? [];
    } catch {
      return [];
    }
  }

  /**
   * Deletes a model from Ollama's local storage.
   */
  async deleteModel(modelId: string): Promise<void> {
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

  // ==========================================================================
  // Private
  // ==========================================================================

  /**
   * Polls the Ollama health endpoint until it responds.
   */
  private async waitForReady(timeoutMs: number): Promise<boolean> {
    const start = Date.now();
    const pollIntervalMs = 500;

    while (Date.now() - start < timeoutMs) {
      const healthy = await this.checkHealth();
      if (healthy) return true;
      await sleep(pollIntervalMs);
    }

    return false;
  }

  /**
   * Single health check — GET / returns "Ollama is running".
   * Falls back to /v1/models for compatibility.
   */
  private checkHealth(): Promise<boolean> {
    return new Promise((resolve) => {
      const req = http.get(
        `${OLLAMA_BASE_URL}`,
        { timeout: 2_000 },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        },
      );
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  /**
   * GET request to an Ollama API endpoint.
   */
  private ollamaGet(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = http.get(
        `${OLLAMA_BASE_URL}${path}`,
        { timeout: 10_000 },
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
}

// ============================================================================
// Helpers
// ============================================================================

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
