/**
 * Terminal titles are whatever the CLI or its host shell last wrote with OSC 0/2. Some of
 * them carry no task information (the shell's own window title, an executable path), and
 * many CLIs append the folder name that the rail already shows on the second line.
 */

// Leading activity glyphs CLIs animate in their window title: Codex braille spinners (⠋),
// Claude Code stars and half circles (✳ ✶ ✻ ◐ ◓), Gemini diamonds (◇ ✦), bullets and emoji.
const ACTIVITY_PREFIX = /^(?:[\u2800-\u28ff\u2190-\u21ff\u2300-\u23ff\u25a0-\u25ff\u2600-\u27bf\u2b00-\u2bff\u00b7\u2022\u2219\u22c5*\ufe0e\ufe0f\u200d\s]|\p{Extended_Pictographic})+/u;

/**
 * Split the animated status glyph a CLI prepends to its title from the task text. The glyph
 * advances many times a second, so only `text` may feed hover tooltips: a changing `title`
 * attribute makes the native tooltip restart on every frame, which shows as flicker.
 */
export function splitActivityGlyph(title: string): { glyph: string; text: string } {
  const value = title.trim();
  const match = ACTIVITY_PREFIX.exec(value);
  if (!match) return { glyph: '', text: value };
  const text = value.slice(match[0].length).trim();
  // A title made only of glyphs keeps them as its text.
  return text ? { glyph: match[0].replace(/\s+/g, ' ').trim(), text } : { glyph: '', text: value };
}

const SHELL_TITLES = /^(?:(?:administrator|管理员)\s*[:：]\s*)?(?:windows\s+powershell|powershell(?:\s+\d+(?:\.\d+)*)?|pwsh|command\s+prompt|命令提示符|cmd(?:\.exe)?|bash|zsh|fish|sh|wsl|ubuntu|git\s+bash|mingw64)$/i;
const PATH_LIKE = /^(?:[a-z]:[\\/]|\\\\|~[\\/]|\/)[^\s]*$|\.exe$/i;

/** True when a title only names the hosting shell or a path and says nothing about the task. */
export function isShellWindowTitle(title: string): boolean {
  const value = title.trim();
  return !value || SHELL_TITLES.test(value) || PATH_LIKE.test(value);
}

function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

// What may stand between a task and a trailing folder name. A bare hyphen also joins words
// inside folder names (`acme-svc-orders`), so it only counts as a separator after a space.
const SUFFIX_SEPARATOR = /^(.*\S)(?:\s*[|·•—–]\s*|\s+-\s*)$/;

