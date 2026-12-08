/** File types the worker can read. Anything else is refused at upload instead of failing later. */
export const SUPPORTED_EXTENSIONS = ['.txt', '.text', '.log', '.csv', '.md', '.markdown', '.html', '.htm', '.pdf', '.docx'] as const;

/**
 * Makes a client-supplied file name safe to use as part of an object key: no directories,
 * no control characters, no leading dots, bounded length. Returns null when nothing usable remains.
 */
export function safeFilename(raw: string): string | null {
  // Browsers send UTF-8 names as latin1 through multer; undo that when it round-trips cleanly.
  const decoded = Buffer.from(raw, 'latin1').toString('utf8');
  const name = (decoded.includes('�') ? raw : decoded).split(/[\\/]/).pop() ?? '';
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^\p{L}\p{N}._ ()-]+/gu, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s_]+/, '')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= 200) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const ext = dot > 0 && cleaned.length - dot <= 10 ? cleaned.slice(dot) : '';
  return cleaned.slice(0, 200 - ext.length) + ext;
}

export function isSupported(filename: string): boolean {
  const lower = filename.toLowerCase();
  return SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}
