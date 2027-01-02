import type { AcpAttachment, AcpDraftAttachment, AcpAvailableCommand, AcpConfigOption, AcpElicitationField, AcpElicitationSchema, AcpSessionConfig, AcpSessionSnapshot } from '../../../types/acp';
import { terminalText, visibleControls } from './acpView.ts';
import { redactContextText, terminalContextText, truncateUtf8Text } from '../../../lib/contextText.ts';
export { truncateUtf8Text } from '../../../lib/contextText.ts';

/** Bounded context attachment sizes for `@` Git Diff and Terminal mentions (ADR-8). */
export const ACP_CONTEXT_GIT_DIFF_MAX_BYTES = 32 * 1024;
export const ACP_CONTEXT_TERMINAL_MAX_BYTES = 16 * 1024;

/** The host's own image limits (ADR-7); checked here first so the person learns
 *  why before anything is sent, and checked again by the host. */
export const ACP_IMAGE_LIMIT = 8;
export const ACP_IMAGE_BYTES = 5 * 1024 * 1024;
export const ACP_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp)$/i;

/** One attachment waiting in the composer's tray. Image bytes stay here until the
 *  prompt is sent; the snapshot only ever holds labels. */
export type ComposerAttachment =
  /** `source`: the dropped file's path, so the same drop is not read twice.
   *  `index`: 1-based unique number assigned when attached, used for `[图片 N]` / `[Image N]` inline references (R9).
   *  `dataUrl`: the picture's data URL, built once when it was attached, so a render
   *  never rebuilds megabytes of base64 on every keystroke. */
  | { id: string; type: 'image'; name: string; mimeType: string; dataBase64: string; size: number; source?: string; index?: number; dataUrl?: string }
  /** `index`: 1-based unique number assigned when attached, used for `[文件 N]` / `[File N]` inline references.
   *  `missing`: a file a restored draft kept whose path no longer exists; it is shown as
   *  no longer available and is not sent. */
  | { id: string; type: 'file'; name: string; path: string; index?: number; fromMention?: boolean; missing?: boolean }
  /** Bounded text context block attached via `@` (Git Diff or Terminal output, ADR-8).
   *  Serialized ahead of the prompt text on send; never passed as a binary/file `AcpAttachment`. */
  | { id: string; type: 'context'; kind: 'git_diff' | 'terminal'; name: string; label: string; content: string; truncated: boolean; sourceId?: string };

export function attachmentPayload(items: ComposerAttachment[]): AcpAttachment[] {
  return items.flatMap<AcpAttachment>((item) => {
    if (item.type === 'image') return [{ type: 'image', mimeType: item.mimeType, dataBase64: item.dataBase64 }];
    if (item.type === 'file') return [{ type: 'file', path: item.path }];
    return [];
  });
}

/** What of the tray a draft keeps across a restart (ADR-6): pictures with their bytes
 *  and files by path. Context chips and pasted text blocks are not kept here: a block
 *  is saved expanded with the draft's text. */
export function draftAttachmentsOf(items: readonly ComposerAttachment[]): AcpDraftAttachment[] {
  return items.flatMap<AcpDraftAttachment>((item) => {
    if (item.type === 'image') {
      return [{
        type: 'image', name: item.name, mimeType: item.mimeType, dataBase64: item.dataBase64, size: item.size,
        ...(item.index != null ? { index: item.index } : {}),
        ...(item.source ? { source: item.source } : {}),
      }];
    }
    if (item.type === 'file') {
      return [{
        type: 'file',
        name: item.name,
        path: item.path,
        ...(item.index != null ? { index: item.index } : {}),
        ...(item.fromMention ? { fromMention: true } : {}),
      }];
    }
    return [];
  });
}

/** A restored draft's attachments back in the tray; a file the host found missing keeps
 *  its chip, marked, so the person sees it and can remove it. */
export function composerAttachmentsFromDraft(saved: readonly AcpDraftAttachment[], nextId: () => string): ComposerAttachment[] {
  const usedFileIndices = new Set<number>();
  for (const item of saved) {
    if (item.type === 'file' && typeof item.index === 'number' && Number.isInteger(item.index) && item.index > 0) {
      usedFileIndices.add(item.index);
    }
  }
  let nextFile = 1;
  return saved.flatMap<ComposerAttachment>((item) => {
    if (item.type === 'image') {
      if (!item.dataBase64) return [];
      return [{
        id: nextId(), type: 'image', name: item.name, mimeType: item.mimeType, dataBase64: item.dataBase64, size: item.size,
        ...(item.index != null ? { index: item.index } : {}),
        ...(item.source ? { source: item.source } : {}),
        dataUrl: `data:${item.mimeType};base64,${item.dataBase64}`,
      }];
    }
    if (item.type === 'file' && item.path) {
      let fileIndex = typeof item.index === 'number' && Number.isInteger(item.index) && item.index > 0 ? item.index : 0;
      if (!fileIndex) {
        while (usedFileIndices.has(nextFile)) nextFile += 1;
        fileIndex = nextFile;
        usedFileIndices.add(fileIndex);
        nextFile += 1;
      }
      return [{
        id: nextId(), type: 'file', name: item.name || item.path, path: item.path,
        index: fileIndex,
        ...(item.fromMention ? { fromMention: true } : {}),
        ...(item.missing ? { missing: true } : {}),
      }];
    }
    return [];
  });
}


/** Formats terminal output for an `@` terminal context chip: strips ANSI CSI codes and bounds to 16 KiB. */
export function formatTerminalContextContent(
  terminal: {
    command: string;
    cwd?: string;
    output: string;
    truncated?: boolean;
    exitStatus?: { exitCode: number | null; signal: string | null } | null;
  },
  maxBytes = ACP_CONTEXT_TERMINAL_MAX_BYTES,
): { content: string; truncated: boolean } {
  const headerParts = [`$ ${visibleControls(terminal.command || 'terminal')}`];
  if (terminal.exitStatus) {
    if (terminal.exitStatus.exitCode != null) headerParts.push(`[exit ${terminal.exitStatus.exitCode}]`);
    else if (terminal.exitStatus.signal) headerParts.push(`[signal ${terminal.exitStatus.signal}]`);
  }
  const cleaned = redactContextText(terminalContextText(terminal.output || '')).trimEnd();
  const header = truncateUtf8Text(redactContextText(headerParts.join(' ')), maxBytes);
  const room = maxBytes - header.byteLength - 1;
  const tail = truncateUtf8Text(cleaned, room, true);
  return {
    content: tail.content ? header.content + '\n' + tail.content : header.content,
    truncated: header.truncated || tail.truncated || Boolean(terminal.truncated),
  };
}

/** Formats Git worktree summary or single-file diff text for an `@` Git context chip (bounded to 32 KiB). */
export function formatGitDiffContextContent(
  input: {
    branch?: string | null;
    files?: readonly { path: string; status: string; staged?: boolean; unstaged?: boolean; additions?: number | null; deletions?: number | null }[];
    path?: string;
    change?: string;
    oldText?: string | null;
    newText?: string;
    isBinary?: boolean;
    diffText?: string;
    truncated?: boolean;
  },
  maxBytes = ACP_CONTEXT_GIT_DIFF_MAX_BYTES,
): { content: string; truncated: boolean } {
  const lines: string[] = [];
  if (input.diffText != null) {
    lines.push(visibleControls(input.diffText));
  } else if (input.path) {
    lines.push(`File: ${visibleControls(input.path)} (${input.change ?? 'modify'})`);
    if (input.isBinary) {
      lines.push('[binary file omitted]');
    } else {
      if (input.oldText != null) {
        lines.push('--- HEAD', visibleControls(input.oldText));
      }
      if (input.newText != null) {
        lines.push('+++ WORKTREE', visibleControls(input.newText));
      }
    }
  } else {
    if (input.branch) lines.push(`Branch: ${visibleControls(input.branch)}`);
    for (const file of input.files ?? []) {
      const counts = file.additions != null || file.deletions != null
        ? ` (+${file.additions ?? 0}/-${file.deletions ?? 0})`
        : '';
      const flags = [file.staged ? 'staged' : '', file.unstaged ? 'unstaged' : ''].filter(Boolean).join(',');
      lines.push(`- [${file.status}${flags ? `:${flags}` : ''}] ${visibleControls(file.path)}${counts}`);
    }
  }
  const combined = lines.join('\n').trim();
  const bounded = truncateUtf8Text(redactContextText(combined), maxBytes);
  return {
    content: bounded.content,
    truncated: bounded.truncated || Boolean(input.truncated),
  };
}

/**
 * Prepends any attached `context` chips (Git Diff / Terminal output) as clearly
 * delimited blocks ahead of the user prompt text. Returns `text` unchanged when
 * no context attachments are present.
 */
export function composePromptWithContexts(
  text: string,
  attachments: readonly ComposerAttachment[],
  options: { zh?: boolean } = {},
): string {
  const contexts = attachments.filter(
    (item): item is Extract<ComposerAttachment, { type: 'context' }> => item.type === 'context',
  );
  if (!contexts.length) return text;
  const zh = Boolean(options.zh);
  const blocks = contexts.map((item) => {
    const kindLabel = item.kind === 'git_diff'
      ? (zh ? 'Git 变更' : 'Git Diff')
      : (zh ? '终端输出' : 'Terminal Output');
    const note = item.truncated
      ? (zh ? '\n[注：上下文内容超出长度上限，已截断]' : '\n[Note: context truncated to size limit]')
      : '';
    return `[Context: ${kindLabel} — ${item.label}]\n\`\`\`text\n${item.content}\n\`\`\`${note}`;
  });
  const body = text.trim();
  return body ? `${blocks.join('\n\n')}\n\n${body}` : blocks.join('\n\n');
}

/** The picture's data URL: the one built when it was attached, or one built now. */
export function imageDataUrl(item: { mimeType: string; dataBase64: string; dataUrl?: string }): string {
  return item.dataUrl ?? `data:${item.mimeType};base64,${item.dataBase64}`;
}

/** The attachment with its data URL built once, so a render never builds it again. */
export function withImageDataUrl(item: Extract<ComposerAttachment, { type: 'image' }>): Extract<ComposerAttachment, { type: 'image' }> {
  if (item.dataUrl) return item;
  return { ...item, dataUrl: `data:${item.mimeType};base64,${item.dataBase64}` };
}

export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.test(path);
}

export function baseName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Whether the draft may be inside a `/` command or `@` mention context that
 *  depends on the live caret position. Plain prose skips caret state updates. */
export function hasCompletionTrigger(draft: string): boolean {
  return draft.length > 0 && (draft.charCodeAt(0) === 47 || draft.includes('@'));
}

/** Returns the live caret offset only when it sits inside an active `/` command or
 *  `@` mention token; otherwise returns `-1` so React state stays at an inert
 *  sentinel during plain typing/IME and never retains a stale completion offset. */
export function activeCompletionCaret(draft: string, caret: number): number {
  if (!hasCompletionTrigger(draft) || caret <= 0) return -1;
  const clamped = Math.min(caret, draft.length);
  return slashQuery(draft, clamped) !== null || mentionQuery(draft, clamped) !== null ? clamped : -1;
}

/** The `/command` being typed: only at the very start of the draft, before the
 *  first blank, with the caret inside it. */
