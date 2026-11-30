import type { RemoteHostPlatform, RemoteOs, RemotePathStyle, RemoteTarget } from '../../types/remote';

export type RemotePathSegment = {
  label: string;
  path: string;
  isRoot: boolean;
};

export type RemoteNameValidationReason =
  | 'empty'
  | 'too_long'
  | 'control'
  | 'separator'
  | 'traversal'
  | 'illegal_char'
  | 'reserved_name'
  | 'trailing_dot_or_space';

export type RemoteNameValidation =
  | { valid: true }
  | { valid: false; reason: RemoteNameValidationReason };

export type RemotePathValidation =
  | { valid: true; normalized: string; style: RemotePathStyle }
  | { valid: false; reason: string };

export type RemotePathHint = {
  os?: RemoteOs | string | null;
  pathSep?: string | null;
  pathStyle?: RemotePathStyle | null;
  drives?: readonly string[] | null;
};

const MAX_REMOTE_PATH_LEN = 4096;
const MAX_REMOTE_NAME_LEN = 255;
const ANCHOR_PREFIXES = ['$HOME', '$APPDATA', '$LOCALAPPDATA', '$PROGRAMDATA'] as const;
const WINDOWS_ILLEGAL_CHARS = /[<>:"|?*]/;
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;

export function parseRemoteOs(value?: string | null): RemoteOs | null {
  if (!value) return null;
  const lower = value.trim().toLowerCase();
  if (lower === 'windows' || lower.startsWith('windows') || lower.includes('mingw') || lower.includes('msys')) return 'windows';
  if (lower === 'macos' || lower === 'darwin' || lower.startsWith('darwin') || lower.startsWith('macos')) return 'macos';
  if (lower === 'linux' || lower.startsWith('linux')) return 'linux';
  return null;
}

export function isWindowsDriveRoot(path: string): boolean {
  return /^[A-Za-z]:[\\/]*$/.test(path.trim());
}

export function isWindowsAbsolutePath(path: string): boolean {
  const trimmed = path.trim();
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return false;
  return /^[A-Za-z]:[\\/]/.test(trimmed);
}

export function isWindowsDriveLike(path: string): boolean {
  const trimmed = path.trim();
  return isWindowsAbsolutePath(trimmed) || /^[A-Za-z]:$/.test(trimmed);
}

export function isWindowsUncPath(path: string): boolean {
  const trimmed = path.trim();
  return trimmed.startsWith('\\\\') || trimmed.startsWith('//');
}

export function isPosixAbsolutePath(path: string): boolean {
  const trimmed = path.trim();
  return trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\');
}

export function splitAnchorPrefix(path: string): { anchor: (typeof ANCHOR_PREFIXES)[number]; rest: string } | null {
  const trimmed = path.trim();
  for (const anchor of ANCHOR_PREFIXES) {
    if (trimmed === anchor) return { anchor, rest: '' };
    if (trimmed.startsWith(`${anchor}/`) || trimmed.startsWith(`${anchor}\\`)) {
      return { anchor, rest: trimmed.slice(anchor.length + 1) };
    }
  }
  return null;
}

export function isAnchoredRemotePath(path: string): boolean {
  return splitAnchorPrefix(path) !== null;
}

export function isAbsoluteRemotePath(path: string, style?: RemotePathStyle): boolean {
  if (style === 'windows') return isWindowsAbsolutePath(path);
  if (style === 'posix') return isPosixAbsolutePath(path);
  return isPosixAbsolutePath(path) || isWindowsAbsolutePath(path);
}

/**
 * Resolve the locked path style once a remote host's platform has been observed.
 * Returns `null` when the host platform is not yet known.
 */
export function resolveObservedRemotePathStyle(platform?: RemoteHostPlatform | null): RemotePathStyle | null {
  if (!platform) return null;
  if (platform.pathStyle === 'windows' || platform.pathStyle === 'posix') return platform.pathStyle;
  const os = parseRemoteOs(platform.os);
  if (os === 'windows') return 'windows';
  if (os !== null) return 'posix';
  if (platform.drives && platform.drives.length > 0) return 'windows';
  return null;
}

/**
 * Determine path style purely from the remote path and/or observed remote host
 * metadata. Never inspects the local machine's `navigator.platform`.
 */
export function detectRemotePathStyle(path?: string | null, hint?: RemotePathHint | null): RemotePathStyle {
  const trimmed = path?.trim() ?? '';
  if (trimmed) {
    if (isWindowsDriveLike(trimmed) || trimmed.startsWith('\\\\?\\')) return 'windows';
    if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\')) return 'posix';
  }
  if (hint?.pathStyle) return hint.pathStyle;
  if (hint?.pathSep === '\\') return 'windows';
  if (parseRemoteOs(hint?.os) === 'windows') return 'windows';
  if (hint?.drives && hint.drives.length > 0) return 'windows';
  if (hint?.pathSep === '/' || parseRemoteOs(hint?.os) !== null) return 'posix';
  if (trimmed.includes('\\')) return 'windows';
  return 'posix';
}

export function remotePathSeparator(style: RemotePathStyle): '/' | '\\' {
  return style === 'windows' ? '\\' : '/';
}

export function remoteDriveRoot(path: string): string | null {
  const trimmed = path.trim().replace(/^\\\\\?\\/i, '');
  if (!/^[A-Za-z]:($|[\\/])/.test(trimmed)) return null;
  return `${trimmed[0].toUpperCase()}:\\`;
}

export function normalizeRemotePath(path: string, style?: RemotePathStyle): string {
  const trimmed = path.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('~')) return trimmed;

  const anchored = splitAnchorPrefix(trimmed);
  if (anchored) {
    const sep = style === 'windows' ? '\\' : '/';
    const parts = anchored.rest.split(/[\\/]+/).filter((part) => part && part !== '.');
    return parts.length ? `${anchored.anchor}${sep}${parts.join(sep)}` : anchored.anchor;
  }

  const withoutExtended = trimmed.replace(/^\\\\\?\\/i, '');
  const effectiveStyle = isWindowsDriveLike(withoutExtended) ? 'windows' : (style ?? detectRemotePathStyle(withoutExtended));
  if (effectiveStyle === 'windows' && isWindowsDriveLike(withoutExtended)) {
    const drive = withoutExtended[0].toUpperCase();
    const rest = withoutExtended.length > 2 ? withoutExtended.slice(3) : '';
    const parts = rest.split(/[\\/]+/).filter((part) => part && part !== '.');
    return parts.length ? `${drive}:\\${parts.join('\\')}` : `${drive}:\\`;
  }

  if (effectiveStyle === 'windows' && withoutExtended.startsWith('\\\\')) {
    const parts = withoutExtended.slice(2).split(/[\\/]+/).filter((part) => part && part !== '.');
    return parts.length ? `\\\\${parts.join('\\')}` : '\\\\';
  }

  const collapsed = trimmed.replace(/\/{2,}/g, '/');
  if (!collapsed) return '';
  if (collapsed.startsWith('/')) {
    const parts = collapsed.split('/').filter((part) => part && part !== '.');
    return parts.length ? `/${parts.join('/')}` : '/';
  }
  const clean = collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
  return clean || '/';
}

