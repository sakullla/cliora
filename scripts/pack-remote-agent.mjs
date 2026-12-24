#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const REMOTE_AGENT_PROTOCOL_VERSION = 1;
export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
export const MAX_BINARY_BYTES = 64 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_SIGNATURE_BYTES = 8 * 1024;
export const MANIFEST_FILENAME = 'cliora-remote-agent-manifest.json';
export const MANIFEST_SIGNATURE_FILENAME = 'cliora-remote-agent-manifest.json.minisig';

export const REMOTE_AGENT_TARGETS = Object.freeze([
  Object.freeze({
    triple: 'x86_64-unknown-linux-musl',
    binaryName: 'cliora-remote-agent',
    archiveExt: 'tar.gz',
    platform: 'linux',
    arch: 'x86_64',
  }),
  Object.freeze({
    triple: 'aarch64-unknown-linux-musl',
    binaryName: 'cliora-remote-agent',
    archiveExt: 'tar.gz',
    platform: 'linux',
    arch: 'aarch64',
  }),
  Object.freeze({
    triple: 'aarch64-apple-darwin',
    binaryName: 'cliora-remote-agent',
    archiveExt: 'tar.gz',
    platform: 'macos',
    arch: 'aarch64',
  }),
  Object.freeze({
    triple: 'x86_64-pc-windows-msvc',
    binaryName: 'cliora-remote-agent.exe',
    archiveExt: 'zip',
    platform: 'windows',
    arch: 'x86_64',
  }),
]);

const TARGET_BY_TRIPLE = new Map(REMOTE_AGENT_TARGETS.map((entry) => [entry.triple, entry]));
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function getTargetSpec(triple) {
  const spec = TARGET_BY_TRIPLE.get(String(triple ?? '').trim());
  if (!spec) {
    throw new Error(`Unsupported remote agent target: ${triple}`);
  }
  return spec;
}

export function archiveFilename(version, triple) {
  const spec = getTargetSpec(triple);
  return `cliora-remote-agent_${version}_${spec.triple}.${spec.archiveExt}`;
}

export function validSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function signedManifestMessage(version, target, sha256) {
  return `cliora-remote-agent-v1 ${version} ${target} sha256:${sha256}\n`;
}

export function readDefaultVersion(repoRoot = REPO_ROOT) {
  const confPath = path.join(repoRoot, 'src-tauri', 'tauri.conf.json');
  const conf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
  if (typeof conf.version !== 'string' || !conf.version.trim()) {
    throw new Error(`Missing version in ${confPath}`);
  }
  return conf.version.trim();
}

export function readCargoPackageVersion(cargoTomlPath) {
  const text = fs.readFileSync(cargoTomlPath, 'utf8');
  let inPackage = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      inPackage = line === '[package]';
      continue;
    }
    if (inPackage) {
      const match = /^version\s*=\s*"([^"]+)"/.exec(line);
      if (match) return match[1].trim();
    }
  }
  throw new Error(`Could not find [package] version in ${cargoTomlPath}`);
}

export function readDefaultPubkey(repoRoot = REPO_ROOT) {
  const confPath = path.join(repoRoot, 'src-tauri', 'tauri.conf.json');
  const conf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
  const pubkey = conf?.plugins?.updater?.pubkey;
  if (typeof pubkey !== 'string' || !pubkey.trim()) {
    throw new Error(`Missing plugins.updater.pubkey in ${confPath}`);
  }
  return pubkey.trim();
}

export function assertDesktopConfigExcludesRemoteAgent(repoRoot = REPO_ROOT) {
  const confPath = path.join(repoRoot, 'src-tauri', 'tauri.conf.json');
  const conf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
  const bundle = conf?.bundle ?? {};
  const fields = [bundle.externalBin, bundle.resources];
  for (const value of fields) {
    if (value == null) continue;
    const serialized = JSON.stringify(value).toLowerCase();
    if (serialized.includes('remote-agent') || serialized.includes('cliora-remote-agent')) {
      throw new Error(`tauri.conf.json must not bundle remote agent binaries: ${serialized}`);
    }
  }
}