export function slashQuery(draft: string, caret: number): string | null {
  if (!draft || caret < 1 || draft.charCodeAt(0) !== 47) return null;
  const head = draft.slice(0, caret);
  if (/\s/.test(head)) return null;
  return head.slice(1);
}

/** Declared commands that match what was typed after `/`: name prefixes first,
 *  then names and descriptions that contain it. */
export function matchCommands(commands: AcpAvailableCommand[], query: string): AcpAvailableCommand[] {
  const needle = query.toLowerCase();
  if (!needle) return commands.slice(0, 50);
  const prefix: AcpAvailableCommand[] = [];
  const inside: AcpAvailableCommand[] = [];
  for (const command of commands) {
    const name = command.name.toLowerCase();
    if (name.startsWith(needle)) prefix.push(command);
    else if (name.includes(needle) || command.description.toLowerCase().includes(needle)) inside.push(command);
  }
  return [...prefix, ...inside].slice(0, 50);
}

/** A bare mention ends at whitespace. A quoted path may contain blanks or another @. */
export function mentionQuery(draft: string, caret: number): { start: number; query: string } | null {
  if (!draft || caret <= 0 || !draft.includes('@')) return null;
  const end = Math.min(caret, draft.length);
  const at = draft.lastIndexOf('@', end - 1);
  if (at < 0) return null;
  const head = draft.slice(0, end);
  const quote = head.lastIndexOf('@"');
  if (quote >= 0 && (quote === 0 || /\s/.test(head[quote - 1]))) {
    const path = head.slice(quote + 2);
    if (!/["\r\n]/.test(path)) return { start: quote, query: path };
  }
  if (at > 0 && !/\s/.test(head[at - 1])) return null;
  const query = head.slice(at + 1);
  return /[\s"]/.test(query) ? null : { start: at, query };
}

/** Buttons open a token without treating the rest of a sentence as part of the query. */
export function startComposerPicker(draft: string, at: number, prefix: '/' | '@') {
  const caret = Math.max(0, Math.min(draft.length, at));
  if (prefix === '/') {
    if (draft.startsWith('/')) {
      const end = draft.search(/\s/);
      return { text: draft, caret: end < 0 ? draft.length : end };
    }
    return { text: draft ? `/ ${draft}` : '/', caret: 1 };
  }
  if (mentionQuery(draft, caret)) return { text: draft, caret };
  const before = draft.slice(0, caret);
  const after = draft.slice(caret);
  const left = /\S$/.test(before) ? `${before} @` : `${before}@`;
  return { text: left + (/^\S/.test(after) ? ' ' : '') + after, caret: left.length };
}

function mentionTail(draft: string, start: number, caret: number): string {
  const tail = draft.slice(caret);
  return draft.startsWith('@"', start) ? tail.replace(/^[^"\r\n]*"/, '') : tail.replace(/^\S*/, '');
}

function mentionPath(path: string): string {
  return /[\s@]/.test(path) ? `"${path}"` : path;
}

/** Keep the caret inside the token while walking a folder, even in the middle of the draft. */
export function enterMentionDirectory(draft: string, start: number, caret: number, path: string) {
  const token = `@${mentionPath(path)}`;
  const text = draft.slice(0, start) + token + mentionTail(draft, start, caret);
  return { text, caret: start + token.length - (token.endsWith('"') ? 1 : 0) };
}

/** Replace the `@query` at `start` with `@path `. */
export function insertMention(draft: string, start: number, caret: number, path: string): { text: string; caret: number } {
  const before = draft.slice(0, start);
  const after = mentionTail(draft, start, caret);
  const inserted = `@${mentionPath(path)} `;
  return { text: before + inserted + after.replace(/^ /, ''), caret: before.length + inserted.length };
}

/** Removes the active `@query` token (used when attaching a context chip or inserting a prompt). */
export function removeMentionToken(draft: string, start: number, caret: number): { text: string; caret: number } {
  const before = draft.slice(0, start);
  const after = mentionTail(draft, start, caret);
  if (before.endsWith(' ') && after.startsWith(' ')) {
    return { text: `${before}${after.slice(1)}`, caret: before.length };
  }
  return { text: `${before}${after}`, caret: before.length };
}

/** Earlier prompts for the up and down keys, oldest first, without repeats in a row. */
export function promptHistory(timelineUserTexts: string[], sent: string[]): string[] {
  const entries: string[] = [];
  for (const text of [...timelineUserTexts, ...sent.filter((item) => !timelineUserTexts.includes(item))]) {
    const value = text.trim();
    if (value && entries[entries.length - 1] !== value) entries.push(value);
  }
  return entries.slice(-100);
}

/** One setting a selector shows: the mode, a legacy model list, or a declared option. */
export type AcpSetting = {
  key: string;
  /** What acp_set_mode or acp_set_config addresses. */
  target: { kind: 'mode' } | { kind: 'config'; configId: string };
  name: string;
  description: string | null;
  category: string | null;
  type: 'select' | 'boolean';
  value: string | boolean;
  options: Array<{ value: string; name: string; description: string | null; group: string | null }>;
};

const CATEGORY_ORDER = ['mode', 'model', 'thought_level'];

function categoryRank(category: string | null): number {
  const index = category ? CATEGORY_ORDER.indexOf(category) : -1;
  return index < 0 ? CATEGORY_ORDER.length : index;
}

/** The localized names of the categories the protocol defines. */
export type AcpSettingLabels = { mode: string; model: string; thought: string };

function categoryName(category: string | null, labels: AcpSettingLabels): string | null {
  switch (category) {
    case 'mode': return labels.mode;
    case 'model': return labels.model;
    case 'thought_level': return labels.thought;
    default: return null;
  }
}

/**
 * The selectors the agent declared, in a stable order: the mode, then the model, then
 * thought level, then everything else. An agent that declares configuration options
 * gets selectors for those alone: ACP v1 has a client that supports them use them
 * instead of the session modes and the legacy model list, which an agent may still
 * send for older clients and which would repeat the same choice. Without options, the
 * modes and the legacy models are shown. A category the protocol names reads with its
 * own localized name; any other keeps the agent's. A setting the agent did not declare
 * has no selector.
 */
export function acpSettings(config: AcpSessionConfig | null | undefined, legacyModelId: string, labels: AcpSettingLabels): AcpSetting[] {
  if (!config) return [];
  const settings: AcpSetting[] = [];
  const options = (config.options ?? []).filter((option: AcpConfigOption) => option.type === 'boolean' || option.options.length > 0);
  if (options.length > 0) {
    for (const option of options) {
      settings.push({
        key: `config:${option.id}`, target: { kind: 'config', configId: option.id }, name: categoryName(option.category, labels) ?? (option.name || option.id),
        description: option.description, category: option.category, type: option.type, value: option.currentValue, options: option.options,
      });
    }
    return ordered(settings);
  }
  const modes = config.modes;
  if (modes && modes.availableModes.length > 0) {
    settings.push({
      key: 'mode', target: { kind: 'mode' }, name: labels.mode, description: null, category: 'mode', type: 'select', value: modes.currentModeId,
      options: modes.availableModes.map((mode) => ({ value: mode.id, name: mode.name || mode.id, description: mode.description, group: null })),
    });
  }
  const models = config.models;
  if (models && models.availableModels.length > 0) {
    settings.push({
      key: `config:${legacyModelId}`, target: { kind: 'config', configId: legacyModelId }, name: labels.model, description: null, category: 'model', type: 'select', value: models.currentModelId,
      options: models.availableModels.map((model) => ({ value: model.modelId, name: model.name || model.modelId, description: model.description, group: null })),
    });
  }
  return ordered(settings);
}

function ordered(settings: AcpSetting[]): AcpSetting[] {
  return settings
    .map((setting, index) => ({ setting, index }))
    .sort((a, b) => categoryRank(a.setting.category) - categoryRank(b.setting.category) || a.index - b.index)
    .map((entry) => entry.setting);
}

/** Shared by the empty conversation, the input and its context menu. */
export type ComposerCapabilities = { commands: boolean; files: boolean; image: boolean };

export function composerCapabilities(snapshot: Pick<AcpSessionSnapshot, 'commands' | 'services' | 'projectId' | 'agent'>): ComposerCapabilities {
  return {
    commands: (snapshot.commands?.length ?? 0) > 0,
    files: snapshot.services?.files ?? !snapshot.projectId?.startsWith('remote:'),
    image: !!snapshot.agent?.promptCapabilities?.image,
  };
}

/**
 * The input description names only what this agent and this session offer, so a
 * `/` is mentioned only with declared commands, `@` only where files can be looked up,
 * and pictures only when the agent accepts images.
 */
export function composerPlaceholder(capabilities: ComposerCapabilities, labels: {
  base: string; command: string; file: string; image: string;
  /** Between the base and the hints, and between hints. */
  lead: string; separator: string;
}): string {
  const hints: string[] = [];
  if (capabilities.commands) hints.push(labels.command);
  if (capabilities.files) hints.push(labels.file);
  if (capabilities.image) hints.push(labels.image);
  return hints.length ? `${labels.base}${labels.lead}${hints.join(labels.separator)}` : labels.base;
}

/** The value shown for a select: the declared choice's name, else the raw value. */
export function settingLabel(setting: AcpSetting, value: string | boolean): string {
  if (setting.type === 'boolean') return String(value);
  return setting.options.find((option) => option.value === value)?.name ?? String(value);
}

/* ---------- Selector listbox (R19) ---------- */

/** One character-level match of a filter inside a label, for the highlight. */
export type MatchRun = { text: string; hit: boolean };

/**
 * Fuzzy match of a filter inside a label: every filter character must appear in
 * order. A hit that starts a word (after `/`, `.`, `-`, `_` or a blank), a run of
 * adjacent hits and a hit at the end of the label (the model or version) score
 * higher, so `4.5` and `opus` both find the model they name. Null when the filter's
 * characters are not all there, or when the filter is empty (callers treat that as
 * "everything matches").
 */
export function fuzzyMatch(text: string, filter: string): { score: number; runs: MatchRun[] } | null {
  const needle = filter.trim().toLowerCase();
  if (!needle) return { score: 0, runs: [{ text, hit: false }] };
  const lower = text.toLowerCase();
  const hits = new Array<boolean>(text.length).fill(false);
  let at = -1;
  let score = 0;
  let previous = -2;
  for (const char of needle) {
    if (/\s/.test(char)) continue;
    const found = lower.indexOf(char, at + 1);
    if (found < 0) return null;
    hits[found] = true;
    const boundary = found === 0 || /[/.\-_\s]/.test(lower[found - 1] ?? '');
    score += boundary ? 4 : 1;
    if (found === previous + 1) score += 2;
    if (found === lower.length - 1) score += 2;
    score -= Math.min(found - at - 1, 24) * 0.05;
    previous = found;
    at = found;
  }
  return { score, runs: runsOf(text, hits) };
}

function runsOf(text: string, hits: readonly boolean[]): MatchRun[] {
  const runs: MatchRun[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const last = runs[runs.length - 1];
    if (last && last.hit === hits[index]) last.text += text[index];
    else runs.push({ text: text[index], hit: hits[index] });
  }
  return runs;
}

/** The shortest unique tail of each name, in the order given: what a selector must
 *  keep when its width only fits a part, so Opus 4.5 and Opus 5.5 stay distinguishable
 *  instead of both reading as a truncated common prefix. At least the last two words are
 *  kept, so a bare version ("4.5") or a bare "One" never stands alone. */
export function distinguishingLabels(names: readonly string[]): string[] {
  // One name needs no tail: there is nothing to tell it apart from.
  if (names.length < 2) return names.map((name) => name.trim());
  const tokens = names.map((name) => name.trim().split(/\s+/).filter(Boolean));
  return names.map((name, index) => {
    const own = tokens[index];
    if (!own.length) return name;
    let length = Math.min(2, own.length);
    for (; length < own.length; length += 1) {
      const tail = own.slice(own.length - length).join(' ').toLowerCase();
      const unique = tokens.every((other, otherIndex) => otherIndex === index || other.slice(other.length - length).join(' ').toLowerCase() !== tail);
      if (unique) break;
    }
    return own.slice(own.length - length).join(' ');
  });
}

export type SettingRow = {
  /** An option, or a group heading (never selectable). */
  kind: 'option' | 'group';
  /** The option value, or the group's own key. */
  value: string;
  label: string;
  description: string | null;
  group: string | null;
  current: boolean;
  runs: MatchRun[];
};

/**
 * The rows of one selector's open list: option rows in declared order, with a group
 * heading whenever the group changes, kept to those matching the typed filter. An
 * option's description is searched too, and an ungrouped option gets no heading. A
 * filter ranks the matches inside each group and keeps the groups in their declared
 * order, so a heading is emitted once and never leaves an empty group behind.
 */
export function settingRows(setting: AcpSetting, value: string | boolean, filter: string): SettingRow[] {
  const query = filter.trim();
  const groupIndex = new Map<string, number>();
  const matched = setting.options.flatMap((option, position) => {
    const name = fuzzyMatch(option.name, query);
    if (name) {
      if (option.group && !groupIndex.has(option.group)) groupIndex.set(option.group, position);
      return [{ option, score: name.score + 1, runs: name.runs, position }];
    }
    if (query && option.description && fuzzyMatch(option.description, query)) {
      if (option.group && !groupIndex.has(option.group)) groupIndex.set(option.group, position);
      return [{ option, score: 0, runs: [{ text: option.name, hit: false }], position }];
    }
    return [];
  });
  const ordered = query
    ? [...matched].sort((a, b) => (a.option.group ? groupIndex.get(a.option.group)! : a.position)
      - (b.option.group ? groupIndex.get(b.option.group)! : b.position) || b.score - a.score)
    : matched;
  const rows: SettingRow[] = [];
  let group: string | null = null;
  for (const { option, runs } of ordered) {
    if (option.group !== group) {
      group = option.group;
      if (group) rows.push({ kind: 'group', value: `group:${group}`, label: group, description: null, group, current: false, runs: [{ text: group, hit: false }] });
    }
    rows.push({ kind: 'option', value: option.value, label: option.name, description: option.description, group: option.group, current: option.value === value, runs });
  }
  return rows;
}

/** The rows a keyboard may land on: headings are skipped. */
export function selectableRows(rows: readonly SettingRow[]): number[] {
  const indexes: number[] = [];
  rows.forEach((row, index) => { if (row.kind === 'option') indexes.push(index); });
  return indexes;
}

/** Where a first-letter press moves to: the next option whose name starts with it,
 *  wrapping at the end. -1 when no option does. */
export function typeaheadRow(rows: readonly SettingRow[], from: number, letter: string): number {
  const needle = letter.toLowerCase();
  if (!needle) return -1;
  const options = selectableRows(rows);
  if (!options.length) return -1;
  const start = options.indexOf(from);
  const order = start < 0 ? options : [...options.slice(start + 1), ...options.slice(0, start + 1)];
  for (const index of order) if (rows[index].label.toLowerCase().startsWith(needle)) return index;
  return -1;
}

/**
 * Where an open list goes and how tall it may become: below its button when that
 * fits, otherwise above it (near the bottom of the window it flips), and the height
 * is limited to the room it has, so it never leaves the window and never covers more
 * than the space between the button and the window edge.
 */
export function listboxPlacement(input: {
  anchor: { top: number; bottom: number; left: number };
  /** The list's preferred width and its full height, before limiting. */
  popup: { width: number; height: number };
  viewport: { width: number; height: number };
  /** Space kept between the list and its button, and between it and the window edge. */
  gap?: number;
  margin?: number;
  /** The least height a list may be squeezed to; below this it flips instead. */
  minHeight?: number;
  /** An action above the draft may need to leave the input below it uncovered. */
  preferAbove?: boolean;
}): { top: number; left: number; placement: 'below' | 'above'; maxHeight: number; width: number } {
  const gap = input.gap ?? 4;
  const margin = input.margin ?? 8;
  const minHeight = input.minHeight ?? 120;
  const viewportWidth = Math.max(0, input.viewport.width);
  const viewportHeight = Math.max(0, input.viewport.height);
  const width = Math.min(input.popup.width, Math.max(0, viewportWidth - margin * 2));
  const left = Math.min(Math.max(margin, input.anchor.left), Math.max(margin, viewportWidth - width - margin));
  const below = viewportHeight - input.anchor.bottom - gap - margin;
  const above = input.anchor.top - gap - margin;
  const fitsBelow = above < minHeight || (!input.preferAbove && (input.popup.height <= below || below >= above));
  const room = Math.max(minHeight, fitsBelow ? below : above);
  const maxHeight = Math.min(input.popup.height, room);
  const top = fitsBelow ? input.anchor.bottom + gap : Math.max(margin, input.anchor.top - gap - maxHeight);
  return { top, left, placement: fitsBelow ? 'below' : 'above', maxHeight, width };
}

/** The setting's value as its button shows it: the distinguishing tail of the
 *  declared names, so a narrow button still tells two similar models apart. */
export function settingTriggerLabel(setting: AcpSetting, value: string | boolean): string {
  if (setting.type === 'boolean') return String(value);
  const index = setting.options.findIndex((option) => option.value === value);
  if (index < 0) return String(value);
  return distinguishingLabels(setting.options.map((option) => option.name))[index] || setting.options[index].name;
}

/* ---------- Capability-driven ACP config tiering & generic labels (R8) ---------- */

const PRIMARY_SETTING_CATEGORIES: ReadonlySet<string> = new Set(CATEGORY_ORDER);

const GENERIC_SETTING_VALUES: ReadonlySet<string> = new Set([
  'off', 'on', 'default', 'auto', 'none', 'true', 'false',
  'yes', 'no', 'enabled', 'disabled', 'enable', 'disable',
  '关闭', '开启', '开', '关', '默认', '自动', '无', '是', '否', '启用', '禁用',
]);

const GENERIC_INACTIVE_VALUES: ReadonlySet<string> = new Set([
  'off', 'default', 'auto', 'none', 'false', 'no', 'disabled', 'disable',
  '关闭', '关', '默认', '自动', '无', '否', '禁用',
]);

const GENERIC_ACTIVE_VALUES: ReadonlySet<string> = new Set([
  'on', 'true', 'yes', 'enabled', 'enable',
  '开启', '开', '是', '启用',
]);

/** The folded settings trigger's summary on a narrow composer (D10): the first two
 *  selectors' values, each marked when it is the thought level, so the thought level
 *  keeps the sparkle it reads with inline instead of turning into a generic sliders icon. */
export function compactSettingsSummary(
  settings: readonly AcpSetting[],
  valueOf: (setting: AcpSetting) => string | boolean,
): { parts: Array<{ key: string; text: string; thought: boolean }>; thoughtLead: boolean } {
  const parts = settings
    .filter((setting) => setting.type === 'select')
    .slice(0, 2)
    .map((setting) => ({ key: setting.key, text: settingTriggerLabel(setting, valueOf(setting)), thought: setting.category === 'thought_level' }))
    .filter((part) => !!part.text);
  return { parts, thoughtLead: parts.length > 0 && parts[0].thought };
}

/** Whether a config option belongs to a protocol primary category (`mode`, `model`, `thought_level`). */
export function isPrimarySettingCategory(category: string | null): boolean {
  return !!category && PRIMARY_SETTING_CATEGORIES.has(category);
}

/** Whether a select option's display text is non-self-explanatory (e.g. Off / On / Default / Auto). */
export function isGenericSettingValue(label: string): boolean {
  return GENERIC_SETTING_VALUES.has(label.trim().toLowerCase());
}

/** Whether a select option acts like a binary on/off switch (2 generic toggle choices). */
export function isBinarySwitchSetting(setting: AcpSetting): boolean {
  if (setting.type === 'boolean') return true;
  if (setting.options.length !== 2) return false;
  return setting.options.every((option) => isGenericSettingValue(option.name) || isGenericSettingValue(option.value));
}

/**
 * Resolves a boolean or 2-option On/Off select into direct switch metadata so the
 * custom-options popover can toggle it in one click without a nested dropdown.
 */
export function binarySwitchInfo(
  setting: AcpSetting,
  value: string | boolean = setting.value,
): { checked: boolean; offValue: string | boolean; onValue: string | boolean; currentLabel: string | null } | null {
  if (setting.type === 'boolean') {
    return { checked: value === true, offValue: false, onValue: true, currentLabel: null };
  }
  if (setting.options.length !== 2) return null;
  const isInactive = (option: AcpSetting['options'][number]) =>
    GENERIC_INACTIVE_VALUES.has(option.name.trim().toLowerCase()) || GENERIC_INACTIVE_VALUES.has(option.value.trim().toLowerCase());
  const isActive = (option: AcpSetting['options'][number]) =>
    GENERIC_ACTIVE_VALUES.has(option.name.trim().toLowerCase()) || GENERIC_ACTIVE_VALUES.has(option.value.trim().toLowerCase());
  const [first, second] = setting.options;
  const offOption = isInactive(first) && isActive(second) ? first : isInactive(second) && isActive(first) ? second : null;
  const onOption = offOption === first ? second : offOption === second ? first : null;
  if (!offOption || !onOption) return null;
  const checked = String(value) === onOption.value;
  return {
    checked,
    offValue: offOption.value,
    onValue: onOption.value,
    currentLabel: checked ? onOption.name : offOption.name,
  };
}

/** Direct control presentation for a custom (non-primary) ACP option inside the popover panel. */
export type CustomSettingControlKind = 'switch' | 'segment' | 'cards' | 'listbox';

export function customSettingControlKind(setting: AcpSetting): CustomSettingControlKind {
  if (binarySwitchInfo(setting) !== null) return 'switch';
  if (setting.type === 'select' && setting.options.length >= 2 && setting.options.length <= 4) {
    const hasDescriptions = setting.options.some((option) => !!option.description?.trim());
    const allShort = setting.options.every((option) => option.name.trim().length <= 16);
    return !hasDescriptions && allShort ? 'segment' : 'cards';
  }
  return 'listbox';
}

/**
 * Inline trigger text for a setting pill: prefixes `setting.name` whenever the value label
 * is generic (Off/On/Default/Auto/None/True/False) or the select is a binary switch,
 * eliminating ambiguous unlabeled `Off v` pills (R8).
 */
export function settingInlineLabel(setting: AcpSetting, value: string | boolean): { text: string; includesName: boolean } {
  const label = settingTriggerLabel(setting, value);
  if (setting.type === 'select' && (isGenericSettingValue(label) || isBinarySwitchSetting(setting))) {
    const name = setting.name.trim();
    if (name && !label.toLowerCase().includes(name.toLowerCase())) {
      return { text: `${name}: ${label}`, includesName: true };
    }
  }
  return { text: label, includesName: false };
}

/** How many primary settings may render inline for a given composer width (R5, R8). */
export function inlineSettingBudget(containerWidth: number | null | undefined, compact = false): number {
  if (compact) return 0;
  if (containerWidth == null || !Number.isFinite(containerWidth)) return 3;
  if (containerWidth < 400) return 0;
  if (containerWidth < 520) return 1;
  if (containerWidth < 640) return 2;
  return 3;
}

/** Minimum comfortable inline pill width so primary mode/model/thought selectors stay directly clickable at desktop widths. */
export const INLINE_PILL_WIDTH = 96;
/** Reserved width for the compact `⋯` overflow trigger + gap when extra settings fold. */
export const MORE_BUTTON_WIDTH = 44;
/** Hysteresis deadband (px) so tiny width jitter near a boundary never flips inline pill count (R12). */
export const INLINE_BUDGET_HYSTERESIS = 20;

/**
 * Computes how many settings can comfortably render inline inside `availableWidth`,
 * applying hysteresis against `previousBudget` (expanding requires `hysteresis` px
 * more room than collapsing) so critical-width streaming or telemetry updates never
 * oscillate settings pills (R12).
 */
export function fittedInlineBudget(
  settings: readonly AcpSetting[],
  baseBudget: number,
  availableWidth: number | null | undefined,
  previousBudget?: number | null,
  hysteresis = INLINE_BUDGET_HYSTERESIS,
): number {
  const maxBudget = Math.max(0, Math.floor(baseBudget));
  if (maxBudget <= 0 || availableWidth == null || !Number.isFinite(availableWidth)) return maxBudget;
  const width = Math.max(0, availableWidth);
  const deadband = Math.max(0, hysteresis);
  const prev = previousBudget != null && Number.isFinite(previousBudget)
    ? Math.max(0, Math.floor(previousBudget))
    : null;

  const primaryCount = settings.filter((setting) => isPrimarySettingCategory(setting.category)).length;
  const secondaryCount = settings.length - primaryCount;
  const noOverflow = primaryCount > 0
    ? (secondaryCount === 0 && primaryCount <= maxBudget)
    : (secondaryCount <= Math.min(maxBudget, 2));

  if (noOverflow) {
    const allInlineThreshold = settings.length * INLINE_PILL_WIDTH;
    // Only apply expand hysteresis when the previous layout actually hid at least one setting.
    const expandAllThreshold = prev != null && prev < settings.length
      ? allInlineThreshold + deadband
      : allInlineThreshold;
    if (width >= expandAllThreshold) {
      return maxBudget;
    }
  }

  const overflowCap = noOverflow ? Math.min(maxBudget, Math.max(0, settings.length - 1)) : maxBudget;
  for (let k = overflowCap; k >= 1; k -= 1) {
    const collapseThreshold = k * INLINE_PILL_WIDTH + MORE_BUTTON_WIDTH;
    const threshold = prev != null && k > prev ? collapseThreshold + deadband : collapseThreshold;
    if (width >= threshold) {
      return k;
    }
  }
  return 0;
}

/** Minimum free row slack (px) required to keep the live tok/s figure inline beside controls. */
export const RATE_HIDE_ROOM = 76;
/** Hysteresis deadband (px) before a collapsed rate indicator expands back to inline tok/s (R12). */
export const RATE_HYSTERESIS = 16;
export const RATE_SHOW_ROOM = RATE_HIDE_ROOM + RATE_HYSTERESIS;

/**
 * Hysteresis gate for showing the live `tok/s` figure inline vs compact pulse dot.
 * Once hidden (`previous === false`), expanding back requires `showRoom` px; once shown
 * (`previous === true`), it stays inline until slack drops below `hideRoom` px (R12).
 */
export function nextRateFits(
  slack: number,
  previous: boolean,
  hideRoom = RATE_HIDE_ROOM,
  showRoom = hideRoom + RATE_HYSTERESIS,
): boolean {
  if (!Number.isFinite(slack)) return previous;
  const low = Math.max(0, hideRoom);
  const high = Math.max(low, showRoom);
  return previous ? slack >= low : slack >= high;
}

/** Whether an overflowed setting is currently enabled or set to a non-default choice. */
export function isSettingOverflowActive(setting: AcpSetting, value: string | boolean = setting.value): boolean {
  if (setting.type === 'boolean') return value === true;
  const raw = String(value);
  const currentOption = setting.options.find((option) => option.value === raw);
  const nameLower = (currentOption?.name ?? raw).trim().toLowerCase();
  const valueLower = raw.trim().toLowerCase();
  if (GENERIC_INACTIVE_VALUES.has(nameLower) || GENERIC_INACTIVE_VALUES.has(valueLower)) return false;
  if (GENERIC_ACTIVE_VALUES.has(nameLower) || GENERIC_ACTIVE_VALUES.has(valueLower)) return true;
  return setting.options.length > 1 && setting.options[0].value !== raw;
}

/** Counts active/non-default settings inside the "More settings" overflow popover. */
export function countActiveOverflowSettings(
  overflow: readonly AcpSetting[],
  valueOf?: (setting: AcpSetting) => string | boolean,
): number {
  let active = 0;
  for (const setting of overflow) {
    if (isSettingOverflowActive(setting, valueOf ? valueOf(setting) : setting.value)) active += 1;
  }
  return active;
}

/**
 * Splits negotiated ACP settings into inline high-priority controls and a "More settings"
 * overflow group purely by ACP category metadata and available width budget (zero CLI IDs).
 */
export function partitionAcpSettings(
  settings: readonly AcpSetting[],
  maxInline = 3,
  valueOf?: (setting: AcpSetting) => string | boolean,
): { inline: AcpSetting[]; overflow: AcpSetting[]; overflowActiveCount: number } {
  const limit = Math.max(0, Math.floor(maxInline));
  if (!settings.length || limit === 0) {
    const overflow = [...settings];
    return { inline: [], overflow, overflowActiveCount: countActiveOverflowSettings(overflow, valueOf) };
  }
  const primary = settings.filter((setting) => isPrimarySettingCategory(setting.category));
  const secondary = settings.filter((setting) => !isPrimarySettingCategory(setting.category));
  let inline: AcpSetting[];
  let overflow: AcpSetting[];
  if (primary.length > 0) {
    inline = primary.slice(0, limit);
    overflow = [...primary.slice(limit), ...secondary];
  } else if (secondary.length <= Math.min(limit, 2)) {
    inline = [...secondary];
    overflow = [];
  } else {
    const keep = Math.min(limit, 1);
    inline = secondary.slice(0, keep);
    overflow = secondary.slice(keep);
  }
  return { inline, overflow, overflowActiveCount: countActiveOverflowSettings(overflow, valueOf) };
}

/* ---------- `@` multi-category context references (R20, R8) ---------- */

export type MentionKind = 'file' | 'directory' | 'git_diff' | 'terminal' | 'prompt';
export type MentionCategory = 'all' | 'files' | 'git' | 'terminal' | 'prompts';

/** One row of the `@` list: a file/directory, Git diff, terminal output, or prompt template. */
export type MentionOption = {
  path: string;
  kind: MentionKind;
  /** Display title for non-file context entries (files/directories use `path`). */
  label?: string;
  /** Optional secondary metadata (git stats, terminal exit/preview, prompt preview). */
  detail?: string;
  /** Source identifier (terminalId, promptId, 'worktree:summary', or file path). */
  sourceId?: string;
  /** Prompt version for `kind === 'prompt'`. */
  promptVersion?: number;
  /** The label's runs, with the typed characters marked. */
  runs: MatchRun[];
  /** How the list scores it; higher first. */
  score: number;
  /** Chosen earlier in this session, so it comes before equally good names. */
  recent: boolean;
  /** Working directory of a terminal row, shown in the picker preview. */
  cwd?: string;
  /** The last lines of a terminal row's output (ANSI stripped), shown in the picker preview. */
  tail?: string[];
};

/** How many trailing terminal output lines the `@` picker preview shows. */
export const MENTION_PREVIEW_TAIL_LINES = 6;

/** The last `count` non-empty-trailing lines of terminal output, ANSI stripped, for the `@` preview. */
export function terminalTail(output: string, count = MENTION_PREVIEW_TAIL_LINES): string[] {
  const lines = terminalText(output || '').replace(/\s+$/, '').split('\n');
  if (lines.length === 1 && lines[0] === '') return [];
  return lines.slice(-count).map((line) => line.replace(/\r/g, ''));
}

export type MentionPreview = {
  kind: MentionKind;
  /** The complete title: full path for files, command for terminals, template title for prompts. */
  title: string;
  /** Secondary facts in display order (directory, status, exit code, cwd…). */
  meta: string[];
  /** Monospace body lines (terminal tail or prompt preview); empty when there is none. */
  lines: string[];
};

/** The preview pane content for the active `@` row. Built only from data the row already carries. */
export function mentionPreview(option: MentionOption): MentionPreview {
  switch (option.kind) {
    case 'terminal':
      return {
        kind: option.kind,
        title: option.label ?? option.path,
        meta: [option.cwd, option.detail?.split(' · ')[0]].filter((value): value is string => Boolean(value)),
        lines: option.tail ?? [],
      };
    case 'prompt':
      return { kind: option.kind, title: option.label ?? option.path, meta: [], lines: option.detail ? [option.detail] : [] };
    case 'git_diff':
      return { kind: option.kind, title: option.label ?? option.path, meta: option.detail ? [option.detail] : [], lines: [] };
    default:
      return { kind: option.kind, title: option.path, meta: option.detail ? [option.detail] : [], lines: [] };
  }
}

export type MentionGitSource = {
  available: boolean;
  reason?: string | null;
  branch?: string | null;
  files: readonly {
    path: string;
    status: string;
    staged?: boolean;
    unstaged?: boolean;
    additions?: number | null;
    deletions?: number | null;
  }[];
  truncated?: boolean;
};

export type MentionTerminalSource = {
  terminalId: string;
  command: string;
  cwd?: string;
  output: string;
  truncated?: boolean;
  exitStatus?: { exitCode: number | null; signal: string | null } | null;
};

export type MentionPromptSource = {
  id: string;
  version: number;
  title: string;
  preview?: string;
  tags?: readonly string[];
  favorite?: boolean;
};

/** Returns which `@` mention categories are enabled for the current session target. */
/** The `@` menu's heading names what the selected category lists (D4). */
export function mentionHeadKey(category: MentionCategory, canListFiles: boolean): string {
  switch (category) {
    case 'files': return 'sessions.acpMentionHeadFiles';
    case 'git': return 'sessions.acpMentionHeadGit';
    case 'terminal': return 'sessions.acpMentionHeadTerminal';
    case 'prompts': return 'sessions.acpMentionHeadPrompts';
    default: return canListFiles ? 'sessions.acpMentionHeadAll' : 'sessions.acpMentionHeadContext';
  }
}

/** Only machine text reads in the monospace face: a path, a command line. A prompt
 *  template's title or the Git summary row is prose and keeps the interface font (D4). */
export function mentionLabelMono(option: Pick<MentionOption, 'kind' | 'path' | 'sourceId'>): boolean {
  switch (option.kind) {
    case 'prompt': return false;
    case 'git_diff': return option.sourceId !== 'worktree:summary';
    default: return true;
  }
}

export function availableMentionCategories(input: {
  canListFiles: boolean;
  hasGit: boolean;
}): Array<{ id: MentionCategory; enabled: boolean }> {
  return [
    { id: 'all', enabled: true },
    { id: 'files', enabled: input.canListFiles },
    { id: 'git', enabled: input.canListFiles && input.hasGit },
    { id: 'terminal', enabled: true },
    { id: 'prompts', enabled: true },
  ];
}

/**
 * Combines file/directory mentions with Git Diff, Terminal output, and Prompt template
 * options according to the selected category and session capabilities (ADR-8).
 *
 * When `canListFiles` is false (Endpoint or unverified SSH), `file`, `directory`, and
 * `git_diff` options are NEVER emitted — while `terminal` and `prompt` remain available.
 */
export function buildMultiCategoryMentions(input: {
  category: MentionCategory;
  query: string;
  canListFiles: boolean;
  files: readonly string[];
  recentFiles?: readonly string[];
  git?: MentionGitSource | null;
  terminals?: readonly MentionTerminalSource[];
  prompts?: readonly MentionPromptSource[];
  zh?: boolean;
}): MentionOption[] {
  const { category, query, canListFiles, files, recentFiles = [], git, terminals = [], prompts = [], zh = false } = input;
  const trimmed = query.trim();
  const results: MentionOption[] = [];

  if (canListFiles && (category === 'all' || category === 'files')) {
    results.push(...mentionOptions(files, query, recentFiles));
  }

  if (canListFiles && (category === 'all' || category === 'git') && git?.available && git.files.length > 0) {
    const gitRows: MentionOption[] = [];
    const summaryLabel = zh
      ? `Git 变更摘要（${git.files.length} 个文件）`
      : `Git diff summary (${git.files.length} files)`;
    const summaryDetail = git.branch ? `${git.branch}` : (zh ? '全部工作区变更' : 'All worktree changes');
    const summaryMatch = !trimmed
      ? { score: 10, runs: [{ text: summaryLabel, hit: false }] }
      : fuzzyMatch(summaryLabel, trimmed)
        ?? (fuzzyMatch('git diff changes 变更', trimmed) ? { score: 8, runs: [{ text: summaryLabel, hit: false }] } : null);
    if (summaryMatch) {
      gitRows.push({
        path: 'git:summary',
        kind: 'git_diff',
        label: summaryLabel,
        detail: summaryDetail,
        sourceId: 'worktree:summary',
        runs: summaryMatch.runs,
        score: summaryMatch.score + 20,
        recent: false,
      });
    }
    for (const file of git.files.slice(0, 60)) {
      const match = !trimmed
        ? { score: 2, runs: [{ text: file.path, hit: false }] }
        : fuzzyMatch(file.path, trimmed)
          ?? (fuzzyMatch(`git ${file.path}`, trimmed) ? { score: 1, runs: [{ text: file.path, hit: false }] } : null);
      if (!match) continue;
      const stats = file.additions != null || file.deletions != null
        ? `+${file.additions ?? 0}/-${file.deletions ?? 0}`
        : file.status;
      gitRows.push({
        path: file.path,
        kind: 'git_diff',
        label: file.path,
        detail: `${file.status}${stats !== file.status ? ` · ${stats}` : ''}`,
        sourceId: file.path,
        runs: match.runs,
        score: match.score,
        recent: false,
      });
    }
    if (category === 'git') {
      gitRows.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    }
    results.push(...gitRows);
  }

  if (category === 'all' || category === 'terminal') {
    const termRows: MentionOption[] = [];
    // Most recent terminal first.
    for (let index = terminals.length - 1; index >= 0; index -= 1) {
      const term = terminals[index];
      const command = visibleControls((term.command || '').trim() || term.terminalId);
      const outputLine = terminalText(term.output || '').trim().split('\n').pop()?.trim() ?? '';
      const label = command;
      const match = !trimmed
        ? { score: 4, runs: [{ text: label, hit: false }] }
        : fuzzyMatch(label, trimmed)
          ?? (fuzzyMatch(`terminal cmd output 终端 ${label}`, trimmed)
            ? { score: 2, runs: [{ text: label, hit: false }] }
            : null);
      if (!match) continue;
      const exitNote = term.exitStatus
        ? (term.exitStatus.exitCode != null ? `exit ${term.exitStatus.exitCode}` : term.exitStatus.signal ?? '')
        : (zh ? '运行中' : 'running');
      const detail = [exitNote, outputLine.slice(0, 80)].filter(Boolean).join(' · ');
      termRows.push({
        path: `terminal:${term.terminalId}`,
        kind: 'terminal',
        label,
        detail,
        sourceId: term.terminalId,
        runs: match.runs,
        score: match.score,
        recent: false,
        ...(term.cwd ? { cwd: term.cwd } : {}),
        tail: terminalTail(term.output || ''),
      });
    }
    results.push(...termRows);
  }

  if (category === 'all' || category === 'prompts') {
    const promptRows: MentionOption[] = [];
    for (const prompt of prompts.slice(0, 40)) {
      const title = visibleControls(prompt.title || prompt.id);
      const tagsText = (prompt.tags ?? []).join(' ');
      const match = !trimmed
        ? { score: prompt.favorite ? 6 : 3, runs: [{ text: title, hit: false }] }
        : fuzzyMatch(title, trimmed)
          ?? (prompt.preview && fuzzyMatch(prompt.preview, trimmed)
            ? { score: 1, runs: [{ text: title, hit: false }] }
            : null)
          ?? (tagsText && fuzzyMatch(tagsText, trimmed)
            ? { score: 1, runs: [{ text: title, hit: false }] }
            : null)
          ?? (fuzzyMatch(`prompt template 模板 ${title}`, trimmed)
            ? { score: 1, runs: [{ text: title, hit: false }] }
            : null);
      if (!match) continue;
      promptRows.push({
        path: `prompt:${prompt.id}`,
        kind: 'prompt',
        label: title,
        detail: prompt.preview ? visibleControls(prompt.preview).slice(0, 100) : tagsText,
        sourceId: prompt.id,
        promptVersion: prompt.version,
        runs: match.runs,
        score: match.score + (prompt.favorite ? 2 : 0),
        recent: Boolean(prompt.favorite),
      });
    }
    results.push(...promptRows);
  }

  return results.slice(0, 200);
}

/**
 * The `@` list for what is typed: files the host returned that match, and the
 * directories the matched files sit in, so a repository can be browsed a segment at a
 * time. A directory row is offered only when the listed files really live under it and
 * its own name matches what was typed — never guessed — and choosing it narrows the
 * query instead of attaching it. Without a filter only the top level is listed, so a
 * tree is walked one segment at a time; with a filter every path is searched, nested
 * files included, and the files chosen earlier in this session come first.
 */
export function mentionOptions(files: readonly string[], query: string, recent: readonly string[] = []): MentionOption[] {
  const trimmed = query.trim();
  const slash = trimmed.lastIndexOf('/');
  const dirQuery = slash >= 0 ? trimmed.slice(0, slash + 1) : '';
  const baseQuery = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  const recentSet = new Set(recent);
  const directories = new Map<string, { score: number; runs: MatchRun[] }>();
  const entries: MentionOption[] = [];
  for (const path of files) {
    if (dirQuery && !path.startsWith(dirQuery)) continue;
    const rest = path.slice(dirQuery.length);
    if (!rest) continue;
    const match = fuzzyMatch(rest, baseQuery);
    if (!match) continue;
    const cut = rest.indexOf('/');
    // The label is the whole path, so the narrowed prefix stays readable ahead of the
    // highlighted runs.
    const runs = dirQuery ? [{ text: dirQuery, hit: false }, ...match.runs] : match.runs;
    if (cut >= 0) {
      // The folder the path opens with, when that name also matches what was typed.
      const segment = rest.slice(0, cut);
      const named = fuzzyMatch(segment, baseQuery);
      if (named) {
        const directory = `${dirQuery}${segment}/`;
        const kept = directories.get(directory);
        // The label is the path the row stands for, trailing slash included, so the row
        // reads "src/" (a folder to open) and not "src" (a file to attach).
        const runs: MatchRun[] = [
          ...(dirQuery ? [{ text: dirQuery, hit: false }] : []),
          ...named.runs,
          { text: '/', hit: false },
        ];
        if (!kept || named.score > kept.score) directories.set(directory, { score: named.score, runs });
      }
    }
    // Under no filter, a folder is listed once as itself (above) and the browsing goes on
    // inside it: listing every nested file would flood the list before the reader typed.
    if (cut >= 0 && !baseQuery) continue;
    entries.push({ path, kind: 'file', runs, score: match.score, recent: recentSet.has(path) });
  }
  const rows: MentionOption[] = [...directories.entries()]
    .map(([directory, match]) => ({ path: directory, kind: 'directory' as const, runs: match.runs, score: match.score, recent: recentSet.has(directory) }))
    .sort((a, b) => Number(b.recent) - Number(a.recent) || b.score - a.score || a.path.localeCompare(b.path));
  const ranked = [...entries].sort((a, b) => Number(b.recent) - Number(a.recent) || b.score - a.score || a.path.localeCompare(b.path));
  return [...rows, ...ranked].slice(0, 200);
}

/** The `@path` references a draft currently holds, in order, with the text span each
 *  one covers: the composer shows them as removable chips. */
export function draftReferences(draft: string): Array<{ path: string; start: number; end: number }> {
  if (!draft || !draft.includes('@')) return [];
  const found: Array<{ path: string; start: number; end: number }> = [];
  const pattern = /(^|[\s])@(?:"([^"\n]+)"|([^\s"@]+))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(draft)) !== null) {
    const raw = match[2] ?? match[3] ?? '';
    if (!raw) continue;
    const start = match.index + match[1].length;
    found.push({ path: raw, start, end: match.index + match[0].length });
  }
  return found;
}