export function isRemoteRoot(path: string, style?: RemotePathStyle): boolean {
  const trimmed = path.trim();
  if (!trimmed) return true;
  const effective = style ?? detectRemotePathStyle(trimmed);
  const clean = normalizeRemotePath(trimmed, effective);
  if (effective === 'windows') return /^[A-Za-z]:\\$/.test(clean);
  return clean === '/';
}

export function remoteJoin(parent: string, name: string, style?: RemotePathStyle): string {
  const effective = style ?? detectRemotePathStyle(parent);
  const base = normalizeRemotePath(parent, effective);
  const cleanName = name.replace(/^[\\/]+|[\\/]+$/g, '');
  if (!base) return cleanName ? normalizeRemotePath(cleanName, effective) : '';
  if (!cleanName) return base;
  if (effective === 'windows') {
    return base.endsWith('\\') ? `${base}${cleanName}` : `${base}\\${cleanName}`;
  }
  return base === '/' ? `/${cleanName}` : `${base}/${cleanName}`;
}

export function remoteParent(path: string, style?: RemotePathStyle): string {
  const effective = style ?? detectRemotePathStyle(path);
  const clean = normalizeRemotePath(path, effective);
  if (!clean) return '';
  if (effective === 'windows') {
    if (/^[A-Za-z]:\\$/.test(clean)) return clean;
    const index = clean.lastIndexOf('\\');
    if (index <= 2) {
      const root = remoteDriveRoot(clean);
      return root ?? clean;
    }
    return clean.slice(0, index);
  }
  const index = clean.lastIndexOf('/');
  return index <= 0 ? '/' : clean.slice(0, index);
}

