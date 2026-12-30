import { useCallback, useEffect } from 'react';
import { MAX_AGGREGATE_ENCODED_IMAGE_BYTES } from '../../lib/imageAttachmentCompressor';
import { MAX_MESSAGE_ATTACHMENTS, type AttachmentErrorCode } from '../../lib/mobileClient';
import {
  admitFiles, forOtherComputer, markRefused, removeFile, retryFile, startUploads, type DraftFile, type DraftFileStore,
} from '../../models/draftFiles';
import { isPicture, readPictures, type DraftImage } from '../../models/draftPictures';
import type { RemoteAcpAttachment } from '../../types/companion';
import type { AttachmentIssue } from '../chat/useAttachmentText';
import { createHostState } from './hostState';

type HostAttachments = {
  images: DraftImage[];
  files: DraftFile[];
  /** The pictures being read and compressed now. A result counts only while its batch is still this one. */
  batch: object | null;
  issues: AttachmentIssue[];
  /** What stayed in the draft of the computer that was left. */
  left: { computer: string; names: string[] } | null;
};

const EMPTY: HostAttachments = { images: [], files: [], batch: null, issues: [], left: null };

/** Pictures and files are too large for the browser storage: they last until the app is closed, one list per desktop. */
const store = createHostState<HostAttachments>(EMPTY);

const filesOf = (key: string): DraftFileStore => ({
  read: () => store.get(key).files,
  write: (change) => store.set(key, { files: change(store.get(key).files) }),
});

export function useDraftAttachments(hostId: string | null) {
  const key = hostId ?? '';
  const { images, files, batch, issues, left } = store.use(key);

  const cancel = useCallback(() => {
    if (store.get(key).batch) store.set(key, { batch: null });
  }, [key]);
  // The page is gone after a switch to another desktop: what was not ready by then is not added unseen.
  useEffect(() => cancel, [cancel]);

  const readInto = async (picked: readonly File[], known: AttachmentIssue[]) => {
    const mine = {};
    const before = store.get(key);
    store.set(key, { batch: mine, issues: known });
    const read = await readPictures(before.images, picked, () => store.get(key).batch === mine, before.files.length);
    if (!read || store.get(key).batch !== mine) return;
    store.set(key, {
      images: [...store.get(key).images, ...read.added],
      batch: null,
      issues: [...known, ...read.refused.map((item) => ({ ...item, kind: 'picture' as const }))],
    });
  };

  const addPictures = async (picked: readonly File[]) => {
    // The button is off meanwhile. One batch at a time keeps the limits right.
    if (!store.get(key).batch) await readInto(picked, []);
  };

  const addFiles = async (picked: readonly File[]) => {
    const now = store.get(key);
    if (now.batch) return;
    const pictures = picked.filter(isPicture);
    const { added, refused } = admitFiles(
      picked.filter((file) => !pictures.includes(file)), now.images.length + now.files.length,
    );
    const known = refused.map((item) => ({ ...item, kind: 'file' as const }));
    store.set(key, { files: [...now.files, ...added], issues: known });
    if (pictures.length) await readInto(pictures, known);
  };

  const startWaiting = useCallback(() => startUploads(filesOf(key), key || null), [key]);
  const clearFiles = () => {
    for (const file of store.get(key).files) removeFile(filesOf(key), file.id, hostId);
    store.set(key, { issues: [] });
  };

  return {
    images,
    files,
    count: images.length + files.length,
    processing: batch !== null,
    filesReady: files.every((file) => file.state === 'ready'),
    issues,
    left,
    dismissIssues: () => store.set(key, { issues: [] }),
    dismissLeft: () => store.set(key, { left: null }),
    addPictures,
    addFiles,
    cancel,
    removePicture: (id: string) =>
      store.set(key, { images: store.get(key).images.filter((item) => item.id !== id), issues: [] }),
    removeFile: (id: string) => {
      removeFile(filesOf(key), id, hostId);
      store.set(key, { issues: [] });
    },
    retryFile: (id: string) => retryFile(filesOf(key), id, hostId),
    startWaiting,
    clearFiles,
    /** Takes everything out of the draft. The computer deletes the files. */
    clear: () => {
      clearFiles();
      store.set(key, { images: [], batch: null });
    },
    /** The session was started with them: they belong to it now. */
    sent: () => store.set(key, EMPTY),
    /** The start had no answer: a session may have taken the files. */
    markOffered: () => filesOf(key).write((all) => all.map((file) => ({ ...file, offered: true }))),
    /** The computer no longer has some of the files, or not for this start: those can be uploaded again. */
    markRefused: (problem: AttachmentErrorCode) => markRefused(filesOf(key), problem, hostId),
    forRequest: (): RemoteAcpAttachment[] => [
      ...store.get(key).images.map((item) => ({
        type: 'image' as const, mime_type: item.mimeType, data_base64: item.dataBase64,
      })),
      ...store.get(key).files.map((file) => ({ type: 'uploaded' as const, upload_id: file.id })),
    ],
    /**
     * Pictures and files go along to the draft of another computer. What does not fit there stays here and is named
     * on the other page. The files are uploaded again: an upload belongs to one computer.
     */
    moveTo: (nextHost: string, computer: string, takesFiles: boolean | undefined) => {
      const here = store.get(key);
      const there = store.get(nextHost);
      const nextImages = [...there.images];
      const nextFiles = [...there.files];
      const full = () => nextImages.length + nextFiles.length >= MAX_MESSAGE_ATTACHMENTS;
      let encoded = there.images.reduce((sum, item) => sum + item.dataBase64.length, 0);
      const names: string[] = [];
      const stay: DraftImage[] = [];
      for (const image of here.images) {
        if (full() || encoded + image.dataBase64.length > MAX_AGGREGATE_ENCODED_IMAGE_BYTES) {
          stay.push(image);
          names.push(image.name);
        } else {
          encoded += image.dataBase64.length;
          nextImages.push(image);
        }
      }
      for (const file of here.files) {
        if (full() || takesFiles === false) names.push(file.name);
        else {
          nextFiles.push(forOtherComputer(file));
          removeFile(filesOf(key), file.id, hostId);
        }
      }
      store.set(key, { images: stay, batch: null, issues: [], left: null });
      store.set(nextHost, {
        images: nextImages, files: nextFiles, issues: [], left: names.length ? { computer, names } : null,
      });
    },
  };
}