/** The draft without one reference: the chip's own removal action. */
export function removeReference(draft: string, reference: { start: number; end: number }): { text: string; caret: number } {
  const before = draft.slice(0, reference.start).replace(/\s+$/, '');
  const after = draft.slice(reference.end).replace(/^\s+/, '');
  const join = before && after ? ' ' : '';
  const text = `${before}${join}${after}`;
  return { text, caret: before.length + join.length };
}

/** Why `@` cannot list files on this target, said instead of an empty local list. */
export function filesUnavailableKey(reason: 'sshTargetChannelUnverified' | 'endpointTransportNoTargetAccess' | null | undefined): string {
  switch (reason) {
    case 'sshTargetChannelUnverified': return 'sessions.acpFilesTargetUnverified';
    case 'endpointTransportNoTargetAccess': return 'sessions.acpFilesTargetEndpoint';
    default: return 'sessions.acpFilesTargetLocal';
  }
}

/* ---------- Elicitation forms ---------- */

export type FormValue = string | boolean | string[];
export type FormErrors = Record<string, { key: string; values?: Record<string, unknown> }>;

export type FieldChoice = {
  value: string;
  title: string;
  description: string | null;
};

type ChoiceOption = { const?: string; enum?: string[]; type?: string; title?: string; description?: string };
type FieldWithOther = (AcpElicitationField | NonNullable<AcpElicitationField['items']>) & {
  allowOther?: boolean;
  'x-allow-other'?: boolean;
  oneOf?: ChoiceOption[];
  anyOf?: ChoiceOption[];
};

