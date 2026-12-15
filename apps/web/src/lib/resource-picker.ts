/** Logic behind "choose what to index": which connectors can list their contents, and how a choice is stored. */

export interface Choice {
  id: string;
  name: string;
}

/** Connected accounts that can list their folders, repositories or channels. Notion's pages are picked on its own consent screen. */
export const PICKABLE = ['google_drive', 'github', 'slack'] as const;

export function isPickable(type: string): boolean {
  return (PICKABLE as readonly string[]).includes(type);
}

/** The form field each connector keeps its choice in (see `APP_SOURCES`). */
export const PICK_FIELD: Record<string, 'folder' | 'repos' | 'channels'> = { google_drive: 'folder', github: 'repos', slack: 'channels' };

export function toggle(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

export function filterChoices(choices: Choice[], query: string): Choice[] {
  const q = query.trim().toLowerCase();
  return q ? choices.filter((c) => c.name.toLowerCase().includes(q)) : choices;
}

/** Plain-language statement of what will be indexed, shown before the source is added. */
export function describePick(type: string, selected: string[], folderName?: string): string {
  if (type === 'google_drive') return selected.length ? `Only the folder “${folderName ?? selected[0]}” and its subfolders` : 'Your whole Drive';
  const noun = type === 'github' ? ['repository', 'repositories'] : ['channel', 'channels'];
  if (!selected.length) return `Every ${noun[0]} this account can read`;
  return `${selected.length} ${selected.length === 1 ? noun[0] : noun[1]} only`;
}
