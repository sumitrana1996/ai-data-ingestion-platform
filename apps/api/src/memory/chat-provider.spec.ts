import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../common/errors.js';
import { OpenAICompatibleChatProvider } from './chat-provider.js';

const ok = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });

describe('OpenAICompatibleChatProvider', () => {
  it('posts to the configured base URL, with a key only when one is set', async () => {
    const fetchFn = vi.fn().mockImplementation(async () => ok(' hello '));
    const local = new OpenAICompatibleChatProvider('http://localhost:8080/v1/', 'qwen', undefined, fetchFn);
    expect(await local.complete('sys', 'user')).toBe('hello');
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('http://localhost:8080/v1/chat/completions');
    expect((init.headers as Record<string, string>)['Authorization']).toBeUndefined();
    expect(JSON.parse(init.body as string).model).toBe('qwen');

    const hosted = new OpenAICompatibleChatProvider('https://api.openai.com/v1', 'gpt', 'k', fetchFn);
    await hosted.complete('s', 'u');
    expect((fetchFn.mock.calls[1]![1].headers as Record<string, string>)['Authorization']).toBe('Bearer k');
  });

  it('turns failures into a reflect_unavailable error', async () => {
    for (const fetchFn of [vi.fn().mockRejectedValue(new Error('down')), vi.fn().mockImplementation(async () => new Response('x', { status: 500 })), vi.fn().mockImplementation(async () => ok(''))]) {
      const p = new OpenAICompatibleChatProvider('http://x/v1', 'm', undefined, fetchFn);
      await expect(p.complete('s', 'u')).rejects.toMatchObject({ code: 'reflect_unavailable' } satisfies Partial<ApiError>);
    }
  });
});
