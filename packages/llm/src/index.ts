/**
 * @singularity/llm - Local LLM inference via Ollama
 *
 * Manages the full lifecycle of local model inference:
 * - Discovery: check Ollama availability and model status
 * - Download: pull models from the Ollama registry
 * - Server: manage the Ollama server lifecycle
 * - Client: OpenAI-compatible API client for chat completions
 * - Prompts: supervisor and explainer prompt templates
 */

// Config
export {
  DEFAULT_PORT,
  OLLAMA_BASE_URL,
  AVAILABLE_MODELS,
  getDefaultConfig,
  getRecommendedModel,
  getSystemRAM,
} from './config';

// Discovery
export {
  checkOllama,
  getAvailableModels,
  isModelAvailable,
  getLLMStatus,
} from './discovery';

// Download
export {
  downloadModel,
  getDownloadedModels,
  deleteModel,
  getModelSize,
} from './download';

// Server
export { OllamaServer } from './server';
export type { OllamaServerConfig, OllamaServerEvents } from './server';

// Client
export { LLMClient } from './client';
export type { ChatMessage, ChatOptions, LLMQueueStats } from './client';

// Prompts - Explainer
export {
  buildExplainerSystemPrompt,
  buildExplainerPrompt,
} from './prompts/explainer';
export type { ExplainerTriggerInput } from './prompts/explainer';

// Prompts - Evaluator
export {
  buildBatchEvaluationPrompt,
  buildCandidateAdjudicationPrompt,
  buildRuleReviewPrompt,
  buildSemanticAdjudicationPrompt,
  buildCorrectionClassificationPrompt,
  buildSingleEvaluationPrompt,
  buildPlanChangePrompt,
  buildPlanCompletionPrompt,
  buildOriginalPlanRelevancePrompt,
  buildVisualPlanPrompt,
  buildTitleRegenerationPrompt,
  formatStructuredData,
} from './prompts/evaluator';
