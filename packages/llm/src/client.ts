/**
 * API client for the local Ollama server.
 *
 * Uses Node's built-in http module (no external dependencies) to
 * communicate with Ollama's native chat endpoint. The native endpoint lets us
 * disable thinking and request JSON mode, which keeps Qwen3 eval calls fast and
 * prevents empty content when reasoning tokens consume the response budget.
 */

import type { LLMResponse } from '@singularity/core';
import * as http from 'http';
import { DEFAULT_PORT, getDefaultConfig } from './config';

// ============================================================================
// HTTP Helper
// ============================================================================

interface HttpResponse {
  statusCode: number;
  body: string;
}

/**
 * Makes an HTTP request using Node's built-in http module.
 * Returns the response status code and body as a string.
 */
function httpRequest(
  url: string,
  options: http.RequestOptions,
  body?: string,
  signal?: AbortSignal,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Request cancelled'));
      return;
    }

    const req = http.request(url, options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf-8'),
        });
      });
      res.on('error', reject);
    });

    req.on('error', reject);

    const onAbort = () => {
      req.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Request cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => signal?.removeEventListener('abort', onAbort));

    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });

    if (body) {
      req.write(body);
    }
    req.end();
  });
}

// ============================================================================
// Chat Message Type
// ============================================================================

export interface ChatMessage {
  role: string;
  content: string;
}

export interface ChatOptions {
  temperature?: number;
  max_tokens?: number;
  response_format?: { type: string };
  /** Maximum transport time once this request reaches Ollama. */
  timeout_ms?: number;
  /** Total time this job may spend queued + running. Shared by JSON retries. */
  deadline_ms?: number;
  /** Internal absolute deadline used to preserve one budget across retries. */
  deadline_at?: number;
  /** Higher values run first. Safety/live work should outrank background work. */
  priority?: number;
  /** Coalesce replaceable work (for example, repeated title requests). */
  dedupe_key?: string;
  /** Cancels queued work and destroys an in-flight HTTP request. */
  signal?: AbortSignal;
  /** Ollama model residency hint. */
  keep_alive?: string;
}

interface QueuedChat {
  resolve: (value: LLMResponse) => void;
  reject: (reason: unknown) => void;
  messages: ChatMessage[];
  options: ChatOptions;
  enqueuedAt: number;
  abortHandler?: () => void;
}

export interface LLMQueueStats {
  queued: number;
  processing: boolean;
  oldestJobAgeMs: number;
}

const MAX_QUEUE_DEPTH = 64;

// ============================================================================
// LLMClient Class
// ============================================================================

/**
 * Extract JSON from LLM output that may contain trailing text.
 * Qwen3 often appends explanatory text after valid JSON.
 */
function extractJSON<T>(content: string): T {
  // Try direct parse first (fast path)
  try {
    return JSON.parse(content) as T;
  } catch {
    // Try to find the outermost JSON structure (array or object)
    const firstBracket = content.indexOf('[');
    const firstBrace = content.indexOf('{');

    let start = -1;
    let openChar: string;
    let closeChar: string;

    if (firstBracket >= 0 && (firstBrace < 0 || firstBracket < firstBrace)) {
      start = firstBracket;
      openChar = '[';
      closeChar = ']';
    } else if (firstBrace >= 0) {
      start = firstBrace;
      openChar = '{';
      closeChar = '}';
    } else {
      throw new SyntaxError(`No JSON structure found in: ${content.slice(0, 100)}`);
    }

    // Find matching close bracket/brace
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = start; i < content.length; i++) {
      const ch = content[i];
      if (escape) { escape = false; continue; }
      if (ch === '\\' && inString) { escape = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === openChar) depth++;
      if (ch === closeChar) depth--;
      if (depth === 0) {
        return JSON.parse(content.slice(start, i + 1)) as T;
      }
    }

    throw new SyntaxError(`Unclosed JSON structure in: ${content.slice(0, 100)}`);
  }
}

export class LLMClient {
  private baseUrl: string;
  private modelId: string;

  // Serialize all LLM requests — only one inference at a time
  // (Ollama serializes internally too, but belt-and-suspenders)
  private queue: QueuedChat[] = [];
  private processing = false;
  private deduped = new Map<string, Promise<LLMResponse>>();

