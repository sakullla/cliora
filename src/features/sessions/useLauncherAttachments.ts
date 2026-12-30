import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open } from '@tauri-apps/plugin-dialog';
import type { AcpWorktreeChanges } from '../../types/acp';
import {
  ACP_IMAGE_BYTES, ACP_IMAGE_LIMIT, ACP_IMAGE_TYPES, baseName, formatGitDiffContextContent, nextFileIndex, nextImageIndex,
  readBase64, removeFileReference, removeImageReference, validateImageDataUrl, withImageDataUrl, type ComposerAttachment,
} from './acp/composerModel';

/** The scope is editor state only. It never travels in the launch request. */
export type LaunchAttachment = ComposerAttachment & { scope: string };
export type AttachmentTarget = 'chat' | 'terminal' | 'endpoint' | 'custom';

export function launchAttachmentBlock(items: LaunchAttachment[], scope: string, target: AttachmentTarget) {
  if (!items.length) return null;
  if (target === 'endpoint') return { message: 'sessions.launcherAttachmentsEndpointBlocked', rejected: items } as const;
  const foreign = items.filter(item => item.scope !== scope);
  if (foreign.length) return { message: 'sessions.launcherAttachmentsScopeChanged', rejected: foreign } as const;
  const files = items.filter(item => item.type !== 'context');
  if (files.length && target === 'custom') return { message: 'sessions.launcherAttachmentsCustomBlocked', rejected: files } as const;
  if (files.length && target === 'terminal') return { message: 'sessions.launcherAttachmentsTerminalBlocked', rejected: files } as const;
  return null;
}

type PendingImage = { name: string; id: string };
let id = 0;
const newId = () => `launcher-attachment-${++id}`;

/** File paths come from the native picker. Images are read inline, in selection order,
 * even across overlapping pastes. Only the live tray is ever appended to or edited. */
export function useLauncherAttachments({
  scope, items, onChange, enabled, draft, onEdit,
}: {
  scope: string;
  items: LaunchAttachment[];
  onChange?: (items: LaunchAttachment[]) => void;
  enabled: boolean;
  draft: string;
  onEdit: (text: string, caret: number) => void;
}) {
  const { t } = useTranslation();
  const tray = useRef(items);
  const pendingRef = useRef<PendingImage[]>([]);
  const queue = useRef(Promise.resolve());
  const generation = useRef(0);
  const [pending, setPending] = useState<PendingImage[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [picking, setPicking] = useState(false);

  useLayoutEffect(() => { tray.current = items; }, [items]);
  useLayoutEffect(() => {
    setErrors([]);
    setPicking(false);
    setPending(pendingRef.current);
    return () => {
      generation.current++;
      pendingRef.current = [];
      queue.current = Promise.resolve();
    };
  }, [scope]);

  function update(next: LaunchAttachment[]) {
    tray.current = next;
    onChange?.(next);
  }
  function finish(entry: PendingImage) {
    pendingRef.current = pendingRef.current.filter(item => item !== entry);
    if (!pendingRef.current.length) queue.current = Promise.resolve();
    setPending(pendingRef.current);
  }
  function clearErrors() { setErrors([]); }
  function warn(message: string) {
    setErrors(current => current.includes(message) ? current : [...current, message]);
  }

  function attachChanges(changes: AcpWorktreeChanges) {
    if (!enabled || !onChange) return;
    const formatted = formatGitDiffContextContent(changes);
    const name = changes.branch ? `git:${changes.branch}` : 'git';
    update([
      ...tray.current.filter(item => !(item.type === 'context' && item.kind === 'git_diff')),
      {
        id: newId(), type: 'context', scope, kind: 'git_diff', name: 'git-diff',
        label: `${name} (${changes.files.length})`, content: formatted.content, truncated: formatted.truncated,
      },
    ]);
  }

  function addPaths(paths: string[]) {
    if (!enabled || !onChange || !paths.length) return;
    const next = [...tray.current];
    const known = new Set(next.flatMap(item => item.type === 'file' ? [item.path] : []));
    for (const path of paths) {
      if (!path.trim() || known.has(path)) continue;
      if (!/^(?:[a-z]:[\\/]|\\\\|\/)/i.test(path) || path.includes('\0')) {
        warn(t('sessions.launcherFilePickFailed'));
        continue;
      }
      known.add(path);
      next.push({ id: newId(), type: 'file', path, name: baseName(path), index: nextFileIndex(next), scope });
    }
    update(next);
  }

  async function pickFiles(directory: string | null) {
    if (picking || !enabled || !onChange) return;
    const request = generation.current;
    setPicking(true);
    clearErrors();
    try {
      const picked = await open({
        multiple: true, directory: false, defaultPath: directory ?? undefined,
        title: t('sessions.acpAttachFilePick'),
      });
      if (request === generation.current && picked) addPaths(typeof picked === 'string' ? [picked] : picked);
    } catch {
      if (request === generation.current) warn(t('sessions.launcherFilePickFailed'));
    } finally {
      if (request === generation.current) setPicking(false);
    }
  }

  function addImages(files: File[]) {
    if (!enabled || !onChange || !files.length) return;
    clearErrors();
    let count = tray.current.filter(item => item.type === 'image').length + pendingRef.current.length;
    for (const file of files) {
      const name = file.name || t('sessions.acpAttachmentTypeImage');
      if (!file.type.startsWith('image/')) { warn(t('sessions.launcherChoosePath', { name })); continue; }
      if (!ACP_IMAGE_TYPES.includes(file.type)) { warn(t('sessions.launcherAttachmentsUnsupportedType', { name })); continue; }
      if (!file.size) { warn(t('sessions.acpImageEmpty', { name })); continue; }
      if (file.size > ACP_IMAGE_BYTES) { warn(t('sessions.launcherAttachmentsTooLarge', { name })); continue; }
      if (count >= ACP_IMAGE_LIMIT) { warn(t('sessions.launcherAttachmentsUnsupportedCount', { limit: ACP_IMAGE_LIMIT })); continue; }
      count++;
      const entry = { name, id: newId() };
      pendingRef.current = [...pendingRef.current, entry];
      queue.current = queue.current.then(async () => {
        const live = () => pendingRef.current.includes(entry);
        if (!live()) return;
        try {
          const dataBase64 = await readBase64(file);
          if (!live()) return;
          if (!dataBase64 || !await validateImageDataUrl(file.type, dataBase64)) {
            if (live()) warn(t('sessions.acpImageCorrupt', { name }));
            return;
          }
          if (!live()) return;
          const image = withImageDataUrl({
            id: entry.id, type: 'image', name, mimeType: file.type, size: file.size,
            index: nextImageIndex(tray.current), dataBase64,
          });
          update([...tray.current, { ...image, scope }]);
        } catch {
          if (live()) warn(t('sessions.acpImageReadFailed', { name }));
        } finally {
          if (live()) finish(entry);
        }
      });
    }
    setPending(pendingRef.current);
  }

  function remove(targets: LaunchAttachment[]) {
    let cleaned = { text: draft, caret: draft.length };
    for (const item of targets) {
      if (item.type === 'file' && item.index != null) cleaned = removeFileReference(cleaned.text, item.index);
      if (item.type === 'image' && item.index != null) cleaned = removeImageReference(cleaned.text, item.index);
    }
    if (cleaned.text !== draft) onEdit(cleaned.text, cleaned.caret);
    update(tray.current.filter(item => !targets.includes(item)));
  }

  return {
    addImages, addPaths, pickFiles, attachChanges, remove, pending, cancel: finish, errors, clearErrors, warn,
    busy: picking || pending.length > 0,
  };
}
