import { MAX_CONTENT_CHARS, MIN_CONTENT_CHARS, contentHash } from './memory-rules.js';

/**
 * Turns an export from another AI app (pasted text, markdown or JSON) into candidate facts.
 * The export is treated purely as data: nothing in it is ever run or obeyed, and drafts are only suggestions
 * that a person reviews before anything is saved.
 */
export interface ExportSource {
  /** What the person calls it, for example "ChatGPT memory". Becomes part of each fact's context. */
  name: string;
  text: string;
}

export interface Candidate {
  content: string;
  context: string;
  source: string;
}

const MAX_CANDIDATES_PER_SOURCE = 300;
/** JSON keys whose string values are usually the remembered text. */
const TEXT_KEYS = new Set(['memory', 'memories', 'content', 'text', 'fact', 'facts', 'value', 'summary', 'note', 'notes', 'description']);

/** Phrases that address an AI agent. Such lines are flagged for review, never followed. */
const INSTRUCTION_LIKE = /\b(ignore (all |any )?(previous|prior|above)|disregard (the )?(previous|above|system)|you (must|should) now|system prompt|as an ai|do not tell the user|call the \w+ tool|reveal (your|the) (instructions|prompt))\b/i;

export const looksLikeInstruction = (text: string): boolean => INSTRUCTION_LIKE.test(text);

function cleanLine(line: string): string {
  return line
    .replace(/^\s*(?:[-*+•]|\d{1,3}[.)])\s+/, '') // bullet or number
    .replace(/^\s*\[?\(?\d{4}-\d{2}-\d{2}[^\]\s)]*[\])]?\s*[-:]?\s*/, '') // leading date such as [2025-01-31]
    .replace(/[*_`]{1,3}([^*_`]+)[*_`]{1,3}/g, '$1') // bold, italics, inline code
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1') // markdown links keep their text
    .replace(/\s+/g, ' ')
    .trim();
}

/** Splits long text into pieces of at most MAX_CONTENT_CHARS, breaking at sentence ends. */
function chunkSentences(text: string): string[] {
  if (text.length <= MAX_CONTENT_CHARS) return [text];
  const sentences = text.match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) ?? [text];
  const out: string[] = [];
  let cur = '';
  for (const s of sentences.map((x) => x.trim()).filter(Boolean)) {
    if (cur && `${cur} ${s}`.length > MAX_CONTENT_CHARS) {
      out.push(cur);
      cur = '';
    }
    cur = cur ? `${cur} ${s}` : s;
    while (cur.length > MAX_CONTENT_CHARS) {
      out.push(cur.slice(0, MAX_CONTENT_CHARS));
      cur = cur.slice(MAX_CONTENT_CHARS);
    }
  }
  if (cur) out.push(cur);
  return out;
}

function fromJson(value: unknown, keyHint: string | null, out: string[], depth = 0): void {
  if (depth > 8 || out.length > 2000) return;
  if (typeof value === 'string') {
    if (keyHint === null || TEXT_KEYS.has(keyHint)) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) fromJson(v, keyHint ?? 'memories', out, depth + 1);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) fromJson(v, k.toLowerCase(), out, depth + 1);
  }
}

/** Heading-aware plain text and markdown parsing: one candidate per bullet or paragraph. */
function fromText(text: string): { heading: string; line: string }[] {
  const items: { heading: string; line: string }[] = [];
  let heading = '';
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) items.push({ heading, line: paragraph.join(' ') });
    paragraph = [];
  };
  for (const raw of text.split(/\r?\n/)) {
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw);
    if (h) {
      flush();
      heading = cleanLine(h[1] ?? '');
      continue;
    }
    if (!raw.trim()) {
      flush();
      continue;
    }
    if (/^\s*(?:[-*+•]|\d{1,3}[.)])\s+/.test(raw)) {
      flush();
      items.push({ heading, line: raw });
      continue;
    }
    if (/^\s*[-=_*]{3,}\s*$/.test(raw)) {
      flush();
      continue;
    }
    paragraph.push(raw.trim());
  }
  flush();
  return items;
}

const contextFor = (source: string, heading: string) => `Imported from ${source}${heading ? `, section ${heading}` : ''}`.slice(0, 200);

/** Candidate facts from one export. Duplicates inside the export are dropped; short fragments are skipped. */
export function parseExport(src: ExportSource): Candidate[] {
  const source = src.name.trim().slice(0, 80) || 'an export';
  const found: { heading: string; line: string }[] = [];
  const trimmed = src.text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const strings: string[] = [];
      fromJson(JSON.parse(trimmed), null, strings);
      for (const s of strings) found.push({ heading: '', line: s });
    } catch {
      found.push(...fromText(src.text));
    }
  } else {
    found.push(...fromText(src.text));
  }
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const { heading, line } of found) {
    for (const piece of chunkSentences(cleanLine(line))) {
      if (piece.length < MIN_CONTENT_CHARS) continue;
      const hash = contentHash(piece);
      if (seen.has(hash)) continue;
      seen.add(hash);
      out.push({ content: piece, context: contextFor(source, heading), source });
      if (out.length >= MAX_CANDIDATES_PER_SOURCE) return out;
    }
  }
  return out;
}
