/**
 * An MCP caller must not choose the Ollama endpoint: llmBaseUrl may only restate the
 * host-configured origin, so a caller cannot POST to another loopback port or path.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AnalyzeInputSchema, ValidateSpecInputSchema } from '../index.js';

const base = { url: 'https://app.example.com' };

test('llmBaseUrl other than the host-configured Ollama origin is rejected', () => {
  const saved = process.env.QULIB_OLLAMA_BASE_URL;
  delete process.env.QULIB_OLLAMA_BASE_URL;
  try {
    for (const bad of [
      'http://127.0.0.1:6379/?x=',
      'http://127.0.0.1:6379',
      'http://127.0.0.1:11434/admin',
      'http://user:pw@127.0.0.1:11434',
      'http://127.0.0.1:11434/#x',
    ]) {
      assert.equal(AnalyzeInputSchema.safeParse({ ...base, llmBaseUrl: bad }).success, false, bad);
    }
    assert.equal(AnalyzeInputSchema.safeParse({ ...base, llmBaseUrl: 'http://127.0.0.1:11434' }).success, true);
    assert.equal(AnalyzeInputSchema.safeParse(base).success, true);
    const spec = ValidateSpecInputSchema.shape.llmBaseUrl;
    assert.equal(spec.safeParse('http://127.0.0.1:6379/?x=').success, false);
  } finally {
    if (saved === undefined) delete process.env.QULIB_OLLAMA_BASE_URL;
    else process.env.QULIB_OLLAMA_BASE_URL = saved;
  }
});