function isFreeTextChoiceBranch(option: ChoiceOption): boolean {
  return option.const === undefined && option.enum === undefined && option.type === 'string';
}

/** Whether a choice schema field (or array `items`) allows custom free-text "Other" input. */
export function fieldAllowsOther(
  field: AcpElicitationField | NonNullable<AcpElicitationField['items']> | null | undefined,
): { allowed: boolean; label: string | null } {
  if (!field) return { allowed: false, label: null };
  const ext = field as FieldWithOther;
  if (ext.allowOther === true || ext['x-allow-other'] === true) {
    return { allowed: true, label: null };
  }
  for (const options of [ext.oneOf, ext.anyOf]) {
    if (!Array.isArray(options)) continue;
    const branch = options.find((entry) => entry && isFreeTextChoiceBranch(entry));
    if (branch) {
      const label = typeof branch.title === 'string' && branch.title.trim() ? branch.title.trim() : null;
      return { allowed: true, label };
    }
  }
  return { allowed: false, label: null };
}

/** Extracts selectable choices for a single-choice or multi-choice schema field, preserving `description` (R7). */
export function fieldChoices(field: AcpElicitationField | NonNullable<AcpElicitationField['items']>): FieldChoice[] {
  const mapOptions = (options: readonly ChoiceOption[]): FieldChoice[] => options
    .filter((choice) => choice && choice.const !== undefined)
    .map((choice) => ({
      value: String(choice.const),
      title: choice.title || String(choice.const),
      description: typeof choice.description === 'string' && choice.description.trim() ? choice.description.trim() : null,
    }));
  if (Array.isArray(field.oneOf) && field.oneOf.length) return mapOptions(field.oneOf);
  if (Array.isArray(field.anyOf) && field.anyOf.length) return mapOptions(field.anyOf);
  if (Array.isArray(field.enum)) return field.enum.map((value) => ({ value: String(value), title: String(value), description: null }));
  return [];
}

