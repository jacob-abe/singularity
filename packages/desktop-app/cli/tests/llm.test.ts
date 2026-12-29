/**
 * LLM Discovery test suite
 *
 * Tests the LLM configuration helpers, model catalog, system discovery
 * functions, and client health check. All tests run without requiring
 * a model to be installed or a server to be running.
 */

import {
  getDefaultConfig,
  AVAILABLE_MODELS,
  getRecommendedModel,
  checkOllama,
  getLLMStatus,
  LLMClient,
} from '@singularity/llm';
import * as http from 'http';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

export async function runLlmTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // Test 1: config_defaults
  try {
    const config = getDefaultConfig();
    assert(typeof config.modelId === 'string' && config.modelId.length > 0, 'modelId should be non-empty string');
    assert(typeof config.modelName === 'string' && config.modelName.length > 0, 'modelName should be non-empty string');
    assert(typeof config.port === 'number' && config.port > 0, 'port should be positive number');
    assert(config.port === 11434, 'port should be 11434 (Ollama default)');
    assert(typeof config.temperature === 'number', 'temperature should be a number');
    assert(typeof config.maxTokens === 'number' && config.maxTokens > 0, 'maxTokens should be positive');

    tests['config_defaults'] = 'OK';
    passed++;
  } catch (e) {
    tests['config_defaults'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 2: available_models
  try {
    assert(Array.isArray(AVAILABLE_MODELS), 'AVAILABLE_MODELS should be an array');
    assert(AVAILABLE_MODELS.length > 0, 'AVAILABLE_MODELS should have entries');

    for (const model of AVAILABLE_MODELS) {
      assert(typeof model.id === 'string' && model.id.length > 0, `Model ${model.name} should have non-empty id`);
      assert(typeof model.name === 'string' && model.name.length > 0, `Model should have non-empty name`);
      assert(typeof model.size === 'string', `Model ${model.id} should have size`);
      assert(typeof model.minRamGB === 'number' && model.minRamGB > 0, `Model ${model.id} should have positive minRamGB`);
      assert(typeof model.description === 'string', `Model ${model.id} should have description`);
    }

    tests['available_models'] = `OK (${AVAILABLE_MODELS.length} models)`;
    passed++;
  } catch (e) {
    tests['available_models'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 3: recommend_model
  try {
    const model8 = getRecommendedModel(8);
    assert(model8.minRamGB <= 8, `8GB recommendation should fit in 8GB, got minRam=${model8.minRamGB}GB`);

    const model16 = getRecommendedModel(16);
    assert(model16.id === 'qwen3:8b', `16GB should recommend installed/default qwen3:8b, got ${model16.id}`);

    const model24 = getRecommendedModel(24);
    assert(model24.id === 'qwen3:8b', `24GB should not auto-select unpulled larger models, got ${model24.id}`);

    const model32 = getRecommendedModel(32);
    assert(model32.id === 'qwen3:8b', `32GB should stay on benchmarked default qwen3:8b, got ${model32.id}`);

    // Very small RAM should still return something (fallback to smallest)
    const model4 = getRecommendedModel(4);
    assert(typeof model4.id === 'string', 'Should return a model even for 4GB');

    tests['recommend_model'] = `OK (8GB->${model8.id}, 16GB->${model16.id}, 24GB->${model24.id}, 32GB->${model32.id})`;
    passed++;
  } catch (e) {
    tests['recommend_model'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 4: ollama_check
  try {
    const ollamaResult = await checkOllama();
    assert(typeof ollamaResult.running === 'boolean', 'checkOllama should return running as boolean');

    if (ollamaResult.running) {
      tests['ollama_check'] = `OK (running: v${ollamaResult.version ?? 'unknown'})`;
    } else {
      tests['ollama_check'] = 'OK (not running)';
    }

    passed++;
  } catch (e) {
    tests['ollama_check'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 5: status_check
  try {
    const status = await getLLMStatus();
    assert(typeof status.available === 'boolean', 'status.available should be boolean');
    assert(typeof status.ollamaRunning === 'boolean', 'status.ollamaRunning should be boolean');
    assert(typeof status.modelLoaded === 'boolean', 'status.modelLoaded should be boolean');
    assert(typeof status.serverRunning === 'boolean', 'status.serverRunning should be boolean');

    tests['status_check'] = `OK (available: ${status.available})`;
    passed++;
  } catch (e) {
    tests['status_check'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 6: client_health - connect to non-existent server
  try {
    // Use a random high port where nothing is listening
    const client = new LLMClient(9999);
    const healthy = await client.isHealthy();
    assert(healthy === false, 'Client to non-existent server should report unhealthy');

    tests['client_health'] = 'OK (unhealthy as expected)';
    passed++;
  } catch (e) {
    tests['client_health'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 7: bounded queue semantics — priority, dedupe, and queue deadlines.
  let mockServer: http.Server | undefined;
  try {
    const received: string[] = [];
    mockServer = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<{ content?: string }>;
        };
        const content = body.messages?.at(-1)?.content ?? 'unknown';
        received.push(content);
        const delay = content.startsWith('slow') ? 80 : 0;
        setTimeout(() => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({
            model: 'queue-test',
            message: { content },
            done: true,
          }));
        }, delay);
      });
    });
    await new Promise<void>(resolve => mockServer!.listen(0, resolve));
    const address = mockServer.address();
    assert(address !== null && typeof address === 'object', 'mock server should have a port');
    const client = new LLMClient(address.port, 'queue-test');

    const slow = client.chat([{ role: 'user', content: 'slow-first' }]);
    const low = client.chat([{ role: 'user', content: 'low' }], { priority: 0 });
    const high = client.chat([{ role: 'user', content: 'high' }], { priority: 50 });
    await Promise.all([slow, low, high]);
    assert(received.slice(0, 3).join(',') === 'slow-first,high,low', `priority order was ${received.slice(0, 3).join(',')}`);

    const beforeDedupe = received.length;
    await Promise.all([
      client.chat([{ role: 'user', content: 'deduped' }], { dedupe_key: 'same-work' }),
      client.chat([{ role: 'user', content: 'deduped' }], { dedupe_key: 'same-work' }),
    ]);
    assert(received.length === beforeDedupe + 1, 'matching dedupe keys should share one inference');

    const blocker = client.chat([{ role: 'user', content: 'slow-blocker' }]);
    const expired = client.chat([{ role: 'user', content: 'must-not-run' }], { deadline_ms: 10 });
    const expiredResult = await expired.then(() => 'resolved', () => 'rejected');
    await blocker;
    assert(expiredResult === 'rejected', 'queued request should reject after its total deadline');
    assert(!received.includes('must-not-run'), 'expired queued request must not reach Ollama');

    tests['client_queue'] = 'OK (priority, dedupe, deadline)';
    passed++;
  } catch (e) {
    tests['client_queue'] = `FAIL: ${(e as Error).message}`;
    failed++;
  } finally {
    if (mockServer) await new Promise<void>(resolve => mockServer!.close(() => resolve()));
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