  constructor(port?: number, modelId?: string) {
    this.baseUrl = `http://localhost:${port ?? DEFAULT_PORT}`;
    this.modelId = modelId ?? getDefaultConfig().modelId;
  }

  /**
   * Sends a chat completion request to the local LLM server.
   * Requests are serialized via an internal queue so only one
   * inference runs at a time (prevents MLX GPU crashes).
   *
   * @param messages - Array of chat messages with role and content
   * @param options - Optional parameters: temperature, max_tokens, response_format
   * @returns Parsed LLMResponse with content, usage, model, and finishReason
   */
  async chat(
    messages: ChatMessage[],
    options?: ChatOptions,
  ): Promise<LLMResponse> {
    const normalized: ChatOptions = {
      ...options,
      deadline_at: options?.deadline_at
        ?? (options?.deadline_ms ? Date.now() + options.deadline_ms : undefined),
    };
    if (normalized.signal?.aborted) {
      throw normalized.signal.reason ?? new Error('LLM request cancelled');
    }

    const dedupeKey = normalized.dedupe_key;
    if (dedupeKey) {
      const existing = this.deduped.get(dedupeKey);
      if (existing) return existing;
    }

    const promise = new Promise<LLMResponse>((resolve, reject) => {
      if (this.queue.length >= MAX_QUEUE_DEPTH) {
        const incomingPriority = normalized.priority ?? 0;
        const evictIndex = this.queue.findIndex((job) => (job.options.priority ?? 0) < incomingPriority);
        if (evictIndex >= 0) {
          const [evicted] = this.queue.splice(evictIndex, 1);
          if (evicted.abortHandler) {
            evicted.options.signal?.removeEventListener('abort', evicted.abortHandler);
          }
          evicted.reject(new Error('LLM queue evicted stale lower-priority work'));
        } else {
          reject(new Error(`LLM queue is full (${MAX_QUEUE_DEPTH} jobs)`));
          return;
        }
      }

      const job: QueuedChat = {
        resolve,
        reject,
        messages,
        options: normalized,
        enqueuedAt: Date.now(),
      };
      if (normalized.signal) {
        job.abortHandler = () => {
          const index = this.queue.indexOf(job);
          if (index >= 0) this.queue.splice(index, 1);
          reject(normalized.signal?.reason ?? new Error('LLM request cancelled'));
        };
        normalized.signal.addEventListener('abort', job.abortHandler, { once: true });
      }
      this.queue.push(job);
      this.processQueue();
    });

    if (dedupeKey) {
      this.deduped.set(dedupeKey, promise);
      void promise.finally(() => {
        if (this.deduped.get(dedupeKey) === promise) this.deduped.delete(dedupeKey);
      }).catch(() => undefined);
    }
    return promise;
  }

  private async processQueue(): Promise<void> {
    if (this.processing || this.queue.length === 0) return;
    this.processing = true;
    this.queue.sort((a, b) => {
      const priority = (b.options.priority ?? 0) - (a.options.priority ?? 0);
      return priority || a.enqueuedAt - b.enqueuedAt;
    });
    let job = this.queue.shift()!;
    while (this.isExpired(job.options) || job.options.signal?.aborted) {
      if (job.abortHandler) {
        job.options.signal?.removeEventListener('abort', job.abortHandler);
      }
      job.reject(job.options.signal?.reason ?? new Error('LLM request expired before execution'));
      if (this.queue.length === 0) {
        this.processing = false;
        return;
      }
      job = this.queue.shift()!;
    }
    const { resolve, reject, messages, options } = job;
    if (job.abortHandler) options.signal?.removeEventListener('abort', job.abortHandler);
    try {
      const result = await this.doChat(messages, options);
      resolve(result);
    } catch (err) {
      reject(err);
    } finally {
      this.processing = false;
      this.processQueue();
    }
  }

