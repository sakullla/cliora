import { useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { processImageAttachmentFile } from '../../lib/imageAttachmentCompressor';
import { validateImageAttachment } from '../../models/companionModels';

export type DraftImage = { id: string; name: string; mimeType: string; dataBase64: string };

/** Images are too large for the browser storage: they last until the app is closed, one list per desktop. */
const kept = new Map<string, DraftImage[]>();

export function useDraftImages(hostId: string | null) {
  const { t } = useMobileI18n();
  const key = hostId ?? '';
  const [images, setImages] = useState<DraftImage[]>(() => kept.get(key) ?? []);
  const [error, setError] = useState<string | null>(null);

  const replace = (next: DraftImage[]) => {
    if (next.length) kept.set(key, next);
    else kept.delete(key);
    setImages(next);
  };

  const add = async (files: readonly File[]) => {
    setError(null);
    const added: DraftImage[] = [];
    let bytes = images.reduce((sum, item) => sum + item.dataBase64.length, 0);
    for (const file of files) {
      const check = validateImageAttachment(
        { mimeType: file.type || 'image/png', size: file.size },
        images.length + added.length,
      );
      if (!check.ok) {
        setError(t(`acp.attachError.${check.code}`));
        break;
      }
      const processed = await processImageAttachmentFile(file, bytes);
      if (!processed.ok) {
        const known = processed.code === 'heic_unsupported' || processed.code === 'aggregate_too_large';
        setError(t(`acp.attachError.${known ? processed.code : 'unsupported_mime'}` as 'acp.attachError.unsupported_mime'));
        break;
      }
      added.push({
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || 'image',
        mimeType: processed.mimeType,
        dataBase64: processed.dataBase64,
      });
      bytes += processed.dataBase64.length;
    }
    // Read again: another image may have been removed while these were compressed.
    if (added.length) replace([...(kept.get(key) ?? []), ...added]);
  };

  return {
    images,
    error,
    add,
    remove: (id: string) => replace(images.filter((item) => item.id !== id)),
    clear: () => {
      replace([]);
      setError(null);
    },
  };
}