export function parseMinisignPubkey(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    throw new Error('Empty minisign public key');
  }
  let keyLine = trimmed;
  if (!trimmed.startsWith('RW')) {
    const decoded = Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf8').trim();
    const lines = decoded.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length >= 2 && lines[1].startsWith('RW')) {
      keyLine = lines[1];
    } else if (lines.length === 1 && lines[0].startsWith('RW')) {
      keyLine = lines[0];
    }
  }
  const buf = Buffer.from(keyLine, 'base64');
  if (buf.length !== 42 || buf[0] !== 0x45 || buf[1] !== 0x64) {
    throw new Error('Invalid minisign public key payload');
  }
  const keyId = buf.subarray(2, 10);
  const rawPubkey = buf.subarray(10, 42);
  const keyObject = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPubkey]),
    format: 'der',
    type: 'spki',
  });
  return { keyId, keyLine, keyObject };
}

export function decodeMinisignSignature(signatureRaw) {
  const trimmed = String(signatureRaw ?? '').trim();
  if (!trimmed || trimmed.length > MAX_SIGNATURE_BYTES) {
    throw new Error('Invalid or oversized minisign signature');
  }
  let text = trimmed;
  if (!text.startsWith('untrusted comment:')) {
    const compact = trimmed.replace(/\s+/g, '');
    const decoded = Buffer.from(compact, 'base64').toString('utf8').trim();
    if (!decoded.startsWith('untrusted comment:')) {
      throw new Error('Invalid minisign signature encoding');
    }
    text = decoded;
  }
  const lines = text.split(/\r?\n/);
  if (lines.length !== 4) {
    throw new Error(`Expected 4-line minisign signature, got ${lines.length} lines`);
  }
  if (!lines[0].startsWith('untrusted comment:')) {
    throw new Error('Invalid minisign signature untrusted comment');
  }
  if (!lines[2].startsWith('trusted comment: ')) {
    throw new Error('Invalid minisign signature trusted comment');
  }
  const sigBuf = Buffer.from(lines[1].trim(), 'base64');
  if (sigBuf.length !== 74) {
    throw new Error(`Invalid minisign signature length: ${sigBuf.length}`);
  }
  const globalSig = Buffer.from(lines[3].trim(), 'base64');
  if (globalSig.length !== 64) {
    throw new Error(`Invalid minisign global signature length: ${globalSig.length}`);
  }
  return `${lines.join('\n')}\n`;
}

export function verifyMinisignSignature(pubkeyRaw, messageBytes, signatureRaw) {
  const { keyId, keyObject } = parseMinisignPubkey(pubkeyRaw);
  const canonical = decodeMinisignSignature(signatureRaw);
  const lines = canonical.trimEnd().split('\n');
  const sigBuf = Buffer.from(lines[1].trim(), 'base64');
  // Require prehashed BLAKE2b-512 Ed25519 ('E' 'D'), matching agent_store.rs (allow_legacy = false).
  if (sigBuf[0] !== 0x45 || sigBuf[1] !== 0x44) {
    throw new Error('Legacy unhashed minisign signatures are not allowed');
  }
  if (!sigBuf.subarray(2, 10).equals(keyId)) {
    throw new Error('Minisign signature key ID does not match public key');
  }
  const sig = sigBuf.subarray(10, 74);
  const globalSig = Buffer.from(lines[3].trim(), 'base64');
  const prehash = crypto.createHash('blake2b512').update(messageBytes).digest();
  if (!crypto.verify(null, prehash, keyObject, sig)) {
    throw new Error('Minisign Ed25519 signature verification failed');
  }
  const trustedComment = Buffer.from(lines[2].slice('trusted comment: '.length), 'utf8');
  if (!crypto.verify(null, Buffer.concat([sig, trustedComment]), keyObject, globalSig)) {
    throw new Error('Minisign global trusted-comment signature verification failed');
  }
  return canonical;
}

