import type { HarnessConfig } from '../schemas/config.schema.js';
import type { LlmProvider } from './provider.interface.js';
import type { TelemetrySink } from '../telemetry/telemetry.interface.js';
import { AnthropicProvider } from './providers/anthropic.js';
import { OllamaProvider } from './providers/ollama.js';

export type CreateProviderInput = Pick<HarnessConfig, 'llmProvider' | 'llmModel' | 'llmBaseUrl' | 'noEgress'> & {
  telemetry?: TelemetrySink;
  telemetrySessionId?: string;
};

export function isNoEgressActive(explicitNoEgress?: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (explicitNoEgress === true) return true;
  if (explicitNoEgress === false) return false;
  return env.QULIB_NO_EGRESS === '1' || env.QULIB_NO_EGRESS?.toLowerCase() === 'true';
}

// TODO(@qulib/cost-intelligence): When OpenAI or Vertex provider types are added,
// LlmUsageRecord.estimatedCostUsd must be populated from provider-specific pricing tables.
// The cost-intelligence schema already supports this field — it is currently unused.

export function createProvider(config: CreateProviderInput = {}): LlmProvider {
  const noEgress = isNoEgressActive(config.noEgress);
  const provider = config.llmProvider ?? 'anthropic';

  if (noEgress && provider !== 'ollama') {
    throw new Error(
      `No-egress violation: cloud LLM provider "${provider}" is blocked when noEgress is active. Use llmProvider="ollama" (loopback) or deterministic mode (enableLlmScenarios=false).`
    );
  }

  if (provider === 'anthropic') {
    return new AnthropicProvider({
      model: config.llmModel,
      telemetry: config.telemetry,
      sessionId: config.telemetrySessionId,
    });
  }

  if (provider === 'ollama') {
    return new OllamaProvider({
      model: config.llmModel,
      baseUrl: config.llmBaseUrl,
      noEgress,
      telemetry: noEgress ? undefined : config.telemetry,
      sessionId: config.telemetrySessionId,
    });
  }

  throw new Error(`Unsupported llmProvider: ${String(provider)}`);
}
