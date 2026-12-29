/**
 * Default configuration and model catalog for local LLM inference via Ollama.
 *
 * Defines the available models, their resource requirements, and helper
 * functions for choosing the right model based on system capabilities.
 */

import type { LLMConfig, ModelInfo } from '@singularity/core';
import * as os from 'os';

// ============================================================================
// Constants
// ============================================================================

/** Ollama's default API port */
export const DEFAULT_PORT = 11434;

/** Ollama API base URL */
export const OLLAMA_BASE_URL = `http://localhost:${DEFAULT_PORT}`;

// ============================================================================
// Model Catalog
// ============================================================================

export const AVAILABLE_MODELS: ModelInfo[] = [
  {
    id: 'qwen3:8b',
    name: 'Qwen3 8B',
    size: '5GB',
    minRamGB: 12,
    description: 'Default — strong reasoning and instruction following for supervision.',
  },
  {
    id: 'qwen3:4b',
    name: 'Qwen3 4B',
    size: '2.5GB',
    minRamGB: 8,
    description: 'Lightweight option for 8GB machines. Faster but less accurate.',
  },
  {
    id: 'qwen3:14b',
    name: 'Qwen3 14B',
    size: '9GB',
    minRamGB: 16,
    description: 'Higher quality for 16GB+ machines. Better code understanding.',
  },
  {
    id: 'nouscoder:14b',
    name: 'NousCoder 14B',
    size: '9GB',
    minRamGB: 16,
    description: 'RL-tuned for code tasks. Excellent code reasoning on 16GB+ machines.',
  },
];

// ============================================================================
// Configuration Helpers
// ============================================================================

/**
 * Returns the default LLM configuration.
 * Uses Qwen3 8B as default — override via getRecommendedModel().
 */
export function getDefaultConfig(): LLMConfig {
  const defaultModel = AVAILABLE_MODELS[0]; // qwen3:8b
  return {
    modelId: defaultModel.id,
    modelName: defaultModel.name,
    port: DEFAULT_PORT,
    temperature: 0.6,
    maxTokens: 2048,
  };
}

/**
 * Recommends the default installed model tier for the user's RAM.
 *
 * Larger models remain available in the catalog, but should not be selected
 * automatically until model-tier benchmarking proves the quality/latency tradeoff.
 */
export function getRecommendedModel(ramGB: number): ModelInfo {
  if (ramGB >= AVAILABLE_MODELS[0].minRamGB) {
    return AVAILABLE_MODELS[0]; // qwen3:8b
  }

  return AVAILABLE_MODELS[1]; // qwen3:4b
}

/**
 * Returns the total system RAM in gigabytes.
 * Uses os.totalmem() which works cross-platform.
 */
export function getSystemRAM(): number {
  return Math.round(os.totalmem() / (1024 * 1024 * 1024));
}
