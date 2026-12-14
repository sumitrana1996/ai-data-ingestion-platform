import { describe, expect, it } from 'vitest';
import { contentHash, looksLikeTranscript, forgetArgs, recallArgs, retainArgs } from './memory-rules.js';

const ok = { content: 'The staging API runs on port 8080 behind Caddy.', context: 'deploy notes' };

describe('retainArgs', () => {
  it('accepts a short fact and lowercases tags', () => {
    const r = retainArgs.parse({ ...ok, tags: ['Project:Ingestion', 'status'] });
    expect(r.tags).toEqual(['project:ingestion', 'status']);
  });
  it('rejects empty or generic contexts', () => {
    for (const context of ['', '  ', 'general', 'General', 'misc', 'n/a']) {
      expect(retainArgs.safeParse({ ...ok, context }).success).toBe(false);
    }
  });
  it('rejects too short and too long content', () => {
    expect(retainArgs.safeParse({ ...ok, content: 'hi' }).success).toBe(false);
    expect(retainArgs.safeParse({ ...ok, content: 'x'.repeat(601) }).success).toBe(false);
  });
  it('rejects bad tags and too many tags', () => {
    expect(retainArgs.safeParse({ ...ok, tags: ['has space'] }).success).toBe(false);
    expect(retainArgs.safeParse({ ...ok, tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }).success).toBe(false);
  });
});

describe('transcript check', () => {
  it('flags speaker turns and long multi-line pastes', () => {
    expect(looksLikeTranscript('User: hi\nAssistant: hello')).toBe(true);
    expect(retainArgs.safeParse({ ...ok, content: 'User: hi there\nAssistant: hello friend' }).success).toBe(false);
    expect(looksLikeTranscript(Array.from({ length: 8 }, (_, i) => `line ${i}`).join('\n'))).toBe(true);
  });
  it('allows a normal fact', () => {
    expect(looksLikeTranscript(ok.content)).toBe(false);
    expect(looksLikeTranscript('Decision: use Postgres.\nReason: one less service.')).toBe(false);
  });
});

describe('contentHash', () => {
  it('ignores case and whitespace differences', () => {
    expect(contentHash('Port  8080 ')).toBe(contentHash('port 8080'));
    expect(contentHash('port 8080')).not.toBe(contentHash('port 8081'));
  });
});

describe('recall and forget args', () => {
  it('apply defaults and limits', () => {
    expect(recallArgs.parse({ query: 'port' }).top_k).toBe(5);
    expect(recallArgs.safeParse({ query: 'port', top_k: 21 }).success).toBe(false);
    expect(forgetArgs.safeParse({ memory_id: 'nope' }).success).toBe(false);
  });
});