/** Drop a trailing "| cliora", " - cliora" or "· cliora" when it repeats the session's folder. */
export function stripPlaceSuffix(title: string, places: string[]): string {
  const value = title.trim();
  const lower = value.toLowerCase();
  // Longest first, so a repository name that ends with a shorter worktree name wins.
  const names = [...new Set(places.map((place) => baseName(place.trim()).toLowerCase()).filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const name of names) {
    if (lower.length <= name.length || !lower.endsWith(name)) continue;
    const match = SUFFIX_SEPARATOR.exec(value.slice(0, value.length - name.length));
    if (match) return match[1].trim();
  }
  return value;
}

/** A leading segment and what follows it: "π - Fix login", "Codex | Fix login". A bare hyphen needs its spaces. */
const LEADING_SEGMENT = /^(\S(?:.*?\S)?)(?:\s*[|·•—–]\s*|\s+-\s+)(\S.*)$/u;

/** One character, symbols only, or the CLI's own name: it brands the window and names no task. */
function isBrandOnly(text: string, toolName: string): boolean {
  const value = splitActivityGlyph(text).text;
  return [...value].length < 2 || !/[\p{L}\p{N}]{2}|[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(value)
    || value.toLowerCase() === toolName.trim().toLowerCase();
}

/** The task title the rail shows, or '' when the terminal title adds nothing. */
export function railTaskTitle(raw: string, toolName: string, places: string[]): string {
  let title = stripPlaceSuffix(raw, places);
  // Some CLIs put their mark in front of the task ("π - task - folder"). Only a mark is dropped.
  const lead = LEADING_SEGMENT.exec(title);
  if (lead && isBrandOnly(lead[1], toolName)) title = lead[2].trim();
  if (!title || isShellWindowTitle(title) || isBrandOnly(title, toolName)) return '';
  const lower = title.toLowerCase();
  // Many CLIs title the window with the folder name, which the rail and header already show.
  if (places.some((place) => baseName(place.trim()).toLowerCase() === lower)) return '';
  return title;
}

/** Longest name taken from a prompt; the row truncates it anyway. */
const PROMPT_NAME_MAX = 80;

/** A name from the first question asked in a session: its first line, without secret references. */
export function promptName(prompt: string | null | undefined): string {
  const line = (prompt ?? '').replace(/\{\{cliora-secret:[^}]*\}\}/g, ' ').split(/\r?\n/)
    .map((item) => item.replace(/\s+/g, ' ').trim()).find((item) => /[\p{L}\p{N}]/u.test(item)) ?? '';
  const chars = [...line];
  return chars.length > PROMPT_NAME_MAX ? `${chars.slice(0, PROMPT_NAME_MAX).join('').trimEnd()}…` : line;
}

type NamedSession = { id: string; toolId: string; directory?: string | null; startedAt?: number | null };
type NamedRecord = { toolId: string; cwd: string | null; title: string; startedAt: number | null; updatedAt: number | null };

/** The clocks of a CLI and of the app may disagree by this much. */
const RECORD_SKEW_MS = 5000;

/**
 * The saved record that belongs to a running terminal session. A terminal does not report its
 * record, so a record only counts when nothing else could own it: the same CLI and directory,
 * written since the session started, one such record and one such session.
 */
export function recordTitleFor(session: NamedSession, sessions: readonly NamedSession[], records: readonly NamedRecord[]): string {
  const directory = normalizeRailDirectoryKey(session.directory);
  if (!directory || !session.startedAt) return '';
  const twin = sessions.some((other) => other.id !== session.id && other.toolId === session.toolId && normalizeRailDirectoryKey(other.directory) === directory);
  if (twin) return '';
  const since = session.startedAt - RECORD_SKEW_MS;
  const own = records.filter((record) => record.toolId === session.toolId && normalizeRailDirectoryKey(record.cwd) === directory && (record.updatedAt ?? record.startedAt ?? 0) >= since);
  return own.length === 1 ? own[0].title : '';
}

export type SessionNameInput = {
  id: string;
  /** Rows of one group must read differently. */
  group: string;
  toolName: string;
  /** The user's own name; kept as typed. */
  custom?: string;
  /** Names in order of preference, already reduced to ones that say something. */
  titles: readonly string[];
  /** Branch or worktree, for a session nothing else names. */
  place?: string | null;
  /** Tells apart sessions with the same name, best first: a start time, then a piece of the id. */
  marks: readonly string[];
};

/**
 * What every session is called: the user's name, else a known title or first question, else the
 * CLI and its branch. One result for the list, header, inbox, palettes, search and notifications.
 */
export function sessionNames(sessions: readonly SessionNameInput[]): Map<string, string> {
  const base = sessions.map((session) => session.custom?.trim() || session.titles.find(Boolean)
    || [session.toolName, session.place].filter(Boolean).join(' · '));
  const key = (group: string, name: string) => `${group}\0${splitActivityGlyph(name).text.toLowerCase()}`;
  const count = (names: readonly string[]) => {
    const counts = new Map<string, number>();
    names.forEach((name, index) => {
      const at = key(sessions[index].group, name);
      counts.set(at, (counts.get(at) ?? 0) + 1);
    });
    return counts;
  };
  let names = base;
  const marks = Math.max(0, ...sessions.map((session) => session.marks.length));
  for (let level = 0; level < marks; level += 1) {
    const counts = count(names);
    names = names.map((name, index) => {
      const session = sessions[index];
      const mark = session.marks[level];
      return session.custom?.trim() || !mark || (counts.get(key(session.group, name)) ?? 0) < 2 ? name : `${base[index]} · ${mark}`;
    });
  }
  return new Map(sessions.map((session, index) => [session.id, names[index]]));
}

/** A folder label split for middle truncation: `head` may shrink to an ellipsis, `tail` stays readable. */
export type PlaceParts = { head: string; tail: string };

/** Shortest head worth folding; below this a split only adds an ellipsis. */
const MIN_HEAD = 4;
/** Labels at least this long fold their head even when no sibling shares it. */
const LONG_LABEL = 16;
/** A lone long label keeps at least this much of its end visible. */
const MIN_TAIL = 8;

/** Segments that keep their trailing separator, so joining them restores the label. */
function segments(label: string): string[] {
  return label.match(/[^-_.\s/\\]+[-_.\s/\\]*|[-_.\s/\\]+/g) ?? [label];
}

/**
 * Split each folder label where it starts to differ from its siblings.
 *
 * Team checkouts usually share a long prefix (`acme-svc-orders`, `acme-svc-billing`), and end
 * truncation cuts exactly the part that tells them apart. Like VS Code's path shortening and
 * Finder's middle truncation, the shared, segment-aligned prefix becomes the foldable head and
 * the distinguishing rest stays visible. A long label with no sibling still folds its head so
 * the last segment survives a narrow rail. Identical labels name the same folder and split alike.
 */
export function placeParts(labels: string[]): Map<string, PlaceParts> {
  const unique = [...new Set(labels.filter(Boolean))];
  const result = new Map<string, PlaceParts>();
  for (const label of unique) {
    const parts = segments(label);
    const lower = label.toLowerCase();
    const others = unique.map((other) => other.toLowerCase()).filter((other) => other !== lower);
    let shared = 0;
    let prefix = '';
    for (let index = 0; index < parts.length - 1; index += 1) {
      const next = (prefix + parts[index]).toLowerCase();
      if (!others.some((other) => other.startsWith(next))) break;
      prefix += parts[index];
      shared = index + 1;
    }
    // No shared prefix: a long label keeps its last segments, at least MIN_TAIL characters.
    if (!shared && label.length >= LONG_LABEL && parts.length > 1) {
      shared = parts.length - 1;
      while (shared > 1 && parts.slice(shared).join('').length < MIN_TAIL) shared -= 1;
    }
    const head = parts.slice(0, shared).join('');
    result.set(label, head.length >= MIN_HEAD ? { head, tail: parts.slice(shared).join('') } : { head: '', tail: label });
  }
  return result;
}

/** Short folder label for the rail: the project name, or the directory's last segment. */
export function railPlace(projectName: string | undefined, directory: string | null | undefined): string {
  if (projectName) return projectName;
  return directory ? baseName(directory) : '';
}

function isMacDesktopHost(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.platform === 'string' && /mac/i.test(navigator.platform);
}

function collapseDotSegments(segments: string[], rooted: boolean): string[] {
  const stack: string[] = [];
  for (const part of segments) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop();
      else if (!rooted) stack.push('..');
      continue;
    }
    stack.push(part);
  }
  return stack;
}