  /**
   * Actual HTTP chat completion call via Ollama's native API.
   */
  private async doChat(
    messages: ChatMessage[],
    options?: ChatOptions,
  ): Promise<LLMResponse> {
    this.throwIfExpired(options ?? {});
    const remainingMs = options?.deadline_at === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(1, options.deadline_at - Date.now());
    const transportTimeoutMs = Math.min(options?.timeout_ms ?? 300_000, remainingMs);
    const format = options?.response_format?.type === 'json_object' ? 'json' : undefined;
    const requestBody = JSON.stringify({
      model: this.modelId,
      messages,
      stream: false,
      think: false,
      format,
      keep_alive: options?.keep_alive ?? '10m',
      options: {
        temperature: options?.temperature,
        num_predict: options?.max_tokens,
      },
    });

    const response = await httpRequest(
      `${this.baseUrl}/api/chat`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(requestBody).toString(),
        },
        timeout: transportTimeoutMs,
      },
      requestBody,
      options?.signal,
    );

    if (response.statusCode !== 200) {
      throw new Error(
        `LLM server returned HTTP ${response.statusCode}: ${response.body}`,
      );
    }

    const data = JSON.parse(response.body);
    if (!data.message) {
      throw new Error('LLM server returned no message in response');
    }

    // Strip Qwen3-style <think>...</think> reasoning blocks and special tokens
    let content = data.message?.content ?? '';
    content = content.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim();
    // Strip incomplete/unclosed <think> blocks (Qwen3 sometimes omits </think>)
    content = content.replace(/<think>[\s\S]*/g, '').trim();
    // Strip Qwen3 end-of-turn tokens that leak into output
    content = content.replace(/<\|im_end\|>/g, '').trim();
    // Strip markdown code fences (```json ... ```) that some models wrap around JSON
    content = content.replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/g, '$1').trim();

    return {
      content,
      usage: {
        prompt_tokens: data.prompt_eval_count ?? 0,
        completion_tokens: data.eval_count ?? 0,
        total_tokens: (data.prompt_eval_count ?? 0) + (data.eval_count ?? 0),
      },
      model: data.model ?? 'unknown',
      finishReason: data.done_reason ?? (data.done ? 'stop' : 'unknown'),
    };
  }

  /**
   * Chat with JSON response format. Adds response_format: {type: "json_object"}
   * and parses the content as JSON. Retries once on JSON parse failure.
   *
   * @param messages - Array of chat messages
   * @param options - Optional parameters (temperature, max_tokens)
   * @returns Parsed JSON object of type T
   */
  async chatJSON<T>(
    messages: ChatMessage[],
    options?: Omit<ChatOptions, 'response_format'>,
  ): Promise<T> {
    const deadlineAt = options?.deadline_at
      ?? (options?.deadline_ms ? Date.now() + options.deadline_ms : undefined);
    const chatOptions: ChatOptions = {
      ...options,
      deadline_at: deadlineAt,
      response_format: { type: 'json_object' },
    };

    const response = await this.chat(messages, chatOptions);

    try {
      return extractJSON<T>(response.content);
    } catch {
      this.throwIfExpired(chatOptions);
      // First retry: same temperature
      try {
        const retryResponse = await this.chat(messages, { ...chatOptions, dedupe_key: undefined });
        return extractJSON<T>(retryResponse.content);
      } catch {
        this.throwIfExpired(chatOptions);
        // Fallback sampler: nudge temperature +0.1 and retry once
        // Handles pathological degeneration without manual intervention
        const currentTemp = chatOptions.temperature ?? 0.7;
        const nudgedOptions: ChatOptions = {
          ...chatOptions,
          temperature: Math.min(1.0, currentTemp + 0.1),
          dedupe_key: undefined,
        };
        const fallbackResponse = await this.chat(messages, nudgedOptions);
        return extractJSON<T>(fallbackResponse.content);
      }
    }
  }

  /**
   * Checks whether the LLM server is healthy and responding.
   * Returns true if the /v1/models endpoint returns HTTP 200.
   */
  async isHealthy(): Promise<boolean> {
    try {
      const response = await httpRequest(
        `${this.baseUrl}/v1/models`,
        {
          method: 'GET',
          timeout: 5_000,
        },
      );
      return response.statusCode === 200;
    } catch {
      return false;
    }
  }

  getQueueStats(): LLMQueueStats {
    const oldest = this.queue.reduce((min, job) => Math.min(min, job.enqueuedAt), Date.now());
    return {
      queued: this.queue.length,
      processing: this.processing,
      oldestJobAgeMs: this.queue.length > 0 ? Date.now() - oldest : 0,
    };
  }

  private isExpired(options: ChatOptions): boolean {
    return options.deadline_at !== undefined && Date.now() >= options.deadline_at;
  }

  private throwIfExpired(options: ChatOptions): void {
    if (this.isExpired(options)) {
      throw new Error('LLM request deadline exceeded');
    }
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('LLM request cancelled');
    }
  }
}
