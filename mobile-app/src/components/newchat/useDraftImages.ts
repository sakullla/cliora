import { useCallback, useEffect } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { processImageAttachmentFile } from '../../lib/imageAttachmentCompressor';
import { validateImageAttachment } from '../../models/companionModels';
import { createHostState } from './hostState';

export type DraftImage = { id: string; name: string; mimeType: string; dataBase64: string };

type HostImages = {
  images: DraftImage[];
  /** The files being read and compressed now. A result counts only while its batch is still this one. */
  batch: object | null;
  error: string | null;
};

/** Images are too large for the browser storage: they last until the app is closed, one list per desktop. */
const store = createHostState<HostImages>({ images: [], batch: null, error: null });

export function useDraftImages(hostId: string | null) {
  const { t } = useMobileI18n();
  const key = hostId ?? '';
  const { images, batch, error } = store.use(key);

  const cancel = useCallback(() => {
    if (store.get(key).batch) store.set(key, { batch: null });
  }, [key]);
  // The page is gone after a switch to another desktop: what was not ready by then is not added unseen.
  useEffect(() => cancel, [cancel]);

  const add = async (files: readonly File[]) => {
    // The button is off meanwhile. One batch at a time keeps the limits right.
    if (store.get(key).batch) return;
    const mine = {};
    const before = store.get(key).images;
    store.set(key, { batch: mine, error: null });
    const added: DraftImage[] = [];
    let problem: string | null = null;
    let bytes = before.reduce((sum, item) => sum + item.dataBase64.length, 0);
    for (const file of files) {
      const check = validateImageAttachment(
        { mimeType: file.type || 'image/png', size: file.size },
        before.length + added.length,
      );
      if (!check.ok) {
        problem = t(`acp.attachError.${check.code}`);
        break;
      }
      const processed = await processImageAttachmentFile(file, bytes);
      if (store.get(key).batch !== mine) return;
      if (!processed.ok) {
        const known = processed.code === 'heic_unsupported' || processed.code === 'aggregate_too_large';
        problem = t(`acp.attachError.${known ? processed.code : 'unsupported_mime'}` as 'acp.attachError.unsupported_mime');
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
    store.set(key, { images: [...store.get(key).images, ...added], batch: null, error: problem });
  };

  return {
    images,
    processing: batch !== null,
    error,
    add,
    cancel,
    remove: (id: string) => store.set(key, { images: store.get(key).images.filter((item) => item.id !== id) }),
    clear: () => store.set(key, { images: [], batch: null, error: null }),
  };
}