/** Normalize a directory path into a stable grouping key across slash styles, `.`/`..`, and host casing. */
export function normalizeRailDirectoryKey(
  directory: string | null | undefined,
  options?: { caseInsensitive?: boolean },
): string {
  const raw = (directory ?? '').trim();
  if (!raw) return '';
  const unwrapped = raw.startsWith('\\\\?\\UNC\\')
    ? `//${raw.slice(8)}`
    : raw.startsWith('\\\\?\\')
      ? raw.slice(4)
      : raw;
  const slashed = unwrapped.replace(/\\/g, '/');

  let normalized: string;
  let windowsLike = false;
  if (slashed.startsWith('//')) {
    windowsLike = true;
    const parts = slashed.slice(2).split('/').filter((part) => part.length > 0);
    if (parts.length <= 2) {
      normalized = `//${parts.join('/')}`;
    } else {
      const head = parts.slice(0, 2);
      const tail = collapseDotSegments(parts.slice(2), true);
      normalized = `//${[...head, ...tail].join('/')}`;
    }
  } else if (/^[a-zA-Z]:/.test(slashed)) {
    windowsLike = true;
    const drive = slashed.slice(0, 2);
    const rest = slashed.slice(2);
    const tail = collapseDotSegments(rest.split('/'), true);
    normalized = tail.length ? `${drive}/${tail.join('/')}` : drive;
  } else if (slashed.startsWith('/')) {
    const tail = collapseDotSegments(slashed.split('/'), true);
    normalized = tail.length ? `/${tail.join('/')}` : '/';
  } else {
    const tail = collapseDotSegments(slashed.split('/'), false);
    normalized = tail.join('/') || '.';
  }

  if (!normalized) return '/';
  const caseInsensitive = options?.caseInsensitive ?? (windowsLike || isMacDesktopHost());
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

export type LocalProjectDirectoryRef = {
  id: string;
  name: string;
  path?: string | null;
  workspaceBacked?: boolean;
};

/**
 * Resolve the local project that actually matches `session.directory`.
 * - A session bound to a worktree/project that moved to another checkout never keeps a mismatched project name.
 * - A local session without `projectId` (or with a stale/custom `projectId`) falls back to matching a local project
 *   at the same normalized directory so identical directories never split into separate rail groups (R2).
 * - Remote sessions never match local projects.
 */
export function projectForSessionDirectory<T extends LocalProjectDirectoryRef>(
  session: { projectId?: string | null; directory?: string | null },
  projects: readonly T[],
): T | undefined {
  if (session.projectId?.startsWith('remote:')) return undefined;
  const dirKey = normalizeRailDirectoryKey(session.directory);
  const findByDirectory = (): T | undefined => {
    if (!dirKey) return undefined;
    return projects.find((item) => !item.workspaceBacked && item.path && normalizeRailDirectoryKey(item.path) === dirKey)
      ?? projects.find((item) => item.path && normalizeRailDirectoryKey(item.path) === dirKey);
  };
  if (session.projectId) {
    const byId = projects.find((item) => item.id === session.projectId);
    if (byId) {
      if (!dirKey || !byId.path || normalizeRailDirectoryKey(byId.path) === dirKey) return byId;
      return findByDirectory();
    }
  }
  return findByDirectory();
}

/** Stable archive identity for a remote persistent session so archive state survives SSH re-discovery. */
export function archiveRemoteKey(session: { projectId?: string | null; remoteSessionId?: string | null }): string | null {
  if (!session.projectId?.startsWith('remote:') || !session.remoteSessionId) return null;
  return `remote:${session.remoteSessionId}`;
}

/** True when a session is archived by its current id or its stable remote session key. */
export function isSessionArchived(
  session: { id: string; projectId?: string | null; remoteSessionId?: string | null },
  archivedIds: ReadonlySet<string>,
): boolean {
  if (archivedIds.has(session.id)) return true;
  const remoteKey = archiveRemoteKey(session);
  return remoteKey !== null && archivedIds.has(remoteKey);
}

/** Remap archived session ids across `workbench_restore` (`old_id -> new_id`). */
export function remapArchivedIds(
  current: ReadonlySet<string>,
  restored: Readonly<Record<string, string>>,
): Set<string> {
  let changed = false;
  const next = new Set(current);
  for (const [oldId, newId] of Object.entries(restored)) {
    if (!oldId || !newId || oldId === newId || !next.has(oldId)) continue;
    next.delete(oldId);
    next.add(newId);
    changed = true;
  }
  return changed ? next : new Set(current);
}

/**
 * Losslessly migrate legacy collapsed group keys (`project:<id>`, `remote:<id>`,
 * un-normalized `dir:<path>`) to the unified normalized directory keys used by R2.
 */
export function migrateCollapsedProjectKeys(
  stored: ReadonlySet<string>,
  projects: readonly { id: string; path?: string | null }[],
  remoteProjects: readonly { id: string; targetId: string; path?: string | null }[],
): { keys: Set<string>; changed: boolean } {
  let changed = false;
  const next = new Set<string>();
  for (const key of stored) {
    let mapped = key;
    if (key.startsWith('project:')) {
      const id = key.slice('project:'.length);
      const project = projects.find((item) => item.id === id);
      const dirKey = project?.path ? normalizeRailDirectoryKey(project.path) : '';
      if (dirKey) mapped = `dir:${dirKey}`;
    } else if (key.startsWith('remote:')) {
      const id = key.slice('remote:'.length);
      const project = remoteProjects.find((item) => item.id === id);
      const dirKey = project?.path ? normalizeRailDirectoryKey(project.path, { caseInsensitive: false }) : '';
      if (project && dirKey) mapped = `remote-dir:${project.targetId}:${dirKey}`;
    } else if (key.startsWith('dir:') && key !== 'dir:__other') {
      const dirKey = normalizeRailDirectoryKey(key.slice('dir:'.length));
      if (dirKey) mapped = `dir:${dirKey}`;
    }
    if (mapped !== key) changed = true;
    next.add(mapped);
  }
  if (next.size !== stored.size) changed = true;
  return { keys: next, changed };
}

/**
 * Label standalone directory groups by basename; when two distinct directories share the
 * same basename (e.g. `/work/a/app` and `/work/b/app`), include the immediate parent folder.
 */
export function disambiguateDirectoryLabels(
  directories: string[],
  options?: { caseInsensitive?: boolean },
): Map<string, string> {
  const byKey = new Map<string, string>();
  for (const dir of directories) {
    const key = normalizeRailDirectoryKey(dir, options);
    if (!key || byKey.has(key)) continue;
    const displayNorm = normalizeRailDirectoryKey(dir, { caseInsensitive: false });
    byKey.set(key, displayNorm);
  }
  const baseCounts = new Map<string, number>();
  for (const clean of byKey.values()) {
    const name = baseName(clean).toLowerCase();
    baseCounts.set(name, (baseCounts.get(name) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const [key, clean] of byKey.entries()) {
    const parts = clean.split('/').filter(Boolean);
    const tail = parts[parts.length - 1] ?? clean;
    if ((baseCounts.get(tail.toLowerCase()) ?? 0) > 1 && parts.length >= 2) {
      labels.set(key, `${parts[parts.length - 2]}/${tail}`);
    } else {
      labels.set(key, tail);
    }
  }
  return labels;
}

/**
 * Reorder a subset of session IDs in place within their existing slots in `base`,
 * keeping every other ID's position untouched so dragging inside one project group
 * never hoists that group ahead of earlier groups.
 */
export function reorderSubsetInPlace(base: readonly string[], orderedSubset: readonly string[]): string[] {
  if (!orderedSubset.length) return [...base];
  const subset = [...new Set(orderedSubset)];
  const subsetSet = new Set(subset);
  const seen = new Set<string>();
  const uniqueBase: string[] = [];
  for (const id of base) {
    if (seen.has(id)) continue;
    seen.add(id);
    uniqueBase.push(id);
  }
  let cursor = 0;
  const next = uniqueBase.map((id) => (subsetSet.has(id) ? subset[cursor++] : id));
  while (cursor < subset.length) next.push(subset[cursor++]);
  return next;
}

export type RailGitRootRef = {
  mainCheckout: string;
  repository?: string | null;
  branch?: string | null;
  worktree?: string | null;
  isWorktree?: boolean;
};

/**
 * Look up a resolved Git root for a local directory across slash/case differences.
 */
export function lookupGitRoot<T extends RailGitRootRef>(
  directory: string | null | undefined,
  gitRoots: Readonly<Record<string, T>> | null | undefined,
): T | undefined {
  if (!directory || !gitRoots) return undefined;
  const direct = gitRoots[directory];
  if (direct) return direct;
  const needle = normalizeRailDirectoryKey(directory);
  if (!needle) return undefined;
  for (const [key, value] of Object.entries(gitRoots)) {
    if (normalizeRailDirectoryKey(key) === needle) return value;
  }
  return undefined;
}

/**
 * Resolve the canonical grouping directory & project for a local session, merging linked
 * worktrees (Cliora-managed or external `git worktree`) under their repository's main checkout
 * while keeping distinct same-named repositories strictly isolated (R2).
 */
export function resolveLocalRepoGroup<T extends LocalProjectDirectoryRef>(
  session: { projectId?: string | null; directory?: string | null },
  projects: readonly T[],
  gitRoots: Readonly<Record<string, RailGitRootRef>> | null | undefined,
): {
  canonicalDir: string;
  groupDirKey: string;
  project: T | undefined;
  isWorktree: boolean;
  branch: string | null;
} {
  const rawDir = (session.directory ?? '').trim();
  const root = lookupGitRoot(rawDir, gitRoots);
  const mainCheckout = root?.mainCheckout?.trim() || '';
  const canonicalDir = mainCheckout || rawDir;
  const dirKey = normalizeRailDirectoryKey(rawDir);
  const mainKey = normalizeRailDirectoryKey(canonicalDir);
  const isWorktree = Boolean(
    root && (root.isWorktree || (dirKey && mainKey && dirKey !== mainKey) || !!root.worktree),
  );
  // Prefer matching the project of the canonical main checkout so linked worktrees inherit
  // the parent repository's project name and group identity.
  const project = canonicalDir
    ? (projectForSessionDirectory({ projectId: session.projectId, directory: canonicalDir }, projects)
      ?? projectForSessionDirectory(session, projects))
    : projectForSessionDirectory(session, projects);
  const effectiveDir = canonicalDir || project?.path || '';
  return {
    canonicalDir: effectiveDir,
    groupDirKey: normalizeRailDirectoryKey(effectiveDir),
    project,
    isWorktree,
    branch: root?.branch ?? null,
  };
}
