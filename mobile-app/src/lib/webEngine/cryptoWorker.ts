/**
 * Dedicated Web Worker for offloading large `cliora-remote-v2` ChaCha20-Poly1305 AEAD +
 * `deflate-raw` compression/decompression frames off the mobile UI main thread (R6).
 *
 * Automatically bypassed in Node/SSR or browsers without module Worker support.
 */

import { chacha20poly1305 } from '@noble/ciphers/chacha.js';

const PAYLOAD_CODEC_RAW = 0x00;
const PAYLOAD_CODEC_DEFLATE_RAW = 0x01;

type WorkerRequest =
  | {
      id: number;
      op: 'encrypt';
      key: Uint8Array;
      nonce: Uint8Array;
      aad: Uint8Array;
      plaintext: Uint8Array;
      compressMinBytes: number;
      maxPlaintextBytes: number;
    }
  | {
      id: number;
      op: 'decrypt';
      key: Uint8Array;
      nonce: Uint8Array;
      aad: Uint8Array;
      ciphertext: Uint8Array;
      maxDecompressedBytes: number;
    };

type WorkerResponse =
  | { id: number; ok: true; data: Uint8Array }
  | { id: number; ok: false; code: string; message: string };

async function deflateRawBrowser(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream !== 'function') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    const writePromise = writer.write(copy).then(() => writer.close());
    const reader = cs.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

async function inflateRawBoundedBrowser(
  input: Uint8Array,
  maxBytes: number,
): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('DecompressionStream(deflate-raw) is unavailable in this browser');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const writePromise = writer.write(copy).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          throw Object.assign(
            new Error(`Decompressed payload exceeds limit (${total} > ${maxBytes})`),
            { code: 'invalid_request' },
          );
        }
        chunks.push(value);
      }
    }
    await writePromise;
  } catch (err) {
    void writePromise.catch(() => {});
    throw err;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const workerScope = globalThis as unknown as {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (msg: WorkerResponse, transfer?: Transferable[]) => void;
};

workerScope.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.op === 'encrypt') {
      let inner: Uint8Array;
      if (req.plaintext.byteLength >= req.compressMinBytes) {
        const compressed = await deflateRawBrowser(req.plaintext);
        if (
          compressed &&
          compressed.byteLength * 10 < req.plaintext.byteLength * 9 &&
          compressed.byteLength <= req.maxPlaintextBytes
        ) {
          inner = new Uint8Array(1 + compressed.byteLength);
          inner[0] = PAYLOAD_CODEC_DEFLATE_RAW;
          inner.set(compressed, 1);
        } else {
          inner = new Uint8Array(1 + req.plaintext.byteLength);
          inner[0] = PAYLOAD_CODEC_RAW;
          inner.set(req.plaintext, 1);
        }
      } else {
        inner = new Uint8Array(1 + req.plaintext.byteLength);
        inner[0] = PAYLOAD_CODEC_RAW;
        inner.set(req.plaintext, 1);
      }
      const ciphertext = chacha20poly1305(req.key, req.nonce, req.aad).encrypt(inner);
      const frame = new Uint8Array(req.aad.byteLength + ciphertext.byteLength);
      frame.set(req.aad, 0);
      frame.set(ciphertext, req.aad.byteLength);
      workerScope.postMessage({ id: req.id, ok: true, data: frame }, [frame.buffer]);
      return;
    }

    let inner: Uint8Array;
    try {
      inner = chacha20poly1305(req.key, req.nonce, req.aad).decrypt(req.ciphertext);
    } catch {
      workerScope.postMessage({
        id: req.id,
        ok: false,
        code: 'unauthenticated',
        message: 'AEAD authentication failed',
      });
      return;
    }
    if (inner.byteLength === 0) {
      workerScope.postMessage({
        id: req.id,
        ok: false,
        code: 'invalid_request',
        message: 'Decrypted frame missing payload codec byte',
      });
      return;
    }
    const codec = inner[0];
    const payload = inner.subarray(1);
    let plaintext: Uint8Array;
    if (codec === PAYLOAD_CODEC_RAW) {
      if (payload.byteLength > req.maxDecompressedBytes) {
        workerScope.postMessage({
          id: req.id,
          ok: false,
          code: 'invalid_request',
          message: `Frame exceeds max payload size (${payload.byteLength} > ${req.maxDecompressedBytes})`,
        });
        return;
      }
      plaintext = payload.slice();
    } else if (codec === PAYLOAD_CODEC_DEFLATE_RAW) {
      plaintext = await inflateRawBoundedBrowser(payload, req.maxDecompressedBytes);
    } else {
      workerScope.postMessage({
        id: req.id,
        ok: false,
        code: 'invalid_request',
        message: `Unsupported encrypted payload codec 0x${codec.toString(16).padStart(2, '0')}`,
      });
      return;
    }
    workerScope.postMessage({ id: req.id, ok: true, data: plaintext }, [plaintext.buffer]);
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
        ? (err as { code: string }).code
        : 'invalid_request';
    workerScope.postMessage({
      id: req.id,
      ok: false,
      code,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