export type NormalizedElicitationCopy = {
  /** Message text with known bridge background-progress boilerplate removed. */
  message: string;
  /** True when the upstream message noted that the agent keeps working while waiting. */
  continuesInBackground: boolean;
  /** True when `message` duplicates the primary field's title or the adjacent agent prompt. */
  redundantMessage: boolean;
};

export type NormalizedFieldCopy = {
  /** i18n key when the label matches known generic bridge boilerplate (e.g. "Additional answer or note"). */
  labelKey: string | null;
  /** Raw fallback label when no boilerplate key applies. */
  label: string;
  /** Cleaned field description, or null when empty / duplicate of the label. */
  description: string | null;
  /** True when this field is a supplementary free-text note field. */
  isNoteField: boolean;
};

const BACKGROUND_PROGRESS_PATTERNS: readonly RegExp[] = [
  /(?:^|\n|(?<=[.!?。！？])\s+)(?:The\s+agent|[A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+){0,2})\s+keeps\s+working\s+while\s+you\s+answer\.?(?:\s*Your\s+answer\s+continues\s+the\s+conversation\.?)?/gi,
  /(?:^|\n|(?<=[.!?。！？])\s+)Your\s+answer\s+continues\s+the\s+conversation\.?/gi,
];

const NOTE_LABEL_PATTERNS: readonly RegExp[] = [
  /^additional\s+answer\s+or\s+note$/i,
  /^additional\s+notes?$/i,
  /^optional\s+notes?$/i,
  /^other\s*\/\s*additional\s+notes?$/i,
  /^custom\s+answer\s+or\s+note$/i,
  /^补充说明(?:（可选）|\(可选\))?$/,
];