export function remoteBaseName(path: string, style?: RemotePathStyle): string {
  const effective = style ?? detectRemotePathStyle(path);
  const clean = normalizeRemotePath(path, effective);
  if (!clean) return '';
  if (effective === 'windows') {
    if (/^[A-Za-z]:\\$/.test(clean)) return '';
    const tail = /^[A-Za-z]:\\/.test(clean) ? clean.slice(3) : clean;
    return tail.split('\\').filter(Boolean).pop() ?? '';
  }
  return clean.split('/').filter(Boolean).pop() ?? '';
}

export function remotePathSegments(path: string, style?: RemotePathStyle): RemotePathSegment[] {
  const effective = style ?? detectRemotePathStyle(path);
  const clean = normalizeRemotePath(path, effective);
  if (!clean) return [];
  if (effective === 'windows') {
    const root = remoteDriveRoot(clean);
    if (!root) return [{ label: clean, path: clean, isRoot: true }];
    const parts = clean.slice(3).split('\\').filter(Boolean);
    return [
      { label: root, path: root, isRoot: true },
      ...parts.map((part, index) => ({
        label: part,
        path: `${root}${parts.slice(0, index + 1).join('\\')}`,
        isRoot: false,
      })),
    ];
  }
  const parts = clean.split('/').filter(Boolean);
  return [
    { label: '/', path: '/', isRoot: true },
    ...parts.map((part, index) => ({
      label: part,
      path: `/${parts.slice(0, index + 1).join('/')}`,
      isRoot: false,
    })),
  ];
}

export function childOnTheWay(ancestor: string, from: string, style?: RemotePathStyle): string | null {
  const effective = style ?? detectRemotePathStyle(ancestor || from);
  const normAncestor = normalizeRemotePath(ancestor, effective);
  const normFrom = normalizeRemotePath(from, effective);
  if (!normAncestor || !normFrom || sameRemotePath(normAncestor, normFrom, effective)) return null;
  const sep = remotePathSeparator(effective);
  const prefix = normAncestor.endsWith(sep) ? normAncestor : `${normAncestor}${sep}`;
  const comparableFrom = effective === 'windows' ? normFrom.toLowerCase() : normFrom;
  const comparablePrefix = effective === 'windows' ? prefix.toLowerCase() : prefix;
  if (!comparableFrom.startsWith(comparablePrefix)) return null;
  const next = normFrom.slice(prefix.length).split(sep).filter(Boolean)[0];
  return next ? remoteJoin(normAncestor, next, effective) : null;
}

/**
 * Compare two paths using explicit or inferred platform semantics (Windows
 * paths fold drive/case/separators; POSIX paths stay strictly case-sensitive).
 * Never reads `navigator.platform`.
 */
export function sameRemotePath(
  left: string | null | undefined,
  right: string | null | undefined,
  style?: RemotePathStyle,
): boolean {
  if (!left || !right) return !left && !right;
  const leftClean = left.trim();
  const rightClean = right.trim();
  if (!leftClean || !rightClean) return !leftClean && !rightClean;

  const leftWindows = style ? style === 'windows' : (isWindowsDriveLike(leftClean.replace(/^\\\\\?\\/i, '')) || leftClean.startsWith('\\\\'));
  const rightWindows = style ? style === 'windows' : (isWindowsDriveLike(rightClean.replace(/^\\\\\?\\/i, '')) || rightClean.startsWith('\\\\'));
  if (leftWindows !== rightWindows) return false;

  if (leftWindows) {
    return normalizeRemotePath(leftClean, 'windows').toLowerCase() === normalizeRemotePath(rightClean, 'windows').toLowerCase();
  }
  return normalizeRemotePath(leftClean, 'posix') === normalizeRemotePath(rightClean, 'posix');
}

export function isWindowsReservedName(name: string): boolean {
  const stem = name.split('.')[0] ?? name;
  return WINDOWS_RESERVED_NAMES.has(stem.toUpperCase());
}