function resolveTauriCliPath(repoRoot = REPO_ROOT) {
  const cliPath = path.join(repoRoot, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  if (!fs.existsSync(cliPath)) {
    throw new Error(`Tauri CLI not found at ${cliPath}; run npm ci first`);
  }
  return cliPath;
}

export function signMessageWithTauriSigner(messageBytes, options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const cliPath = resolveTauriCliPath(repoRoot);
  const privateKey = options.privateKey ?? process.env.TAURI_SIGNING_PRIVATE_KEY ?? '';
  const privateKeyPath = options.privateKeyPath ?? process.env.TAURI_SIGNING_PRIVATE_KEY_PATH ?? '';
  const password = options.password ?? process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;

  if (!privateKey && !privateKeyPath) {
    throw new Error('Missing TAURI_SIGNING_PRIVATE_KEY or TAURI_SIGNING_PRIVATE_KEY_PATH');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliora-agent-sign-'));
  try {
    const fileName = options.fileName ?? 'manifest.json';
    const payloadPath = path.join(tmpDir, fileName);
    fs.writeFileSync(payloadPath, messageBytes);

    const env = { ...process.env };
    if (privateKey) {
      env.TAURI_SIGNING_PRIVATE_KEY = privateKey;
      delete env.TAURI_SIGNING_PRIVATE_KEY_PATH;
    } else {
      env.TAURI_SIGNING_PRIVATE_KEY_PATH = privateKeyPath;
      delete env.TAURI_SIGNING_PRIVATE_KEY;
    }
    if (password !== undefined && password !== '') {
      env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = password;
    } else {
      delete env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
    }

    const args = [cliPath, 'signer', 'sign', payloadPath];
    if (options.appVersion) {
      args.push('--app-version', String(options.appVersion));
    }

    execFileSync(process.execPath, args, {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const sigRaw = fs.readFileSync(`${payloadPath}.sig`, 'utf8');
    return decodeMinisignSignature(sigRaw);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function createTarGz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    if (nameBuf.length === 0 || nameBuf.length > 100) {
      throw new Error(`Invalid tar entry name: ${entry.name}`);
    }
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const header = Buffer.alloc(512, 0);
    nameBuf.copy(header, 0);
    const mode = (entry.mode ?? 0o644) & 0o7777;
    header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += header[i];
    }
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

    chunks.push(header);
    chunks.push(data);
    const rem = data.length % 512;
    if (rem !== 0) {
      chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
}

export function readTarGz(archiveBuf) {
  if (archiveBuf.length < 4 || archiveBuf[0] !== 0x1f || archiveBuf[1] !== 0x8b) {
    throw new Error('Archive is not a valid gzip stream');
  }
  const tarBuf = zlib.gunzipSync(archiveBuf, {
    maxOutputLength: MAX_BINARY_BYTES + 2 * 1024 * 1024,
  });
  const entries = [];
  let offset = 0;
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const storedChecksum = Number.parseInt(
      header.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim(),
      8,
    );
    let computedChecksum = 0;
    for (let i = 0; i < 512; i += 1) {
      computedChecksum += (i >= 148 && i < 156) ? 0x20 : header[i];
    }
    if (!Number.isFinite(storedChecksum) || storedChecksum !== computedChecksum) {
      throw new Error(`Invalid tar header checksum at offset ${offset}`);
    }

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const name = prefix ? `${prefix}/${rawName}` : rawName;
    const typeFlag = header[156];
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    if (!Number.isFinite(size) || size < 0 || offset + 512 + size > tarBuf.length) {
      throw new Error(`Invalid tar entry size for ${name}`);
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const nextOffset = dataStart + Math.ceil(size / 512) * 512;

    if (typeFlag === 0x35) {
      // Directory entry
      offset = nextOffset;
      continue;
    }
    if (typeFlag !== 0x30 && typeFlag !== 0x00) {
      throw new Error(`Disallowed tar entry type ${typeFlag} for ${name}`);
    }
    entries.push({
      name,
      data: Buffer.from(tarBuf.subarray(dataStart, dataEnd)),
    });
    offset = nextOffset;
  }
  return entries;
}

export function createZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const digestCrc = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const method = useDeflate ? 8 : 0;
    const compressed = useDeflate ? deflated : data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x0021, 12);
    localHeader.writeUInt32LE(digestCrc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const mode = entry.mode ?? 0o644;
    const externalAttr = (((0o100000 | (mode & 0o7777)) << 16) >>> 0);
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(digestCrc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttr, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function readZip(archiveBuf) {
  if (
    archiveBuf.length < 22
    || archiveBuf[0] !== 0x50
    || archiveBuf[1] !== 0x4b
    || archiveBuf[2] !== 0x03
    || archiveBuf[3] !== 0x04
  ) {
    throw new Error('Archive is not a valid zip file');
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, archiveBuf.length - 65557);
  for (let pos = archiveBuf.length - 22; pos >= minOffset; pos -= 1) {
    if (archiveBuf.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Missing ZIP end-of-central-directory record');
  }
  const totalEntries = archiveBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = archiveBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = archiveBuf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Corrupt ZIP central directory bounds');
  }

  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > archiveBuf.length || archiveBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Corrupt ZIP central directory header');
    }
    const method = archiveBuf.readUInt16LE(pos + 10);
    const expectedCrc = archiveBuf.readUInt32LE(pos + 16);
    const compressedSize = archiveBuf.readUInt32LE(pos + 20);
    const uncompressedSize = archiveBuf.readUInt32LE(pos + 24);
    const nameLen = archiveBuf.readUInt16LE(pos + 28);
    const extraLen = archiveBuf.readUInt16LE(pos + 30);
    const commentLen = archiveBuf.readUInt16LE(pos + 32);
    const externalAttr = archiveBuf.readUInt32LE(pos + 38);
    const localOffset = archiveBuf.readUInt32LE(pos + 42);
    const name = archiveBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    const unixType = (externalAttr >>> 16) & 0o170000;
    if (unixType === 0o120000) {
      throw new Error(`Disallowed symlink entry in ZIP: ${name}`);
    }
    if (name.endsWith('/')) {
      continue;
    }

    if (localOffset + 30 > archiveBuf.length || archiveBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP local file header for ${name}`);
    }
    const localNameLen = archiveBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = archiveBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > archiveBuf.length) {
      throw new Error(`Truncated ZIP entry data for ${name}`);
    }
    const rawSlice = archiveBuf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(rawSlice, { maxOutputLength: MAX_BINARY_BYTES + 1024 });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    if (data.length !== uncompressedSize) {
      throw new Error(`ZIP entry size mismatch for ${name}`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP entry CRC-32 mismatch for ${name}`);
    }
    entries.push({ name, data });
  }
  return entries;
}

function normalizeArchiveEntryName(raw) {
  const cleaned = String(raw).replaceAll('\\', '/');
  if (cleaned.includes('\0')) {
    throw new Error(`Archive entry contains NUL byte: ${raw}`);
  }
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw new Error(`Archive entry uses absolute path: ${raw}`);
  }
  const parts = cleaned.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (parts.some((segment) => segment === '..')) {
    throw new Error(`Archive entry uses parent traversal: ${raw}`);
  }
  if (parts.length === 0) {
    return null;
  }
  if (parts.length > 2) {
    throw new Error(`Archive entry nesting too deep: ${raw}`);
  }
  return parts[parts.length - 1];
}

export function verifyRemoteAgentArchive(archivePath, options = {}) {
  const stats = fs.statSync(archivePath);
  if (!stats.isFile() || stats.size < 4 || stats.size > MAX_ARCHIVE_BYTES) {
    throw new Error(`Invalid archive size for ${archivePath}`);
  }
  const archiveBuf = fs.readFileSync(archivePath);
  let rawEntries;
  let format;
  if (archiveBuf[0] === 0x1f && archiveBuf[1] === 0x8b) {
    format = 'tar.gz';
    rawEntries = readTarGz(archiveBuf);
  } else if (
    archiveBuf[0] === 0x50
    && archiveBuf[1] === 0x4b
    && archiveBuf[2] === 0x03
    && archiveBuf[3] === 0x04
  ) {
    format = 'zip';
    rawEntries = readZip(archiveBuf);
  } else {
    throw new Error(`Unsupported archive format for ${archivePath}`);
  }

  let manifestBytes = null;
  let signatureBytes = null;
  let binaryEntry = null;

  for (const entry of rawEntries) {
    const name = normalizeArchiveEntryName(entry.name);
    if (!name) continue;
    if (name === 'manifest.json') {
      if (manifestBytes) throw new Error('Duplicate manifest.json in archive');
      if (entry.data.length > MAX_MANIFEST_BYTES) throw new Error('manifest.json exceeds size limit');
      manifestBytes = entry.data;
    } else if (name === 'manifest.json.sig') {
      if (signatureBytes) throw new Error('Duplicate manifest.json.sig in archive');
      if (entry.data.length > MAX_SIGNATURE_BYTES) throw new Error('manifest.json.sig exceeds size limit');
      signatureBytes = entry.data;
    } else if (name === 'cliora-remote-agent' || name === 'cliora-remote-agent.exe') {
      if (binaryEntry) throw new Error('Duplicate remote agent binary in archive');
      if (entry.data.length === 0 || entry.data.length > MAX_BINARY_BYTES) {
        throw new Error('Remote agent binary is empty or exceeds size limit');
      }
      binaryEntry = { name, data: entry.data };
    } else {
      throw new Error(`Unexpected file in remote agent archive: ${name}`);
    }
  }

  if (!manifestBytes) throw new Error('Archive missing manifest.json');
  if (!signatureBytes) throw new Error('Archive missing manifest.json.sig');
  if (!binaryEntry) throw new Error('Archive missing cliora-remote-agent executable');

  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const expectedKeys = ['protocol', 'sha256', 'target', 'version'];
  const actualKeys = Object.keys(manifest).sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
    throw new Error(`Unexpected manifest.json keys: ${actualKeys.join(', ')}`);
  }
  const spec = getTargetSpec(manifest.target);
  if (options.expectedTarget && spec.triple !== options.expectedTarget) {
    throw new Error(`Target mismatch: archive has ${spec.triple}, expected ${options.expectedTarget}`);
  }
  if (options.expectedVersion && manifest.version !== options.expectedVersion) {
    throw new Error(`Version mismatch: archive has ${manifest.version}, expected ${options.expectedVersion}`);
  }
  const expectedProtocol = options.expectedProtocol ?? REMOTE_AGENT_PROTOCOL_VERSION;
  if (manifest.protocol !== expectedProtocol) {
    throw new Error(`Protocol mismatch: archive has ${manifest.protocol}, expected ${expectedProtocol}`);
  }
  if (spec.archiveExt !== format) {
    throw new Error(`Archive format ${format} does not match target ${spec.triple} (${spec.archiveExt})`);
  }
  if (binaryEntry.name !== spec.binaryName) {
    throw new Error(`Binary name ${binaryEntry.name} does not match target ${spec.triple} (${spec.binaryName})`);
  }
  if (!validSha256(manifest.sha256)) {
    throw new Error(`Invalid manifest sha256: ${manifest.sha256}`);
  }
  const actualSha256 = sha256Hex(binaryEntry.data);
  if (actualSha256 !== manifest.sha256) {
    throw new Error(`Binary SHA-256 mismatch: manifest=${manifest.sha256}, actual=${actualSha256}`);
  }
  assertStaticLinuxAgent(spec, binaryEntry.data);

  const sigText = signatureBytes.toString('utf8');
  const pubkey = options.pubkey ?? readDefaultPubkey(options.repoRoot ?? REPO_ROOT);
  const message = Buffer.from(signedManifestMessage(manifest.version, manifest.target, manifest.sha256), 'utf8');
  const canonicalSignature = verifyMinisignSignature(pubkey, message, sigText);

  return {
    archivePath,
    archiveName: path.basename(archivePath),
    archiveSha256: sha256Hex(archiveBuf),
    archiveSizeBytes: archiveBuf.length,
    version: manifest.version,
    protocol: manifest.protocol,
    target: spec.triple,
    binaryName: spec.binaryName,
    binarySha256: actualSha256,
    binarySizeBytes: binaryEntry.data.length,
    signature: canonicalSignature,
  };
}

/**
 * The program interpreter (PT_INTERP) an ELF binary asks the kernel for, or null for a
 * fully static binary (and for anything that is not a 64-bit little-endian ELF file).
 * A Linux agent must have none: a glibc host has no /lib/ld-musl-*.so.1, and exec then
 * fails with a bare "not found" although the file is there.
 */
export function elfInterpreter(bytes) {
  const buffer = Buffer.from(bytes);
  if (buffer.length < 64 || buffer.readUInt32BE(0) !== 0x7f454c46 || buffer[4] !== 2 || buffer[5] !== 1) return null;
  const phoff = Number(buffer.readBigUInt64LE(32));
  const phentsize = buffer.readUInt16LE(54);
  const phnum = buffer.readUInt16LE(56);
  for (let index = 0; index < phnum; index += 1) {
    const offset = phoff + index * phentsize;
    if (offset + 40 > buffer.length) break;
    if (buffer.readUInt32LE(offset) !== 3) continue;
    const start = Number(buffer.readBigUInt64LE(offset + 8));
    const size = Number(buffer.readBigUInt64LE(offset + 32));
    return buffer.subarray(start, Math.min(buffer.length, start + size)).toString('utf8').replace(/\0+$/, '') || '(empty)';
  }
  return null;
}

/** Linux agents run on any distribution only when nothing is loaded at exec time. */
export function assertStaticLinuxAgent(spec, bytes) {
  if (spec.platform !== 'linux') return;
  const interpreter = elfInterpreter(bytes);
  if (interpreter) {
    throw new Error(`Linux remote agent for ${spec.triple} requests program interpreter ${interpreter}; it must be fully static (build with -C target-feature=+crt-static -C relocation-model=static)`);
  }
}

export function packRemoteAgent(options) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const spec = getTargetSpec(options.target);
  const version = String(options.version ?? readDefaultVersion(repoRoot)).trim();
  if (!version || /\s/.test(version)) {
    throw new Error(`Invalid remote agent version: ${version}`);
  }
  if (options.expectedTag) {
    const tagVersion = String(options.expectedTag).trim().replace(/^v/, '');
    if (tagVersion !== version) {
      throw new Error(`Version mismatch: expectedTag=${options.expectedTag}, version=${version}`);
    }
  }
  if (options.checkCargoVersion) {
    const cargoVersion = readCargoPackageVersion(path.join(repoRoot, 'remote-agent', 'Cargo.toml'));
    if (cargoVersion !== version) {
      throw new Error(`remote-agent/Cargo.toml version (${cargoVersion}) does not match release version (${version})`);
    }
  }

  const protocol = Number(options.protocol ?? REMOTE_AGENT_PROTOCOL_VERSION);
  if (!Number.isInteger(protocol) || protocol < 1) {
    throw new Error(`Invalid protocol version: ${protocol}`);
  }
  const binaryPath = path.resolve(options.binaryPath);
  const binStat = fs.lstatSync(binaryPath);
  if (!binStat.isFile() || binStat.isSymbolicLink() || binStat.size === 0 || binStat.size > MAX_BINARY_BYTES) {
    throw new Error(`Invalid remote agent binary at ${binaryPath}`);
  }
  const binaryBytes = fs.readFileSync(binaryPath);
  assertStaticLinuxAgent(spec, binaryBytes);
  const binarySha256 = sha256Hex(binaryBytes);

  const manifest = {
    version,
    protocol,
    target: spec.triple,
    sha256: binarySha256,
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const signedPayload = Buffer.from(signedManifestMessage(version, spec.triple, binarySha256), 'utf8');

  const signature = options.signature
    ? decodeMinisignSignature(options.signature)
    : signMessageWithTauriSigner(signedPayload, {
      repoRoot,
      fileName: 'manifest.json',
      privateKey: options.privateKey,
      privateKeyPath: options.privateKeyPath,
      password: options.password,
    });

  const pubkey = options.pubkey ?? readDefaultPubkey(repoRoot);
  verifyMinisignSignature(pubkey, signedPayload, signature);

  const entries = [
    { name: 'manifest.json', data: manifestBytes, mode: 0o644 },
    { name: 'manifest.json.sig', data: Buffer.from(signature, 'utf8'), mode: 0o644 },
    { name: spec.binaryName, data: binaryBytes, mode: 0o755 },
  ];
  const archiveBytes = spec.archiveExt === 'zip' ? createZip(entries) : createTarGz(entries);

  const outDir = path.resolve(options.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const archiveName = archiveFilename(version, spec.triple);
  const archivePath = path.join(outDir, archiveName);
  fs.writeFileSync(archivePath, archiveBytes);

  return verifyRemoteAgentArchive(archivePath, {
    repoRoot,
    pubkey,
    expectedTarget: spec.triple,
    expectedVersion: version,
    expectedProtocol: protocol,
  });
}

export function generateReleaseManifest(options) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const dir = path.resolve(options.dir);
  const version = String(options.version ?? readDefaultVersion(repoRoot)).trim();
  const tag = String(options.tag ?? `v${version}`).trim();
  if (tag.replace(/^v/, '') !== version) {
    throw new Error(`Tag ${tag} does not match version ${version}`);
  }
  const repo = String(options.repo ?? 'sakullla/cliora').trim();
  if (!repo.includes('/')) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  const pubkey = options.pubkey ?? readDefaultPubkey(repoRoot);
  const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;

  const targets = {};
  for (const spec of REMOTE_AGENT_TARGETS) {
    const fileName = archiveFilename(version, spec.triple);
    const archivePath = path.join(dir, fileName);
    if (!fs.existsSync(archivePath)) {
      throw new Error(`Missing remote agent archive for ${spec.triple}: ${fileName}`);
    }
    const verified = verifyRemoteAgentArchive(archivePath, {
      repoRoot,
      pubkey,
      expectedTarget: spec.triple,
      expectedVersion: version,
      expectedProtocol: REMOTE_AGENT_PROTOCOL_VERSION,
    });
    targets[spec.triple] = {
      archive: fileName,
      url: `${baseUrl}/${fileName}`,
      archiveSha256: verified.archiveSha256,
      archiveSizeBytes: verified.archiveSizeBytes,
      binaryName: verified.binaryName,
      binarySha256: verified.binarySha256,
      binarySizeBytes: verified.binarySizeBytes,
      signature: verified.signature,
    };
  }

  const manifest = {
    schemaVersion: 1,
    version,
    protocol: REMOTE_AGENT_PROTOCOL_VERSION,
    tag,
    pubDate: options.pubDate ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    targets,
  };
  const manifestPath = path.resolve(options.outPath ?? path.join(dir, MANIFEST_FILENAME));
  const signaturePath = `${manifestPath}.minisig`;
  if (signaturePath.endsWith('.sig')) {
    throw new Error(`Remote agent manifest signature must not end with .sig: ${signaturePath}`);
  }

  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, manifestBytes);

  const signature = options.signature
    ? decodeMinisignSignature(options.signature)
    : signMessageWithTauriSigner(manifestBytes, {
      repoRoot,
      fileName: path.basename(manifestPath),
      privateKey: options.privateKey,
      privateKeyPath: options.privateKeyPath,
      password: options.password,
    });

  verifyMinisignSignature(pubkey, manifestBytes, signature);
  fs.writeFileSync(signaturePath, signature, 'utf8');

  return {
    manifestPath,
    signaturePath,
    manifest,
    signature,
  };
}

