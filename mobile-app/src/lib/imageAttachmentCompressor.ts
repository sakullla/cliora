/**
 * Client-side Canvas image attachment compressor, HEIC guidance detector, and aggregate
 * encoded payload budget guard (R8).
 *
 * Keeps multi-photo mobile uploads comfortably inside the 8 MiB encrypted RPC frame limit
 * while freeing object URLs and Canvas backing memory immediately to avoid mobile WebView OOM.
 */

export const MAX_IMAGE_DIMENSION_PX = 2048;
export const COMPRESSION_TRIGGER_BYTES = 512 * 1024; // 512 KiB
export const TARGET_SINGLE_IMAGE_BASE64_BYTES = 1_600_000; // ~1.2 MiB binary
export const MAX_AGGREGATE_ENCODED_IMAGE_BYTES = 4_800_000; // safe margin under 8 MiB AEAD frame

export type ImageCompressionResult =
  | {
      ok: true;
      mimeType: string;
      dataBase64: string;
      originalSize: number;
      compressedSize: number;
      compressed: boolean;
      width?: number;
      height?: number;
    }
  | {
      ok: false;
      code: 'heic_unsupported' | 'aggregate_too_large' | 'unsupported_mime' | 'read_failed';
    };

export function isHeicImageFile(file: { name?: string | null; type?: string | null }): boolean {
  const mime = (file.type ?? '').trim().toLowerCase();
  if (mime === 'image/heic' || mime === 'image/heif' || mime === 'image/heic-sequence' || mime === 'image/heif-sequence') {
    return true;
  }
  const name = (file.name ?? '').trim().toLowerCase();
  return name.endsWith('.heic') || name.endsWith('.heif');
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxDimension = MAX_IMAGE_DIMENSION_PX,
): { width: number; height: number; scaled: boolean } {
  if (width <= 0 || height <= 0) {
    return { width: Math.max(1, width), height: Math.max(1, height), scaled: false };
  }
  if (width <= maxDimension && height <= maxDimension) {
    return { width, height, scaled: false };
  }
  const ratio = Math.min(maxDimension / width, maxDimension / height);
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
    scaled: true,
  };
}

export function checkAggregateImageBudget(
  existingEncodedBytes: number,
  candidateEncodedBytes: number,
  maxAggregateBytes = MAX_AGGREGATE_ENCODED_IMAGE_BYTES,
): { ok: true; totalBytes: number; remainingBytes: number } | { ok: false; totalBytes: number; maxBytes: number } {
  const totalBytes = Math.max(0, existingEncodedBytes) + Math.max(0, candidateEncodedBytes);
  if (totalBytes > maxAggregateBytes) {
    return { ok: false, totalBytes, maxBytes: maxAggregateBytes };
  }
  return { ok: true, totalBytes, remainingBytes: maxAggregateBytes - totalBytes };
}

export function formatCompactImageSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      if (base64) resolve(base64);
      else reject(new Error('empty_base64'));
    };
    reader.onerror = reader.onabort = () => reject(new Error('read_failed'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(objectUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('decode_failed'));
    img.src = objectUrl;
  });
}

function dataUrlToBase64AndMime(dataUrl: string): { mimeType: string; base64: string } | null {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(0, commaIdx);
  const mimeMatch = /^data:([^;]+);base64$/i.exec(header);
  const base64 = dataUrl.slice(commaIdx + 1);
  if (!mimeMatch || !base64) return null;
  return { mimeType: mimeMatch[1].toLowerCase(), base64 };
}

function approximateBinaryBytesFromBase64(base64Length: number): number {
  return Math.floor((base64Length * 3) / 4);
}

/**
 * Decodes, optionally downscales & compresses an image via an ephemeral Canvas (always releasing
 * object URLs and canvas backing stores in `finally`), then verifies the aggregate encoded budget.
 */