const NOTE_DESCRIPTION_BOILERPLATE: readonly RegExp[] = [
  /^optional\.?$/i,
  /^optional\s+note\.?$/i,
  /^additional\s+answer\s+or\s+note\.?$/i,
];

function normalizeCompareText(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[：:?？.。!！]+$/g, '')
    .toLowerCase();
}

/**
 * Normalizes a schema field's label and description, mapping known upstream English
 * boilerplate (such as "Additional answer or note") to a unified localized i18n key (R7).
 */
export function normalizeElicitationField(name: string, field: AcpElicitationField): NormalizedFieldCopy {
  const rawLabel = (field.title || name).trim();
  const isNoteLabel = NOTE_LABEL_PATTERNS.some((pattern) => pattern.test(rawLabel));
  const rawDesc = (field.description ?? '').trim();
  const dropDesc = !rawDesc
    || normalizeCompareText(rawDesc) === normalizeCompareText(rawLabel)
    || (isNoteLabel && NOTE_DESCRIPTION_BOILERPLATE.some((pattern) => pattern.test(rawDesc)));
  return {
    labelKey: isNoteLabel ? 'sessions.acpAskAdditionalNote' : null,
    label: rawLabel,
    description: dropDesc ? null : rawDesc,
    isNoteField: isNoteLabel,
  };
}

/**
 * Normalizes an elicitation prompt message: strips generic bridge background-progress
 * boilerplate (returning `continuesInBackground: true` so the UI shows a localized badge)
 * and detects when the message duplicates the primary field title or adjacent agent text (R7).
 */
export function normalizeElicitationCopy(
  message: string,
  schema?: AcpElicitationSchema | null,
  precedingAgentText?: string | null,
): NormalizedElicitationCopy {
  let cleaned = (message ?? '').replace(/\r\n/g, '\n');
  let continuesInBackground = false;
  for (const pattern of BACKGROUND_PROGRESS_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(cleaned)) {
      continuesInBackground = true;
      pattern.lastIndex = 0;
      cleaned = cleaned.replace(pattern, '');
    }
  }
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();

  let redundantMessage = false;
  const normalizedMessage = normalizeCompareText(cleaned);
  if (normalizedMessage) {
    const entries = Object.entries(schema?.properties ?? {});
    const primaryFields = entries.filter(([name, field]) => !normalizeElicitationField(name, field).isNoteField);
    const soleField = primaryFields.length === 1 ? primaryFields[0] : (entries.length === 1 ? entries[0] : null);
    if (soleField) {
      const fieldTitle = (soleField[1].title || '').trim();
      if (fieldTitle && normalizeCompareText(fieldTitle) === normalizedMessage) {
        redundantMessage = true;
      }
    }
    if (!redundantMessage && precedingAgentText) {
      const normalizedPrev = normalizeCompareText(precedingAgentText);
      if (normalizedPrev && (normalizedPrev === normalizedMessage || normalizedPrev.endsWith(normalizedMessage))) {
        redundantMessage = true;
      }
    }
  }

  return { message: cleaned, continuesInBackground, redundantMessage };
}

/** The starting values: each field's declared default, else empty. */
export function initialFormValues(schema: AcpElicitationSchema): Record<string, FormValue> {
  const values: Record<string, FormValue> = {};
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    const fallback = field.default;
    if (field.type === 'boolean') values[name] = typeof fallback === 'boolean' ? fallback : false;
    else if (field.type === 'array') values[name] = Array.isArray(fallback) ? fallback.map(String) : [];
    else values[name] = fallback == null ? '' : String(fallback);
  }
  return values;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validFormat(format: string | undefined, value: string): string | null {
  switch (format) {
    case 'email': return EMAIL.test(value) ? null : 'sessions.acpFormErrorEmail';
    case 'uri': {
      try { new URL(value); return null; } catch { return 'sessions.acpFormErrorUri'; }
    }
    case 'date': return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) ? null : 'sessions.acpFormErrorDate';
    case 'date-time': return !Number.isNaN(Date.parse(value)) ? null : 'sessions.acpFormErrorDate';
    default: return null;
  }
}

/**
 * Check the values against the restricted schema. Returns the errors by field and,
 * when there are none, the content to accept with: empty optional fields are left
 * out, numbers are numbers.
 */
export function validateForm(schema: AcpElicitationSchema, values: Record<string, FormValue>): { errors: FormErrors; content: Record<string, unknown> | null } {
  const errors: FormErrors = {};
  const content: Record<string, unknown> = {};
  const required = new Set(schema.required ?? []);
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    const value = values[name];
    if (field.type === 'boolean') {
      content[name] = value === true;
      continue;
    }
    if (field.type === 'array') {
      const list = Array.isArray(value) ? value : [];
      if (!list.length) {
        if (required.has(name)) errors[name] = { key: 'sessions.acpFormErrorRequired' };
        else if (field.minItems) errors[name] = { key: 'sessions.acpFormErrorMinItems', values: { count: field.minItems } };
        continue;
      }
      if (field.minItems != null && list.length < field.minItems) { errors[name] = { key: 'sessions.acpFormErrorMinItems', values: { count: field.minItems } }; continue; }
      if (field.maxItems != null && list.length > field.maxItems) { errors[name] = { key: 'sessions.acpFormErrorMaxItems', values: { count: field.maxItems } }; continue; }
      content[name] = list;
      continue;
    }
    const text = typeof value === 'string' ? value : '';
    if (!text.trim()) {
      if (required.has(name)) errors[name] = { key: 'sessions.acpFormErrorRequired' };
      continue;
    }
    if (field.type === 'number' || field.type === 'integer') {
      const number = Number(text.trim());
      if (!Number.isFinite(number)) { errors[name] = { key: 'sessions.acpFormErrorNumber' }; continue; }
      if (field.type === 'integer' && !Number.isInteger(number)) { errors[name] = { key: 'sessions.acpFormErrorInteger' }; continue; }
      if (field.minimum != null && number < field.minimum) { errors[name] = { key: 'sessions.acpFormErrorMinimum', values: { value: field.minimum } }; continue; }
      if (field.maximum != null && number > field.maximum) { errors[name] = { key: 'sessions.acpFormErrorMaximum', values: { value: field.maximum } }; continue; }
      content[name] = number;
      continue;
    }
    const choices = fieldChoices(field);
    if (choices.length && !fieldAllowsOther(field).allowed && !choices.some((choice) => choice.value === text)) {
      errors[name] = { key: 'sessions.acpFormErrorRequired' };
      continue;
    }
    if (field.minLength != null && [...text].length < field.minLength) { errors[name] = { key: 'sessions.acpFormErrorMinLength', values: { count: field.minLength } }; continue; }
    if (field.maxLength != null && [...text].length > field.maxLength) { errors[name] = { key: 'sessions.acpFormErrorMaxLength', values: { count: field.maxLength } }; continue; }
    const format = validFormat(field.format, text.trim());
    if (format) { errors[name] = { key: format }; continue; }
    content[name] = text;
  }
  return { errors, content: Object.keys(errors).length ? null : content };
}

// WebView2 can expose the same screenshot as two File objects with different
// metadata. Each clipboard view describes the whole paste.
export function extractClipboardFiles(data: DataTransfer): File[] {
  if (data.files?.length) return Array.from(data.files);
  return Array.from(data.items ?? []).flatMap((item) => {
    const file = item.kind === 'file' ? item.getAsFile() : null;
    return file ? [file] : [];
  });
}

/** Verifies that an image actually decodes to non-zero pixels before attaching (R9).
 *  The data URL is built here, once, and the attachment keeps it. */
export function validateImageDataUrl(mimeType: string, dataBase64: string): Promise<boolean> {
  if (typeof Image === 'undefined') return Promise.resolve(true);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 0 && img.naturalHeight > 0);
    img.onerror = () => resolve(false);
    img.src = `data:${mimeType};base64,${dataBase64}`;
  });
}

