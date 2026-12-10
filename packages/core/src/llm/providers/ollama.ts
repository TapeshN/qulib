import type { LlmCallOptions, LlmCallResult, LlmProvider } from '../provider.interface.js';
import type { TelemetrySink } from '../../telemetry/telemetry.interface.js';
import { emitTelemetry } from '../../telemetry/emit.js';
import { isNoEgressActive } from '../provider-registry.js';
import { assertOutboundPromptSecretFree, redactSecretsInText } from '../../security/url-safety.js';
import {
  assertAllowedBrowserTargetUrl,
  buildMcpBrowserNetworkPolicy,
} from '../../security/network-policy.js';

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
export const DEFAULT_OLLAMA_MODEL = 'qwen3.5:9b';
const DEFAULT_OLLAMA_TIMEOUT_MS = 60_000;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function assertLoopbackBaseUrl(urlStr: string, context = 'noEgress'): void {
  if (!isLoopbackUrl(urlStr)) {
    throw new Error(
      `No-egress violation (${context}): Ollama base URL "${urlStr}" is not a loopback address (expected 127.0.0.1, localhost, or ::1).`
    );
  }
}

function estimateTokensFromChars(chars: number): number {
  return Math.max(0, Math.ceil(chars / 4));
}

export type OllamaProviderOptions = {
  model?: string;
  baseUrl?: string;
  noEgress?: boolean;
  timeoutMs?: number;
  think?: boolean;
  telemetry?: TelemetrySink;
  sessionId?: string;
};

export class OllamaProvider implements LlmProvider {
  readonly name = 'ollama';
  readonly model: string;
  readonly baseUrl: string;
  private readonly noEgress: boolean;
  private readonly timeoutMs: number;
  private readonly think: boolean;
  private readonly telemetry?: TelemetrySink;
  private readonly sessionId: string;

  constructor(options?: OllamaProviderOptions) {
    this.model = options?.model ?? process.env.QULIB_OLLAMA_MODEL ?? DEFAULT_OLLAMA_MODEL;
    const rawBase = options?.baseUrl ?? process.env.QULIB_OLLAMA_BASE_URL ?? DEFAULT_OLLAMA_BASE_URL;
    this.baseUrl = rawBase.replace(/\/+$/, '');
    this.noEgress = isNoEgressActive(options?.noEgress);
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS;
    this.think = options?.think ?? false;
    this.telemetry = this.noEgress ? undefined : options?.telemetry;
    this.sessionId = options?.sessionId ?? 'anonymous';

    // Enforce loopback-only baseUrl by default even when noEgress is false, preventing
    // untrusted MCP/config llmBaseUrl overrides from exfiltrating crawled/PRD prompts or performing POST SSRF.
    // Remote Ollama requires explicit host-operator opt-in (QULIB_ALLOW_REMOTE_OLLAMA=1) AND noEgress=false.
    if (this.noEgress || process.env.QULIB_ALLOW_REMOTE_OLLAMA !== '1') {
      assertLoopbackBaseUrl(this.baseUrl, 'OllamaProvider');
    }
  }

  async call(prompt: string, maxOutputTokens: number, options?: LlmCallOptions): Promise<LlmCallResult> {
    if (this.noEgress || process.env.QULIB_ALLOW_REMOTE_OLLAMA !== '1') {
      assertLoopbackBaseUrl(this.baseUrl, 'OllamaProvider.call');
    } else {
      await assertAllowedBrowserTargetUrl(
        this.baseUrl,
        buildMcpBrowserNetworkPolicy(),
        'OllamaProvider.baseUrl'
      );
    }

    const safePrompt = redactSecretsInText(prompt);
    const safeSystem = options?.system ? redactSecretsInText(options.system) : undefined;
    assertOutboundPromptSecretFree(safePrompt, undefined, 'Ollama user prompt');
    if (safeSystem) {
      assertOutboundPromptSecretFree(safeSystem, undefined, 'Ollama system prompt');
    }
    const started = Date.now();
    emitTelemetry(this.telemetry, 'llm.call.started', this.sessionId, {
      model: this.model,
      promptLength: safePrompt.length,
      provider: this.name,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
      if (safeSystem) {
        messages.push({ role: 'system', content: safeSystem });
      }
      messages.push({ role: 'user', content: safePrompt });

      const response = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
        body: JSON.stringify({
          model: this.model,
          stream: false,
          think: this.think,
          messages,
          options: {
            num_predict: maxOutputTokens,
            ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
          },
        }),
      });

      if (response.status >= 300 && response.status < 400) {
        throw new Error(
          `No-egress violation: OllamaProvider refuses HTTP redirect (${response.status}) to prevent prompt exfiltration.`
        );
      }
      if ((this.noEgress || process.env.QULIB_ALLOW_REMOTE_OLLAMA !== '1') && response.url) {
        assertLoopbackBaseUrl(response.url, 'OllamaProvider.response');
      }

      if (!response.ok) {
        const errBody = redactSecretsInText(await response.text()).slice(0, 300);
        emitTelemetry(this.telemetry, 'llm.call.failed', this.sessionId, {
          model: this.model,
          error: `${response.status} ${errBody}`,
          provider: this.name,
        });
        throw new Error(`LLM call failed: ${response.status} ${errBody}`);
      }

      const data = (await response.json()) as {
        model?: string;
        message?: { content?: string };
        response?: string;
        prompt_eval_count?: number;
        eval_count?: number;
      };

      const text = data.message?.content ?? data.response ?? '';
      const inTok = data.prompt_eval_count;
      const outTok = data.eval_count;
      const durationMs = Date.now() - started;

      const hasActualUsage = typeof inTok === 'number' && typeof outTok === 'number';
      const result: LlmCallResult = {
        text,
        usage: {
          provider: this.name,
          model: data.model ?? this.model,
          inputTokens: hasActualUsage ? inTok : estimateTokensFromChars(prompt.length),
          outputTokens: hasActualUsage ? outTok : estimateTokensFromChars(text.length),
          dataQuality: hasActualUsage ? 'actual' : 'estimated',
        },
      };

      emitTelemetry(this.telemetry, 'llm.call.completed', this.sessionId, {
        model: this.model,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        durationMs,
        provider: this.name,
      });

      return result;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('LLM call failed:')) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      emitTelemetry(this.telemetry, 'llm.call.failed', this.sessionId, {
        model: this.model,
        error: msg.slice(0, 500),
        provider: this.name,
      });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