export function validateRemoteFolderName(name: string, style: RemotePathStyle): RemoteNameValidation {
  if (!name || !name.trim()) return { valid: false, reason: 'empty' };
  if (name.length > MAX_REMOTE_NAME_LEN) return { valid: false, reason: 'too_long' };
  if (CONTROL_CHAR.test(name)) return { valid: false, reason: 'control' };
  if (/[/\\]/.test(name)) return { valid: false, reason: 'separator' };
  const trimmed = name.trim();
  if (trimmed === '.' || trimmed === '..' || name === '.' || name === '..') return { valid: false, reason: 'traversal' };
  if (style === 'windows') {
    if (name.endsWith(' ') || name.endsWith('.')) return { valid: false, reason: 'trailing_dot_or_space' };
    if (WINDOWS_ILLEGAL_CHARS.test(name)) return { valid: false, reason: 'illegal_char' };
    if (isWindowsReservedName(name)) return { valid: false, reason: 'reserved_name' };
  }
  return { valid: true };
}

export function validateRemotePath(path: string, style: RemotePathStyle): RemotePathValidation {
  const trimmed = path.trim();
  if (!trimmed) return { valid: false, reason: 'empty' };
  if (trimmed.length > MAX_REMOTE_PATH_LEN) return { valid: false, reason: 'too_long' };
  if (CONTROL_CHAR.test(trimmed)) return { valid: false, reason: 'control' };
  if (trimmed.startsWith('~')) return { valid: false, reason: 'tilde' };

  const anchored = splitAnchorPrefix(trimmed);
  if (anchored) {
    if (!anchored.rest) return { valid: true, normalized: anchored.anchor, style };
    if (style === 'posix' && anchored.rest.includes('\\')) return { valid: false, reason: 'backslash' };
    const segments = anchored.rest.split(/[\\/]/);
    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..') return { valid: false, reason: 'traversal' };
      const check = validateRemoteFolderName(segment, style);
      if (!check.valid) return { valid: false, reason: check.reason };
    }
    return { valid: true, normalized: normalizeRemotePath(trimmed, style), style };
  }

  if (style === 'windows') {
    if (isWindowsUncPath(trimmed)) return { valid: false, reason: 'unc' };
    if (!/^[A-Za-z]:($|[\\/])/.test(trimmed)) return { valid: false, reason: 'missing_drive' };
    const normalizedInput = /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
    const tail = normalizedInput.slice(3);
    for (const segment of tail.split(/[\\/]/)) {
      if (!segment) continue;
      if (segment === '.' || segment === '..') return { valid: false, reason: 'traversal' };
      const check = validateRemoteFolderName(segment, 'windows');
      if (!check.valid) return { valid: false, reason: check.reason };
    }
    return { valid: true, normalized: normalizeRemotePath(normalizedInput, 'windows'), style: 'windows' };
  }

  if (!trimmed.startsWith('/')) return { valid: false, reason: 'relative' };
  if (trimmed.includes('\\')) return { valid: false, reason: 'backslash' };
  for (const segment of trimmed.split('/')) {
    if (segment === '..') return { valid: false, reason: 'traversal' };
  }
  return { valid: true, normalized: normalizeRemotePath(trimmed, 'posix'), style: 'posix' };
}

export function isValidRemoteNavigationTarget(path: string, style?: RemotePathStyle): boolean {
  const trimmed = path.trim();
  if (!trimmed || trimmed.startsWith('~')) return false;
  if (isAnchoredRemotePath(trimmed)) return false;
  const effective = style ?? detectRemotePathStyle(trimmed);
  return validateRemotePath(trimmed, effective).valid;
}

/** Split an in-progress path input into its normalized parent directory and partial leaf name. */
export function remoteParentAndPartial(draft: string, style: RemotePathStyle): { parent: string; partial: string } | null {
  if (!draft) return null;
  if (style === 'windows') {
    const slash = Math.max(draft.lastIndexOf('\\'), draft.lastIndexOf('/'));
    if (slash < 2) return null;
    const prefix = draft.slice(0, slash);
    const parentRaw = /^[A-Za-z]:$/.test(prefix) ? `${prefix}\\` : prefix;
    const partial = draft.slice(slash + 1);
    if (!partial || !isWindowsAbsolutePath(parentRaw)) return null;
    return { parent: normalizeRemotePath(parentRaw, 'windows'), partial };
  }
  const slash = draft.lastIndexOf('/');
  if (slash < 0) return null;
  const parent = normalizeRemotePath(draft.slice(0, slash) || '/', 'posix');
  const partial = draft.slice(slash + 1);
  if (!partial) return null;
  return { parent, partial };
}