/** Read a picked or pasted file as base64 without the data-URL prefix. */
export function readBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result ?? '');
      const comma = value.indexOf(',');
      resolve(comma >= 0 ? value.slice(comma + 1) : value);
    };
    reader.onerror = reader.onabort = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

/* ---------- Numbered image tray & inline references (R9) ---------- */

const GENERIC_IMAGE_NAMES = /^(?:image(?:\.(?:png|jpe?g|gif|webp))?|clipboard(?:\.(?:png|jpe?g|gif|webp))?|pasted[-_]?image(?:\.(?:png|jpe?g|gif|webp))?|image\/[\w.+-]+)$/i;
const DEFAULT_IMAGE_PREFIXES = ['图片', 'Image'] as const;

export type ImageReferenceSpan = {
  index: number;
  token: string;
  start: number;
  end: number;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildImageRefPattern(labelPrefixes?: readonly string[], specificIndex?: number): RegExp {
  const prefixes = [...new Set([...DEFAULT_IMAGE_PREFIXES, ...(labelPrefixes ?? [])].map((item) => item.trim()).filter(Boolean))];
  const prefixAlt = prefixes.map(escapeRegExp).join('|');
  const numPart = specificIndex == null ? '([1-9]\\d*)' : `(${specificIndex})`;
  return new RegExp(`\\[(?:${prefixAlt})\\s*${numPart}\\]`, 'gi');
}

/** Whether a pasted or attached image carries a generic placeholder name (like `image.png`). */
export function isGenericImageName(name: string | null | undefined): boolean {
  const trimmed = (name ?? '').trim();
  return !trimmed || GENERIC_IMAGE_NAMES.test(trimmed);
}

/** Allocates the next monotonically increasing 1-based image sequence number for a draft. */
export function nextImageIndex(attachments: readonly ComposerAttachment[], previousMax = 0): number {
  let max = Math.max(0, Math.floor(previousMax));
  for (const item of attachments) {
    if (item.type === 'image' && typeof item.index === 'number' && Number.isFinite(item.index)) {
      max = Math.max(max, Math.floor(item.index));
    }
  }
  return max + 1;
}

/** Numbered display label for a tray image (e.g. `图片 1` / `Image 1`). */
export function numberedImageName(index: number, labelPrefix: string): string {
  return `${labelPrefix} ${index}`;
}

/** Tray caption: uses `图片 N` for generic clipboard names, or `图片 N · filename.png` for named files. */
export function imageAttachmentLabel(index: number, originalName: string | null | undefined, labelPrefix: string): string {
  const base = numberedImageName(index, labelPrefix);
  if (isGenericImageName(originalName)) return base;
  return `${base} · ${(originalName ?? '').trim()}`;
}

/** Inline reference token inserted into the composer draft (e.g. `[图片 1]` / `[Image 1]`). */
export function imageReferenceTag(index: number, labelPrefix: string): string {
  return `[${labelPrefix} ${index}]`;
}

/**
 * Inserts an inline image reference token (e.g. `[图片 1]`) at `caret` with clean single-space
 * separation and returns the updated draft and new caret position.
 */
export function insertImageReference(draft: string, caret: number, token: string): { text: string; caret: number } {
  const clamped = Math.max(0, Math.min(draft.length, Math.floor(caret)));
  const before = draft.slice(0, clamped);
  const after = draft.slice(clamped);
  const needsLead = before.length > 0 && !/[\s([{"'（【「『]$/.test(before);
  const needsTrail = after.length === 0 || !/^[\s,.;:!?)\]}"'，。；：！？）】」』]/.test(after);
  const inserted = `${needsLead ? ' ' : ''}${token}${needsTrail ? ' ' : ''}`;
  return {
    text: `${before}${inserted}${after}`,
    caret: before.length + inserted.length,
  };
}

/** Finds all inline `[图片 N]` / `[Image N]` reference spans currently in a draft. */
export function findImageReferences(draft: string, labelPrefixes?: readonly string[]): ImageReferenceSpan[] {
  if (!draft || !draft.includes('[')) return [];
  const spans: ImageReferenceSpan[] = [];
  const pattern = buildImageRefPattern(labelPrefixes);
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(draft)) !== null) {
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index <= 0) continue;
    spans.push({ index, token: match[0], start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

/**
 * Removes every inline reference to image `index` from the draft when that image is removed
 * from the tray, tidying adjacent spaces without disturbing other image numbers or newlines.
 */
export function removeImageReference(
  draft: string,
  index: number,
  labelPrefixes?: readonly string[],
): { text: string; caret: number } {
  if (!draft || !Number.isInteger(index) || index <= 0) return { text: draft, caret: draft.length };
  return removeTokens(draft, buildImageRefPattern(labelPrefixes, index));
}

/** Removes every match of a global `pattern`, tidying the spaces around each the way a
 *  removed chip would leave the line. */
function removeTokens(draft: string, pattern: RegExp): { text: string; caret: number } {
  let firstRemovedAt = -1;
  let result = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(draft)) !== null) {
    if (firstRemovedAt < 0) firstRemovedAt = match.index;
    const before = result + draft.slice(lastIndex, match.index);
    const afterStart = match.index + match[0].length;
    const nextChar = draft[afterStart] ?? '';
    const prevChar = before[before.length - 1] ?? '';
    // Avoid leaving double spaces on the same line or a dangling space at line start/end.
    if (prevChar === ' ' && (nextChar === ' ' || nextChar === '' || nextChar === '\n')) {
      result = before.slice(0, -1);
    } else if ((prevChar === '' || prevChar === '\n') && nextChar === ' ') {
      result = before;
      lastIndex = afterStart + 1;
      continue;
    } else {
      result = before;
    }
    lastIndex = afterStart;
  }
  if (firstRemovedAt < 0) return { text: draft, caret: draft.length };
  result += draft.slice(lastIndex);
  // Collapse any line that became blank solely from removing a standalone reference line.
  result = result.replace(/\n[ \t]+\n/g, '\n').replace(/^[ \t]+$/, '');
  const caret = Math.max(0, Math.min(result.length, firstRemovedAt));
  return { text: result, caret };
}

/**
 * The draft without any inline image reference (`[图片 N]`). A prompt whose pictures
 * cannot come back with it must not point at pictures the agent never received: the
 * references go, the rest of the text stays, and the caret lands where the first
 * reference stood.
 */
export function stripImageReferences(
  draft: string,
  labelPrefixes?: readonly string[],
): { text: string; caret: number; removed: number } {
  const spans = findImageReferences(draft, labelPrefixes);
  if (!spans.length) return { text: draft, caret: draft.length, removed: 0 };
  let text = draft;
  let caret = draft.length;
  // The highest number first, so the references below it keep their positions.
  for (const index of [...new Set(spans.map((span) => span.index))].sort((a, b) => b - a)) {
    const result = removeImageReference(text, index, labelPrefixes);
    text = result.text;
    caret = result.caret;
  }
  return { text, caret, removed: spans.length };
}

/** References in the submitted message use the order of its actual ACP image blocks.
 * Draft numbers can have gaps after a removal or an unsuccessful paste. */
export function submittedImageText(draft: string, attachments: readonly ComposerAttachment[]): string {
  const positions = new Map<number, number>();
  let position = 0;
  for (const item of attachments) {
    if (item.type !== 'image') continue;
    position++;
    if (item.index != null && item.index !== position) positions.set(item.index, position);
  }
  if (!positions.size) return draft;
  return draft.replace(buildImageRefPattern(), (token, index: string) => {
    const order = positions.get(Number(index));
    return order == null ? token : token.replace(index, String(order));
  });
}

/* ---------- Numbered file tray & inline references ---------- */

const DEFAULT_FILE_PREFIXES = ['文件', 'File'] as const;

export type FileReferenceSpan = {
  index: number;
  token: string;
  start: number;
  end: number;
};

function buildFileRefPattern(labelPrefixes?: readonly string[], specificIndex?: number): RegExp {
  const prefixes = [...new Set([...DEFAULT_FILE_PREFIXES, ...(labelPrefixes ?? [])].map((item) => item.trim()).filter(Boolean))];
  const prefixAlt = prefixes.map(escapeRegExp).join('|');
  const numPart = specificIndex == null ? '([1-9]\\d*)' : `(${specificIndex})`;
  return new RegExp(`\\[(?:${prefixAlt})\\s*${numPart}\\]`, 'gi');
}

/** Allocates the next monotonically increasing 1-based file sequence number for a draft. */
export function nextFileIndex(attachments: readonly ComposerAttachment[], previousMax = 0): number {
  let max = Math.max(0, Math.floor(previousMax));
  for (const item of attachments) {
    if (item.type === 'file' && typeof item.index === 'number' && Number.isFinite(item.index)) {
      max = Math.max(max, Math.floor(item.index));
    }
  }
  return max + 1;
}

/** Numbered display label for a tray file (e.g. `文件 1` / `File 1`). */
export function numberedFileName(index: number, labelPrefix: string): string {
  return `${labelPrefix} ${index}`;
}

/** Inline reference token inserted into the composer draft (e.g. `[文件 1]` / `[File 1]`). */
export function fileReferenceTag(index: number, labelPrefix: string): string {
  return `[${labelPrefix} ${index}]`;
}

/**
 * Inserts an inline file reference token (e.g. `[文件 1]`) at `caret` with clean single-space
 * separation and returns the updated draft and new caret position.
 */
export function insertFileReference(draft: string, caret: number, token: string): { text: string; caret: number } {
  return insertImageReference(draft, caret, token);
}

/** Finds all inline `[文件 N]` / `[File N]` reference spans currently in a draft. */
export function findFileReferences(draft: string, labelPrefixes?: readonly string[]): FileReferenceSpan[] {
  if (!draft || !draft.includes('[')) return [];
  const spans: FileReferenceSpan[] = [];
  const pattern = buildFileRefPattern(labelPrefixes);
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(draft)) !== null) {
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index <= 0) continue;
    spans.push({ index, token: match[0], start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

/**
 * Removes every inline reference to file `index` from the draft when that file is removed
 * from the tray, tidying adjacent spaces without disturbing other file numbers or newlines.
 */
export function removeFileReference(
  draft: string,
  index: number,
  labelPrefixes?: readonly string[],
): { text: string; caret: number } {
  if (!draft || !Number.isInteger(index) || index <= 0) return { text: draft, caret: draft.length };
  return removeTokens(draft, buildFileRefPattern(labelPrefixes, index));
}

/**
 * The draft without any inline file reference (`[文件 N]` / `[File N]`). Used when a
 * recalled prompt cannot bring its original file attachments back.
 */
export function stripFileReferences(
  draft: string,
  labelPrefixes?: readonly string[],
): { text: string; caret: number; removed: number } {
  const spans = findFileReferences(draft, labelPrefixes);
  if (!spans.length) return { text: draft, caret: draft.length, removed: 0 };
  let text = draft;
  let caret = draft.length;
  for (const index of [...new Set(spans.map((span) => span.index))].sort((a, b) => b - a)) {
    const result = removeFileReference(text, index, labelPrefixes);
    text = result.text;
    caret = result.caret;
  }
  return { text, caret, removed: spans.length };
}

/** Remaps inline `[文件 N]` / `[File N]` numbers in `draft` according to `mapping`. */
export function remapFileReferences(
  draft: string,
  mapping: ReadonlyMap<number, number>,
  labelPrefixes?: readonly string[],
): string {
  if (!mapping.size || !draft) return draft;
  return draft.replace(buildFileRefPattern(labelPrefixes), (token, index: string) => {
    const next = mapping.get(Number(index));
    return next == null ? token : token.replace(index, String(next));
  });
}

/** Remaps inline `[图片 N]` / `[Image N]` numbers in `draft` according to `mapping`. */
export function remapImageReferences(
  draft: string,
  mapping: ReadonlyMap<number, number>,
  labelPrefixes?: readonly string[],
): string {
  if (!mapping.size || !draft) return draft;
  return draft.replace(buildImageRefPattern(labelPrefixes), (token, index: string) => {
    const next = mapping.get(Number(index));
    return next == null ? token : token.replace(index, String(next));
  });
}

/** References in the submitted message use the order of its actual ACP file blocks.
 * Draft numbers can have gaps after a removal. */
export function submittedFileText(draft: string, attachments: readonly ComposerAttachment[]): string {
  const positions = new Map<number, number>();
  let position = 0;
  for (const item of attachments) {
    if (item.type !== 'file') continue;
    position++;
    if (item.index != null && item.index !== position) positions.set(item.index, position);
  }
  if (!positions.size) return draft;
  return remapFileReferences(draft, positions);
}

/** Normalizes both inline image (`[图片 N]`) and file (`[文件 N]`) reference numbers to
 *  match the exact 1..N order of their actual ACP blocks on submit. */
export function submittedAttachmentText(draft: string, attachments: readonly ComposerAttachment[]): string {
  return submittedFileText(submittedImageText(draft, attachments), attachments);
}

/* ---------- Pasted text blocks (ADR-6) ---------- */

/** A paste this long folds into a block: at least this many lines or characters. */
export const ACP_PASTE_BLOCK_LINES = 20;
export const ACP_PASTE_BLOCK_CHARS = 2000;
const DEFAULT_TEXT_BLOCK_PREFIXES = ['粘贴文本', 'Pasted text'] as const;

/** A long paste held in the tray while the draft shows only its reference
 *  (`[粘贴文本 1 · 42 行]`). `content` is the text exactly as pasted; a send, a queued
 *  prompt and a saved draft carry it in the reference's place. */
export type PastedTextBlock = { id: string; index: number; content: string; lines: number };

/** How a reference reads in the person's language. */
export type TextBlockLabels = { prefix: string; lines: (count: number) => string };

export type TextBlockReferenceSpan = { index: number; start: number; end: number };

/** Lines of a pasted text; a final line break does not open another line. */
export function pastedLineCount(text: string): number {
  if (!text) return 0;
  return text.replace(/(?:\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/).length;
}

/** Whether a paste folds into a block instead of going into the input as typed text. */
export function foldsPastedText(text: string): boolean {
  return text.length >= ACP_PASTE_BLOCK_CHARS || pastedLineCount(text) >= ACP_PASTE_BLOCK_LINES;
}

/** The block's first line with text, for its tray chip. */
export function pastedFirstLine(content: string, max = 60): string {
  const line = content.split(/\r\n|\r|\n/).find((item) => item.trim())?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The reference a block leaves in the draft, e.g. `[粘贴文本 1 · 42 行]`. */
export function textBlockReferenceTag(index: number, lines: number, labels: TextBlockLabels): string {
  return `[${labels.prefix} ${index} · ${labels.lines(lines)}]`;
}

function textBlockPattern(labelPrefixes?: readonly string[]): RegExp {
  const prefixes = [...new Set([...DEFAULT_TEXT_BLOCK_PREFIXES, ...(labelPrefixes ?? [])].map((item) => item.trim()).filter(Boolean))];
  return new RegExp(`\\[(?:${prefixes.map(escapeRegExp).join('|')})\\s*([1-9]\\d*)(?:\\s*·[^\\]\\n]{0,40})?\\]`, 'gi');
}

/** Every block reference in a draft, in text order. */
export function findTextBlockReferences(draft: string, labelPrefixes?: readonly string[]): TextBlockReferenceSpan[] {
  if (!draft || !draft.includes('[')) return [];
  const spans: TextBlockReferenceSpan[] = [];
  const pattern = textBlockPattern(labelPrefixes);
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(draft)) !== null) {
    spans.push({ index: Number(match[1]), start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

/**
 * The draft with every reference to a held block replaced by the block's text, in one
 * pass: the inserted text is never read again, so a paste that itself contains
 * something shaped like a reference stays as it was pasted. A reference to no held
 * block stays as typed.
 */
export function expandTextBlocks(draft: string, blocks: readonly PastedTextBlock[], labelPrefixes?: readonly string[]): string {
  if (!blocks.length || !draft) return draft;
  const byIndex = new Map(blocks.map((block) => [block.index, block.content]));
  return draft.replace(textBlockPattern(labelPrefixes), (token, index: string) => byIndex.get(Number(index)) ?? token);
}

/** Blocks numbered 1..n in their order, with the draft's references following them;
 *  `caret` moves with the text before it. */
export function renumberTextBlocks(
  draft: string,
  blocks: readonly PastedTextBlock[],
  labels: TextBlockLabels,
  caret = draft.length,
  labelPrefixes?: readonly string[],
): { text: string; blocks: PastedTextBlock[]; caret: number } {
  const ordered = [...blocks].sort((a, b) => a.index - b.index);
  const renumbered = ordered.map((block, position) => ({ ...block, index: position + 1 }));
  const mapping = new Map(ordered.map((block, position) => [block.index, renumbered[position]]));
  let shift = 0;
  const text = draft.replace(textBlockPattern([labels.prefix, ...(labelPrefixes ?? [])]), (token, index: string, offset: number) => {
    const block = mapping.get(Number(index));
    if (!block) return token;
    const next = textBlockReferenceTag(block.index, block.lines, labels);
    if (offset + token.length <= caret) shift += next.length - token.length;
    return next;
  });
  return { text, blocks: renumbered, caret: Math.max(0, Math.min(text.length, caret + shift)) };
}

/** A paste folded into a new block at the selection `start..end`: its reference takes
 *  the selection's place. */
export function insertTextBlock(
  draft: string,
  start: number,
  end: number,
  blocks: readonly PastedTextBlock[],
  block: { id: string; content: string },
  labels: TextBlockLabels,
): { text: string; caret: number; blocks: PastedTextBlock[] } {
  const from = Math.max(0, Math.min(draft.length, Math.floor(start)));
  const to = Math.max(from, Math.min(draft.length, Math.floor(end)));
  const index = blocks.reduce((max, item) => Math.max(max, item.index), 0) + 1;
  const lines = pastedLineCount(block.content);
  const next = insertImageReference(`${draft.slice(0, from)}${draft.slice(to)}`, from, textBlockReferenceTag(index, lines, labels));
  return { text: next.text, caret: next.caret, blocks: [...blocks, { id: block.id, index, content: block.content, lines }] };
}

/** "Expand": the block's references become its text, an ordinary part of the draft,
 *  and the remaining blocks are numbered again. */
export function expandTextBlock(
  draft: string,
  blocks: readonly PastedTextBlock[],
  index: number,
  labels: TextBlockLabels,
  labelPrefixes?: readonly string[],
): { text: string; caret: number; blocks: PastedTextBlock[] } {
  const block = blocks.find((item) => item.index === index);
  if (!block) return { text: draft, caret: draft.length, blocks: [...blocks] };
  let caret = -1;
  let shift = 0;
  const expanded = draft.replace(textBlockPattern([labels.prefix, ...(labelPrefixes ?? [])]), (token, found: string, offset: number) => {
    if (Number(found) !== index) return token;
    if (caret < 0) caret = offset + shift + block.content.length;
    shift += block.content.length - token.length;
    return block.content;
  });
  const rest = renumberTextBlocks(expanded, blocks.filter((item) => item.id !== block.id), labels, caret < 0 ? expanded.length : caret, labelPrefixes);
  return { text: rest.text, caret: rest.caret, blocks: rest.blocks };
}

/** "Remove": the block and its references leave the draft; the rest are numbered again. */
export function removeTextBlock(
  draft: string,
  blocks: readonly PastedTextBlock[],
  index: number,
  labels: TextBlockLabels,
  labelPrefixes?: readonly string[],
): { text: string; caret: number; blocks: PastedTextBlock[] } {
  const block = blocks.find((item) => item.index === index);
  if (!block) return { text: draft, caret: draft.length, blocks: [...blocks] };
  const prefixes = [...new Set([...DEFAULT_TEXT_BLOCK_PREFIXES, labels.prefix, ...(labelPrefixes ?? [])])];
  const own = new RegExp(`\\[(?:${prefixes.map(escapeRegExp).join('|')})\\s*(${index})(?:\\s*·[^\\]\\n]{0,40})?\\]`, 'gi');
  const removed = findTextBlockReferences(draft, prefixes).some((span) => span.index === index)
    ? removeTokens(draft, own)
    : { text: draft, caret: draft.length };
  const rest = renumberTextBlocks(removed.text, blocks.filter((item) => item.id !== block.id), labels, removed.caret, labelPrefixes);
  return { text: rest.text, caret: rest.caret, blocks: rest.blocks };
}

export type DraftTokenKind = 'command' | 'file' | 'image' | 'text';
export type DraftToken = { kind: DraftTokenKind; start: number; end: number };

/**
 * The spans the composer marks inside the draft: a leading `/command` the agent
 * offers, each `@path` reference and each `[图片 N]` image reference. Spans never
 * overlap and come in text order, so a backdrop can lay them under the same text.
 */
export function draftTokens(
  draft: string,
  commandNames: readonly string[],
  imagePrefixes?: readonly string[],
  textPrefixes?: readonly string[],
  filePrefixes?: readonly string[],
): DraftToken[] {
  if (!draft) return [];
  const hasSlash = commandNames.length > 0 && draft.includes('/');
  const hasAt = draft.includes('@');
  const hasBracket = draft.includes('[');
  if (!hasSlash && !hasAt && !hasBracket) return [];
  const tokens: DraftToken[] = [];
  if (hasSlash) {
    const command = /^\s*(\/[^\s/]+)(?=\s|$)/.exec(draft);
    if (command) {
      const name = command[1].slice(1);
      if (commandNames.some((item) => item === name || item.replace(/^\//, '') === name)) {
        const start = command[0].length - command[1].length;
        tokens.push({ kind: 'command', start, end: command[0].length });
      }
    }
  }
  if (hasAt) {
    for (const reference of draftReferences(draft)) tokens.push({ kind: 'file', start: reference.start, end: reference.end });
  }
  if (hasBracket) {
    for (const reference of findFileReferences(draft, filePrefixes)) tokens.push({ kind: 'file', start: reference.start, end: reference.end });
    for (const reference of findImageReferences(draft, imagePrefixes)) tokens.push({ kind: 'image', start: reference.start, end: reference.end });
    for (const reference of findTextBlockReferences(draft, textPrefixes)) tokens.push({ kind: 'text', start: reference.start, end: reference.end });
  }
  tokens.sort((a, b) => a.start - b.start);
  const ordered: DraftToken[] = [];
  for (const token of tokens) {
    const last = ordered[ordered.length - 1];
    if (!last || token.start >= last.end) ordered.push(token);
  }
  return ordered;
}