export function verifyReleaseAssetNames(assetNames, options) {
  const version = String(options?.version ?? '').trim();
  if (!version) {
    throw new Error('verifyReleaseAssetNames requires version');
  }
  const names = [...assetNames];
  const nameSet = new Set(names);

  for (const pattern of [/\.exe$/, /\.dmg$/, /\.deb$/, /\.AppImage$/]) {
    if (!names.some((name) => pattern.test(name))) {
      throw new Error(`Release is missing desktop installer matching ${pattern}`);
    }
  }
  for (const pattern of [
    /_x64-setup\.exe\.sig$/,
    /_amd64\.AppImage\.sig$/,
    /_amd64\.deb\.sig$/,
    /_aarch64\.app\.tar\.gz$/,
    /_aarch64\.app\.tar\.gz\.sig$/,
  ]) {
    if (!names.some((name) => pattern.test(name))) {
      throw new Error(`Release is missing updater artifact matching ${pattern}`);
    }
  }
  for (const spec of REMOTE_AGENT_TARGETS) {
    const expected = archiveFilename(version, spec.triple);
    if (!nameSet.has(expected)) {
      throw new Error(`Release is missing remote agent archive ${expected}`);
    }
  }
  for (const name of names) {
    if (name.startsWith('cliora-remote-agent') && name.endsWith('.sig')) {
      throw new Error(`Remote agent asset must use .minisig instead of .sig to isolate updater *.sig: ${name}`);
    }
    if ((name.startsWith('Cliora-Mobile') || name.startsWith('cliora-mobile-relay')) && name.endsWith('.sig')) {
      throw new Error(`Mobile/relay asset must not end with .sig to isolate updater *.sig: ${name}`);
    }
  }
  if (options?.requireManifest) {
    if (!nameSet.has(MANIFEST_FILENAME)) {
      throw new Error(`Release is missing ${MANIFEST_FILENAME}`);
    }
    if (!nameSet.has(MANIFEST_SIGNATURE_FILENAME)) {
      throw new Error(`Release is missing ${MANIFEST_SIGNATURE_FILENAME}`);
    }
  }
  return true;
}

function parseCliArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0], positional: positional.slice(1), flags };
}

function runCli(argv) {
  const { command, flags } = parseCliArgs(argv);
  if (command === 'pack') {
    const result = packRemoteAgent({
      target: flags.target,
      binaryPath: flags.binary,
      version: flags.version,
      expectedTag: flags.tag,
      checkCargoVersion: Boolean(flags['check-cargo-version']),
      protocol: flags.protocol ? Number(flags.protocol) : REMOTE_AGENT_PROTOCOL_VERSION,
      outDir: flags['out-dir'],
      privateKeyPath: flags['private-key-path'],
      pubkey: flags.pubkey,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'verify') {
    const result = verifyRemoteAgentArchive(flags.archive, {
      expectedTarget: flags.target,
      expectedVersion: flags.version,
      pubkey: flags.pubkey,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'manifest') {
    const result = generateReleaseManifest({
      dir: flags.dir,
      version: flags.version,
      tag: flags.tag,
      repo: flags.repo,
      outPath: flags.out,
      privateKeyPath: flags['private-key-path'],
      pubkey: flags.pubkey,
    });
    console.log(JSON.stringify({
      manifestPath: result.manifestPath,
      signaturePath: result.signaturePath,
      targets: Object.keys(result.manifest.targets),
    }, null, 2));
    return;
  }
  if (command === 'verify-manifest') {
    const manifestPath = path.resolve(flags.manifest);
    const sigPath = path.resolve(flags.signature ?? `${manifestPath}.minisig`);
    if (sigPath.endsWith('.sig')) {
      throw new Error(`Manifest signature must use .minisig suffix: ${sigPath}`);
    }
    const pubkey = flags.pubkey ?? readDefaultPubkey(REPO_ROOT);
    const bytes = fs.readFileSync(manifestPath);
    const sig = fs.readFileSync(sigPath, 'utf8');
    verifyMinisignSignature(pubkey, bytes, sig);
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (flags.version && parsed.version !== flags.version) {
      throw new Error(`Manifest version mismatch: ${parsed.version} != ${flags.version}`);
    }
    for (const spec of REMOTE_AGENT_TARGETS) {
      if (!parsed.targets?.[spec.triple]) {
        throw new Error(`Manifest missing target ${spec.triple}`);
      }
    }
    console.log(JSON.stringify({ ok: true, version: parsed.version, targets: Object.keys(parsed.targets) }));
    return;
  }
  if (command === 'check-assets') {
    const assetsText = flags['assets-file']
      ? fs.readFileSync(flags['assets-file'], 'utf8')
      : fs.readFileSync(0, 'utf8');
    const names = assetsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    verifyReleaseAssetNames(names, {
      version: flags.version,
      requireManifest: Boolean(flags['require-manifest']),
    });
    assertDesktopConfigExcludesRemoteAgent(REPO_ROOT);
    console.log(JSON.stringify({ ok: true, checked: names.length }));
    return;
  }
  throw new Error(`Unknown command: ${command ?? '(none)'}. Expected pack | verify | manifest | verify-manifest | check-assets`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