/** Match backend/agent invalid-path rejections, including plain `RemoteError::InvalidPath`. */
export function isRemoteInvalidPathError(error: unknown): boolean {
  if (typeof error === 'string') {
    const trimmed = error.trim();
    return trimmed === '远程路径无效' || /drive prefix|windows path/i.test(trimmed);
  }
  if (!error || typeof error !== 'object') return false;
  const value = error as {
    code?: unknown;
    message?: unknown;
    remote?: { code?: unknown; reason?: unknown; message?: unknown } | null;
  };
  if (value.code === 'invalid_path' || value.remote?.reason === 'invalid_path' || value.remote?.code === 'invalid_path') {
    return true;
  }
  const remoteMessage = typeof value.remote?.message === 'string' ? value.remote.message.trim() : '';
  const topMessage = typeof value.message === 'string' ? value.message.trim() : '';
  if (remoteMessage === '远程路径无效' || topMessage === '远程路径无效') {
    return true;
  }
  return /drive prefix|windows path/i.test(`${remoteMessage} ${topMessage}`);
}

/** Whether opening the folder picker had to guess a POSIX `/home/<user>` path for an unprobed host. */
export function isGuessedPosixStartPath(
  target: Pick<RemoteTarget, 'defaultPath'>,
  initialPath: string | null | undefined,
  platform?: RemoteHostPlatform | null,
): boolean {
  if (resolveObservedRemotePathStyle(platform)) return false;
  const initial = initialPath?.trim() ?? '';
  if (initial && !initial.startsWith('~')) return false;
  const rawDefault = target.defaultPath?.trim() ?? '';
  return !rawDefault || rawDefault.startsWith('~');
}

/**
 * Resolve the active path style for `RemoteFolderPicker`. Once `platform` is
 * observed for a host, its style stays locked and opposite-OS paths cannot flip
 * the picker UI.
 */
export function resolvePickerPathStyle(options: {
  platform?: RemoteHostPlatform | null;
  cwd?: string | null;
  initialPath?: string | null;
  defaultPath?: string | null;
  recentPaths?: readonly string[];
}): RemotePathStyle {
  const locked = resolveObservedRemotePathStyle(options.platform);
  if (locked) return locked;
  if (options.cwd?.trim()) return detectRemotePathStyle(options.cwd, options.platform);
  if (options.initialPath?.trim()) return detectRemotePathStyle(options.initialPath, options.platform);
  if (options.defaultPath?.trim()) return detectRemotePathStyle(options.defaultPath, options.platform);
  if (options.recentPaths?.some((item) => isWindowsAbsolutePath(item))) return 'windows';
  return detectRemotePathStyle('', options.platform);
}

/** Validate and normalize a manual/clicked navigation target in `RemoteFolderPicker`. */
export function resolvePickerNavigationTarget(
  path: string,
  options: { platform?: RemoteHostPlatform | null; fallbackStyle: RemotePathStyle },
): { path: string; style: RemotePathStyle } | null {
  const locked = resolveObservedRemotePathStyle(options.platform);
  const nextStyle = locked ?? detectRemotePathStyle(path, { pathStyle: options.fallbackStyle });
  if (!isValidRemoteNavigationTarget(path, nextStyle)) return null;
  return { path: normalizeRemotePath(path, nextStyle), style: nextStyle };
}

/** Where browsing starts: configured default path, else observed host home, else OS default. */
export function remoteStartPath(
  target: Pick<RemoteTarget, 'defaultPath' | 'user'>,
  platform?: RemoteHostPlatform | null,
): string {
  const observedStyle = resolveObservedRemotePathStyle(platform);
  const rawDefault = target.defaultPath?.trim() ?? '';
  if (rawDefault && !rawDefault.startsWith('~')) {
    const style = observedStyle ?? detectRemotePathStyle(rawDefault, platform);
    if (!observedStyle || isValidRemoteNavigationTarget(rawDefault, observedStyle)) {
      return normalizeRemotePath(rawDefault, style);
    }
  }
  if (platform?.home?.trim()) {
    const style = observedStyle ?? detectRemotePathStyle(platform.home, platform);
    return normalizeRemotePath(platform.home, style);
  }
  if (observedStyle === 'windows') {
    const firstDrive = platform?.drives?.find((item) => isWindowsDriveLike(item));
    return firstDrive ? normalizeRemotePath(firstDrive, 'windows') : 'C:\\';
  }
  return target.user === 'root' ? '/root' : `/home/${target.user}`;
}
