import { ApiError } from '../common/errors.js';
import type { AppConfig } from '../config.js';

/** A chat model, used only by the optional `reflect` tool. Swap the implementation to change the model. */
export abstract class ChatProvider {
  abstract readonly name: string;
  abstract complete(system: string, user: string): Promise<string>;
}

export const CHAT_PROVIDER = Symbol('CHAT_PROVIDER');

/** Any server that speaks the OpenAI chat completions API: the hosted API, llama.cpp, LM Studio or Ollama. */
export class OpenAICompatibleChatProvider extends ChatProvider {
  readonly name: string;

  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly apiKey: string | undefined,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    super();
    this.name = `${new URL(baseUrl).host}/${model}`;
  }

  async complete(system: string, user: string): Promise<string> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify({
          model: this.model,
          temperature: 0.2,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        // Reflect is slow on a local model: give it room, but never hang a request forever.
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new ApiError(502, 'reflect_unavailable', 'The reflect model could not be reached. Use recall instead.');
    }
    if (!res.ok) throw new ApiError(502, 'reflect_unavailable', `The reflect model answered ${res.status}. Use recall instead.`);
    const data = (await res.json().catch(() => null)) as { choices?: { message?: { content?: string } }[] } | null;
    const text = data?.choices?.[0]?.message?.content?.trim();
    if (!text) throw new ApiError(502, 'reflect_unavailable', 'The reflect model returned no answer. Use recall instead.');
    return text;
  }
}

/** Offline and deterministic: lists the facts it was given. For tests and local development. */
export class FakeChatProvider extends ChatProvider {
  readonly name = 'fake';
  async complete(_system: string, user: string): Promise<string> {
    const facts = user.split('\n').filter((l) => l.startsWith('- '));
    return `Based on ${facts.length} saved fact(s):\n${facts.join('\n')}`;
  }
}

export function createChatProvider(config: AppConfig): ChatProvider | null {
  if (config.REFLECT_PROVIDER === 'openai') {
    return new OpenAICompatibleChatProvider(config.REFLECT_BASE_URL, config.REFLECT_MODEL, config.REFLECT_API_KEY ?? config.OPENAI_API_KEY);
  }
  if (config.REFLECT_PROVIDER === 'fake') return new FakeChatProvider();
  return null;
}
