import { createHash } from 'node:crypto';
import { z } from 'zod';

/** Contexts that say nothing. The guide's rule: every saved fact gets a real context. */
const EMPTY_CONTEXTS = new Set(['general', 'misc', 'miscellaneous', 'other', 'none', 'n/a', 'na', 'default', 'unknown', 'context', 'test']);

export const MAX_CONTENT_CHARS = 600;
export const MIN_CONTENT_CHARS = 10;
export const MAX_TAGS = 10;

const TURN_PREFIX = /^\s*(user|assistant|human|ai|claude|system|me|you)\s*:/gim;

/** True when the text looks like pasted conversation rather than a fact: memory holds facts, not transcripts. */
export function looksLikeTranscript(text: string): boolean {
  const turns = text.match(TURN_PREFIX)?.length ?? 0;
  const lines = text.split('\n').filter((l) => l.trim()).length;
  return turns >= 2 || lines > 6;
}

export function normalizeContent(content: string): string {
  return content.trim().replace(/\s+/g, ' ');
}

export function contentHash(content: string): string {
  return createHash('sha256').update(normalizeContent(content).toLowerCase()).digest('hex');
}

const tag = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9:_./-]{0,49}$/, 'tags are lowercase letters, digits and : _ . / - (max 50 characters)');

const contentField = z
  .string()
  .refine((c) => !looksLikeTranscript(c), 'content looks like a conversation transcript. Save one short durable fact instead.')
  .transform(normalizeContent)
  .pipe(
    z
      .string()
      .min(MIN_CONTENT_CHARS, `content must be at least ${MIN_CONTENT_CHARS} characters`)
      .max(MAX_CONTENT_CHARS, `content must be at most ${MAX_CONTENT_CHARS} characters: save a short durable fact, not a document or transcript`),
  );

const contextField = z
  .string()
  .trim()
  .min(3, 'context is required: say where the fact comes from or why it matters')
  .max(200)
  .refine((c) => !EMPTY_CONTEXTS.has(c.toLowerCase()), 'context must be specific, not "general" or similar');

const documentIds = z.array(z.string().uuid()).max(5);

export const retainArgs = z.object({
  content: contentField,
  context: contextField,
  tags: z.array(tag).max(MAX_TAGS).default([]),
  /** Vault documents this fact points to, so recall can say where the full text lives. */
  document_ids: documentIds.default([]),
});

export const supersedeArgs = z.object({
  memory_id: z.string().uuid(),
  content: contentField,
  context: contextField,
  /** Defaults to the old fact's tags. */
  tags: z.array(tag).max(MAX_TAGS).optional(),
  document_ids: documentIds.optional(),
});

const projectSlug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_.-]{0,49}$/, 'project is a short name: lowercase letters, digits and . _ -');

export const wrapUpArgs = z.object({
  project: projectSlug,
  status: contentField,
  context: contextField.default('session wrap-up'),
  document_ids: documentIds.default([]),
});

export const reflectArgs = z.object({
  question: z.string().trim().min(1).max(2000),
  top_k: z.number().int().min(1).max(20).default(8),
  tags: z.array(tag).max(MAX_TAGS).optional(),
});

export const briefArgs = z.object({});

/** The tags that mark a project's current status fact. */
export const statusTags = (project: string): string[] => ['status', `project:${project}`];

export const recallArgs = z.object({
  query: z.string().trim().min(1).max(2000),
  top_k: z.number().int().min(1).max(20).default(5),
  tags: z.array(tag).max(MAX_TAGS).optional(),
});

export const forgetArgs = z.object({ memory_id: z.string().uuid() });
