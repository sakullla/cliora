type Detector = { detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>> };

function nativeDetector(): Detector | null {
  const { BarcodeDetector } = window as Window & {
    BarcodeDetector?: new (opts: { formats: string[] }) => Detector;
  };
  try {
    return BarcodeDetector ? new BarcodeDetector({ formats: ['qr_code'] }) : null;
  } catch {
    return null;
  }
}

// Keep camera frames local. Limit the canvas size but retain enough pixels for
// dense pairing tickets, including the quiet zone around the desktop QR.
export function createWebQrScanner() {
  let detector = nativeDetector();
  let canvas: HTMLCanvasElement | undefined;
  return async (source: HTMLVideoElement | HTMLImageElement): Promise<string | undefined> => {
    const video = source instanceof HTMLVideoElement;
    if (video && detector) {
      try {
        const hits = await detector.detect(source);
        return hits.find((hit) => hit.rawValue?.trim())?.rawValue?.trim();
      } catch {
        detector = null;
      }
    }
    const width = video ? source.videoWidth : source.naturalWidth;
    const height = video ? source.videoHeight : source.naturalHeight;
    if (!width || !height) return;
    const { default: jsQR } = await import('jsqr');
    canvas ??= document.createElement('canvas');
    const scale = Math.min(1, 1280 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas unavailable');
    ctx.drawImage(source, 0, 0, w, h);
    const pixels = ctx.getImageData(0, 0, w, h);
    return jsQR(pixels.data, w, h, { inversionAttempts: 'dontInvert' })?.data.trim();
  };
}