export async function processImageAttachmentFile(
  file: File,
  existingEncodedBytes: number,
  options?: {
    maxDimension?: number;
    compressionTriggerBytes?: number;
    maxAggregateBytes?: number;
  },
): Promise<ImageCompressionResult> {
  const maxDimension = options?.maxDimension ?? MAX_IMAGE_DIMENSION_PX;
  const triggerBytes = options?.compressionTriggerBytes ?? COMPRESSION_TRIGGER_BYTES;
  const maxAggregateBytes = options?.maxAggregateBytes ?? MAX_AGGREGATE_ENCODED_IMAGE_BYTES;

  const isHeic = isHeicImageFile(file);
  const mime = (file.type || '').trim().toLowerCase();
  const isGif = mime === 'image/gif';

  // Fast path: small standard images (and GIFs) keep exact bytes without lossy re-encoding.
  if (!isHeic && (isGif || file.size <= triggerBytes)) {
    try {
      const base64 = await readFileAsBase64(file);
      const budget = checkAggregateImageBudget(existingEncodedBytes, base64.length, maxAggregateBytes);
      if (!budget.ok) {
        return { ok: false, code: 'aggregate_too_large' };
      }
      return {
        ok: true,
        mimeType: mime || 'image/png',
        dataBase64: base64,
        originalSize: file.size,
        compressedSize: file.size,
        compressed: false,
      };
    } catch {
      return { ok: false, code: 'read_failed' };
    }
  }

  // Attempt Canvas decode + compression (also tries browser-native HEIC decoding on Safari if supported).
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    if (isHeic) return { ok: false, code: 'heic_unsupported' };
    try {
      const base64 = await readFileAsBase64(file);
      const budget = checkAggregateImageBudget(existingEncodedBytes, base64.length, maxAggregateBytes);
      if (!budget.ok) return { ok: false, code: 'aggregate_too_large' };
      return {
        ok: true,
        mimeType: mime || 'image/jpeg',
        dataBase64: base64,
        originalSize: file.size,
        compressedSize: file.size,
        compressed: false,
      };
    } catch {
      return { ok: false, code: 'read_failed' };
    }
  }

  const objectUrl = URL.createObjectURL(file);
  let canvas: HTMLCanvasElement | null = null;
  try {
    let img: HTMLImageElement;
    try {
      img = await loadImageElement(objectUrl);
    } catch {
      if (isHeic) {
        return { ok: false, code: 'heic_unsupported' };
      }
      // Fallback to raw read when image cannot be rasterized (e.g. headless/synthetic test fixture).
      const rawBase64 = await readFileAsBase64(file);
      const budget = checkAggregateImageBudget(existingEncodedBytes, rawBase64.length, maxAggregateBytes);
      if (!budget.ok) return { ok: false, code: 'aggregate_too_large' };
      return {
        ok: true,
        mimeType: mime || 'image/png',
        dataBase64: rawBase64,
        originalSize: file.size,
        compressedSize: file.size,
        compressed: false,
      };
    }

    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    const remainingBudget = Math.max(256_000, maxAggregateBytes - existingEncodedBytes);
    const targetBase64Bytes = Math.min(TARGET_SINGLE_IMAGE_BASE64_BYTES, remainingBudget);

    canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      if (isHeic) return { ok: false, code: 'heic_unsupported' };
      const rawBase64 = await readFileAsBase64(file);
      const budget = checkAggregateImageBudget(existingEncodedBytes, rawBase64.length, maxAggregateBytes);
      if (!budget.ok) return { ok: false, code: 'aggregate_too_large' };
      return {
        ok: true,
        mimeType: mime || 'image/jpeg',
        dataBase64: rawBase64,
        originalSize: file.size,
        compressedSize: file.size,
        compressed: false,
      };
    }

    const dimensionSteps = [maxDimension, Math.min(1600, maxDimension), 1280];
    const qualitySteps = [0.85, 0.72, 0.58];
    const outputMime = mime === 'image/webp' ? 'image/webp' : 'image/jpeg';

    let best: { mimeType: string; base64: string; width: number; height: number } | null = null;
    for (const dimCap of dimensionSteps) {
      const scaled = computeScaledDimensions(natW, natH, dimCap);
      canvas.width = scaled.width;
      canvas.height = scaled.height;
      ctx.clearRect(0, 0, scaled.width, scaled.height);
      ctx.drawImage(img, 0, 0, scaled.width, scaled.height);

      for (const quality of qualitySteps) {
        const dataUrl = canvas.toDataURL(outputMime, quality);
        const parsed = dataUrlToBase64AndMime(dataUrl);
        if (!parsed) continue;
        best = {
          mimeType: parsed.mimeType,
          base64: parsed.base64,
          width: scaled.width,
          height: scaled.height,
        };
        if (parsed.base64.length <= targetBase64Bytes) {
          break;
        }
      }
      if (best && best.base64.length <= targetBase64Bytes) {
        break;
      }
    }

    if (!best) {
      return { ok: false, code: isHeic ? 'heic_unsupported' : 'read_failed' };
    }

    const budget = checkAggregateImageBudget(existingEncodedBytes, best.base64.length, maxAggregateBytes);
    if (!budget.ok) {
      return { ok: false, code: 'aggregate_too_large' };
    }

    const compressedBytes = approximateBinaryBytesFromBase64(best.base64.length);
    return {
      ok: true,
      mimeType: best.mimeType,
      dataBase64: best.base64,
      originalSize: file.size,
      compressedSize: compressedBytes,
      compressed: isHeic || compressedBytes < file.size || best.width !== natW || best.height !== natH,
      width: best.width,
      height: best.height,
    };
  } catch {
    return { ok: false, code: isHeic ? 'heic_unsupported' : 'read_failed' };
  } finally {
    URL.revokeObjectURL(objectUrl);
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
