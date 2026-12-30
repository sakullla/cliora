import { isHeicImageFile, processImageAttachmentFile } from '../lib/imageAttachmentCompressor';
import { MAX_IMAGE_ATTACHMENTS, SUPPORTED_IMAGE_MIME_TYPES, validateImageAttachment } from './companionModels';

export type DraftImage = {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  size: number;
};

export type ImageProblem = 'unsupported_mime' | 'read_failed' | 'too_many' | 'too_large'
  | 'heic_unsupported' | 'aggregate_too_large' | 'capability_unsupported';

export function pictureErrorKey(problem: ImageProblem) {
  return `acp.attachError.${problem}` as const;
}

export function clipboardPictures(data: DataTransfer) {
  return Array.from(data.items)
    .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
    .map(item => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/** Formats that are sent as pictures. Everything else that is picked as a file is sent as one. */
export const isPicture = (file: File) => SUPPORTED_IMAGE_MIME_TYPES.has(file.type.toLowerCase());

/**
 * Share validation and the encoded budget between new chats and replies. Decode one photo at a time. `others` counts
 * the files of the same draft. What is refused is named with its reason.
 */
export async function readPictures(
  before: readonly DraftImage[], files: readonly File[], current: () => boolean, others = 0,
) {
  const added: DraftImage[] = [];
  const refused: Array<{ name: string; problem: ImageProblem }> = [];
  let encoded = before.reduce((sum, item) => sum + item.dataBase64.length, 0);
  let compressed = 0;
  for (const file of files) {
    if (!current()) return null;
    // Safari can turn HEIC into a JPEG. The size limit applies to the outgoing file after compression.
    const refuse = (problem: ImageProblem) => refused.push({ name: file.name, problem });
    const count = before.length + others + added.length;
    if (count >= MAX_IMAGE_ATTACHMENTS) {
      refuse('too_many');
      continue;
    }
    if (!SUPPORTED_IMAGE_MIME_TYPES.has(file.type.toLowerCase()) && !isHeicImageFile(file)) {
      refuse('unsupported_mime');
      continue;
    }
    if (!file.size) {
      refuse('read_failed');
      continue;
    }
    const image = await processImageAttachmentFile(file, encoded)
      .catch(() => ({ ok: false, code: 'read_failed' } as const));
    if (!current()) return null;
    if (!image.ok) {
      refuse(image.code);
      continue;
    }
    const ready = validateImageAttachment({ mimeType: image.mimeType, size: image.compressedSize }, count);
    if (!ready.ok) {
      refuse(ready.code);
      continue;
    }
    encoded += image.dataBase64.length;
    if (image.compressed) compressed += image.compressedSize;
    added.push({
      id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: file.name || 'photo.jpg',
      mimeType: image.mimeType,
      dataBase64: image.dataBase64,
      size: image.compressedSize,
    });
  }
  return { added, refused, compressed };
}
