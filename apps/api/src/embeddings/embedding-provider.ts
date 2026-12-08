import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors.js';
import { APP_CONFIG, type AppConfig } from '../config.js';

/**
 * Turns a search query into a vector. The model id and dimensions must match what the
 * worker used to index, because vectors from different models are not comparable.
 */
export abstract class EmbeddingProvider {
  abstract readonly modelId: string;
  abstract readonly dimensions: number;
  abstract embed(texts: string[]): Promise<number[][]>;
}

/** Deterministic and offline: texts sharing words get similar vectors. For tests and local development. */
export class FakeEmbeddingProvider extends EmbeddingProvider {
  readonly modelId = 'fake/hash-embedding';

  constructor(readonly dimensions = 64) {
    super();
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      const vec = new Array<number>(this.dimensions).fill(0);
      for (const word of text.toLowerCase().split(/\s+/)) {
        const cleaned = word.replace(/^[.,;:!?()[\]"']+|[.,;:!?()[\]"']+$/g, '');
        if (!cleaned) continue;
        const index = createHash('sha256').update(cleaned).digest().readUInt32BE(0) % this.dimensions;
        vec[index] = (vec[index] ?? 0) + 1;
      }
      const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0)) || 1;
      return vec.map((v) => v / norm);
    });
  }
}

export class OpenAIEmbeddingProvider extends EmbeddingProvider {
  readonly modelId: string;

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    readonly dimensions: number,
    private readonly baseUrl = 'https://api.openai.com/v1',
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    super();
    this.modelId = `openai/${model}`;
  }

  async embed(texts: string[]): Promise<number[][]> {
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: texts, dimensions: this.dimensions }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw unavailable('Could not reach the embedding provider');
    }
    // Provider failures are ours to report, never the caller's mistake and never an auth failure for them.
    if (!response.ok) throw unavailable(`Embedding provider returned ${response.status}`);
    const body = (await response.json()) as { data?: { index: number; embedding: number[] }[] };
    const vectors = [...(body.data ?? [])].sort((a, b) => a.index - b.index).map((d) => d.embedding);
    if (vectors.length !== texts.length || vectors.some((v) => v.length !== this.dimensions)) {
      throw unavailable('Embedding provider returned an unexpected response');
    }
    return vectors;
  }
}

function unavailable(message: string): ApiError {
  return new ApiError(503, 'embedding_unavailable', message);
}

export function createEmbeddingProvider(config: AppConfig): EmbeddingProvider {
  if (config.EMBEDDINGS_PROVIDER === 'openai') {
    return new OpenAIEmbeddingProvider(config.OPENAI_API_KEY ?? '', config.EMBEDDING_MODEL, config.EMBEDDING_DIMENSIONS);
  }
  return new FakeEmbeddingProvider(config.EMBEDDING_DIMENSIONS);
}

@Injectable()
export class EmbeddingProviderFactory {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}
  create(): EmbeddingProvider {
    return createEmbeddingProvider(this.config);
  }
}
