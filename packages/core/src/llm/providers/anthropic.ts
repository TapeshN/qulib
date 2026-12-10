import type { LlmCallOptions, LlmCallResult, LlmProvider } from '../provider.interface.js';
import type { TelemetrySink } from '../../telemetry/telemetry.interface.js';
import { emitTelemetry } from '../../telemetry/emit.js';
import { assertOutboundPromptSecretFree, redactSecretsInText } from '../../security/url-safety.js';

const DEFAULT_MODEL = 'claude-haiku-4-5-20251001';
const DEFAULT_ANTHROPIC_TIMEOUT_MS = 30_000;

function estimateTokensFromChars(chars: number): number {
  return Math.max(0, Math.ceil(chars / 4));
}

export type AnthropicProviderOptions = {
  model?: string;
  timeoutMs?: number;
  telemetry?: TelemetrySink;
  sessionId?: string;
};

export class AnthropicProvider implements LlmProvider {
  readonly name = 'anthropic';
  readonly model: string;
  private readonly timeoutMs: number;
  private readonly telemetry?: TelemetrySink;
  private readonly sessionId: string;

  constructor(options?: AnthropicProviderOptions) {
    this.model = options?.model ?? DEFAULT_MODEL;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_ANTHROPIC_TIMEOUT_MS;
    this.telemetry = options?.telemetry;
    this.sessionId = options?.sessionId ?? 'anonymous';
  }

  async call(prompt: string, maxOutputTokens: number, options?: LlmCallOptions): Promise<LlmCallResult> {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');

    const safePrompt = redactSecretsInText(prompt);
    const safeSystem = options?.system ? redactSecretsInText(options.system) : undefined;
    // Independent provider-boundary deny scan: fail closed if any residual tainted secret
    // or unredacted Cookie/Set-Cookie/Authorization/JWT/API-key syntax survived scrubbing.
    assertOutboundPromptSecretFree(safePrompt, undefined, 'Anthropic user prompt');
    if (safeSystem) {
      assertOutboundPromptSecretFree(safeSystem, undefined, 'Anthropic system prompt');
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
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: maxOutputTokens,
          ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(safeSystem ? { system: safeSystem } : {}),
          messages: [{ role: 'user', content: safePrompt }],
        }),
      });

      if (!response.ok) {
        const errBody = redactSecretsInText(await response.text()).slice(0, 500);
        emitTelemetry(this.telemetry, 'llm.call.failed', this.sessionId, {
          model: this.model,
          error: `${response.status} ${errBody}`,
          provider: this.name,
        });
        throw new Error(`LLM call failed: ${response.status} ${errBody}`);
      }

      const data = (await response.json()) as {
        content: Array<{ type: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
        model?: string;
      };
      const text = data.content.find((b) => b.type === 'text')?.text ?? '';
      const inTok = data.usage?.input_tokens;
      const outTok = data.usage?.output_tokens;
      const durationMs = Date.now() - started;

      let result: LlmCallResult;
      if (typeof inTok === 'number' && typeof outTok === 'number') {
        result = {
          text,
          usage: {
            provider: this.name,
            model: data.model ?? this.model,
            inputTokens: inTok,
            outputTokens: outTok,
            dataQuality: 'actual',
          },
        };
      } else {
        const inputTokens = estimateTokensFromChars(prompt.length);
        const outputTokens = estimateTokensFromChars(text.length);
        result = {
          text,
          usage: {
            provider: this.name,
            model: data.model ?? this.model,
            inputTokens,
            outputTokens,
            dataQuality: 'estimated',
          },
        };
      }

      const u = result.usage;
      emitTelemetry(this.telemetry, 'llm.call.completed', this.sessionId, {
        model: this.model,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        durationMs,
        provider: this.name,
      });
      return result;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('LLM call failed:')) {
        throw err;
      }
      const isAbort = err instanceof Error && (err.name === 'AbortError' || controller.signal.aborted);
      const msg = isAbort
        ? `Anthropic LLM call timed out after ${this.timeoutMs}ms`
        : err instanceof Error
        ? err.message
        : String(err);
      emitTelemetry(this.telemetry, 'llm.call.failed', this.sessionId, {
        model: this.model,
        error: msg.slice(0, 500),
        provider: this.name,
      });
      if (isAbort) {
        throw new Error(msg);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
