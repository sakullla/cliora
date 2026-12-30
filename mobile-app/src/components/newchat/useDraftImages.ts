import { useCallback, useEffect } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { MAX_IMAGE_ATTACHMENTS } from '../../models/companionModels';
import { pictureErrorKey, readPictures, type DraftImage, type ImageProblem } from '../../models/draftPictures';
import { createHostState } from './hostState';

type HostImages = {
  images: DraftImage[];
  /** The files being read and compressed now. A result counts only while its batch is still this one. */
  batch: object | null;
  error: ImageProblem | null;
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
    const images = await readPictures(before, files, () => store.get(key).batch === mine);
    if (!images || store.get(key).batch !== mine) return;
    store.set(key, { images: [...store.get(key).images, ...images.added], batch: null, error: images.problem });
  };

  return {
    images,
    processing: batch !== null,
    error: error ? t(pictureErrorKey(error)) : null,
    dismissError: () => store.set(key, { error: null }),
    add,
    cancel,
    remove: (id: string) => store.set(key, { images: store.get(key).images.filter((item) => item.id !== id), error: null }),
    /** The pictures go along to the draft of another computer. */
    moveTo: (nextHost: string) => {
      const { images } = store.get(key);
      if (!images.length) return;
      const all = [...store.get(nextHost).images, ...images];
      store.set(nextHost, {
        images: all.slice(0, MAX_IMAGE_ATTACHMENTS), error: all.length > MAX_IMAGE_ATTACHMENTS ? 'too_many' : null,
      });
      store.set(key, { images: [], batch: null, error: null });
    },
    clear: () => store.set(key, { images: [], batch: null, error: null }),
  };
}
