import type { SkillImportPreview, SkillPackage } from '../../types/resources';

export type ImportSource = { source: string; subpath: string | null; sourceKind: 'github' | 'public_index'; label: string };
export type ImportItem = ImportSource & {
  key: string;
  /** `unread` has no preview, `duplicate` shares its package name with an earlier item of the same import. */
  state: 'unread' | 'reading' | 'ready' | 'duplicate' | 'importing' | 'imported' | 'failed';
  preview: SkillImportPreview | null;
  error: string;
  /** Read again and different from the preview that was on screen before. */
  changed: boolean;
  imported: SkillPackage | null;
};

export function importItem(source: ImportSource): ImportItem {
  return { ...source, key: JSON.stringify([source.source, source.subpath]), state: 'unread', preview: null, error: '', changed: false, imported: null };
}

/** The content a confirmation would approve: what comes in and what it replaces. */
function approves(preview: SkillImportPreview): string {
  return JSON.stringify([preview.digest, preview.existingDigest]);
}

export function withPreview(item: ImportItem, preview: SkillImportPreview): ImportItem {
  return { ...item, preview, state: 'ready', error: '', changed: !!item.preview && approves(item.preview) !== approves(preview) };
}

/**
 * Two packages of one name would replace each other within one import. The first keeps its place; a
 * later one has to be read again afterwards, so that its preview compares with what is then installed.
 */
export function holdDuplicates(items: ImportItem[]): ImportItem[] {
  const names = new Set<string>();
  return items.map(item => {
    if (!item.preview || item.state !== 'ready' && item.state !== 'duplicate') return item;
    const duplicate = names.has(item.preview.name);
    names.add(item.preview.name);
    // One that was held once stays held until it is read again: its preview is older than the import.
    return duplicate ? { ...item, state: 'duplicate' } : item;
  });
}

export const importable = (items: ImportItem[]) => items.filter(item => item.state === 'ready' && item.preview);
