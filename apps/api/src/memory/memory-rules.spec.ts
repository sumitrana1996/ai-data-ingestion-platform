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

import { briefArgs, reflectArgs, statusTags, supersedeArgs, wrapUpArgs } from './memory-rules.js';

describe('phase 2 to 6 args', () => {
  it('validate document links, supersede, wrap-up and reflect', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(retainArgs.parse({ ...ok, document_ids: [id] }).document_ids).toEqual([id]);
    expect(retainArgs.safeParse({ ...ok, document_ids: ['x'] }).success).toBe(false);
    expect(retainArgs.safeParse({ ...ok, document_ids: Array(6).fill(id) }).success).toBe(false);
    expect(supersedeArgs.parse({ memory_id: id, ...ok }).tags).toBeUndefined();
    expect(wrapUpArgs.parse({ project: 'Ingest', status: 'Shipped the memory bank today.' })).toMatchObject({ project: 'ingest', context: 'session wrap-up' });
    expect(wrapUpArgs.safeParse({ project: 'bad name', status: 'Shipped the memory bank today.' }).success).toBe(false);
    expect(statusTags('ingest')).toEqual(['status', 'project:ingest']);
    expect(reflectArgs.parse({ question: 'what is up' }).top_k).toBe(8);
    expect(briefArgs.parse({})).toEqual({});
  });
});
