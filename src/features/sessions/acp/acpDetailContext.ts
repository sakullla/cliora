import { createContext, useCallback, useSyncExternalStore } from 'react';
import { clearViewMemory, readViewSetting, writeViewSetting } from './acpRenderCache.ts';
import { contextNoticeState, type ContextNoticeMemory } from './acpView.ts';

/**
 * "Show detailed process" (R5, ADR-5): one switch per conversation, off by default.
 * While it is on, the views that fold a turn's work (tool groups, the process, its
 * steps, thoughts, tool cards and subagent cards) start open; a choice the reader makes
 * on one of them still wins. Turning it either way forgets those choices, so every view
 * shows the switch's default at once. The value lives with the conversation's view memory
 * and goes when the conversation is closed.
 */

export const DETAIL_VIEW_KEY = 'view:detail';
const DETAIL_EPOCH_KEY = 'view:detail-epoch';
export const CONTEXT_NOTICE_KEY = 'view:context-notice';
const FRESH_CONTEXT_NOTICE: ContextNoticeMemory = { dismissed: false };

/** The remembered fold choices a switch resets: tool cards, steps, thoughts, tool
 *  groups, processes, the step window a process shows, and subagent cards. A folded long
 *  user message or code block is the reader's own and stays (`user-fold:`, `code-fold:`). */
export const DETAIL_FOLD_PREFIXES: readonly string[] = ['card:', 'step:', 'thought:', 'tool-group:', 'process:', 'window:process:', 'subagent:'];

/** What the views under one conversation read. */
export const AcpDetailContext = createContext(false);

const listeners = new Map<string, Set<() => void>>();
const beforeChange = new Map<string, Set<() => void>>();
const contextNoticeListeners = new Map<string, Set<() => void>>();

export function readAcpDetail(sessionId: string): boolean {
  return readViewSetting<boolean>(sessionId, DETAIL_VIEW_KEY) === true;
}

/** Changes on every switch, so the views read their (reset) memory again. */
export function acpDetailEpoch(sessionId: string): number {
  return readViewSetting<number>(sessionId, DETAIL_EPOCH_KEY) ?? 0;
}

function add(map: Map<string, Set<() => void>>, sessionId: string, listener: () => void): () => void {
  let set = map.get(sessionId);
  if (!set) map.set(sessionId, set = new Set());
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0 && map.get(sessionId) === set) map.delete(sessionId);
  };
}

export function subscribeAcpDetail(sessionId: string, listener: () => void): () => void {
  return add(listeners, sessionId, listener);
}

/** Runs right before a switch changes anything, while the page still shows the old
 *  view: the timeline notes what the reader is looking at there. */
export function onBeforeAcpDetailChange(sessionId: string, listener: () => void): () => void {
  return add(beforeChange, sessionId, listener);
}

/** Sets the switch; returns whether it changed. */
export function setAcpDetail(sessionId: string, detail: boolean): boolean {
  if (!sessionId || readAcpDetail(sessionId) === detail) return false;
  for (const listener of [...(beforeChange.get(sessionId) ?? [])]) listener();
  clearViewMemory(sessionId, DETAIL_FOLD_PREFIXES);
  writeViewSetting(sessionId, DETAIL_VIEW_KEY, detail);
  writeViewSetting(sessionId, DETAIL_EPOCH_KEY, acpDetailEpoch(sessionId) + 1);
  for (const listener of [...(listeners.get(sessionId) ?? [])]) listener();
  return true;
}

/** Flips the switch; returns the new value. */
export function toggleAcpDetail(sessionId: string): boolean {
  const next = !readAcpDetail(sessionId);
  setAcpDetail(sessionId, next);
  return next;
}

/** The switch and its epoch for one conversation, kept current. */
export function useAcpDetail(sessionId: string): { detail: boolean; epoch: number } {
  const subscribe = useCallback((listener: () => void) => subscribeAcpDetail(sessionId, listener), [sessionId]);
  const read = useCallback(() => acpDetailEpoch(sessionId) * 2 + (readAcpDetail(sessionId) ? 1 : 0), [sessionId]);
  const packed = useSyncExternalStore(subscribe, read, read);
  return { detail: packed % 2 === 1, epoch: Math.floor(packed / 2) };
}

export function readContextNoticeMemory(sessionId: string): ContextNoticeMemory {
  return readViewSetting<ContextNoticeMemory>(sessionId, CONTEXT_NOTICE_KEY) ?? FRESH_CONTEXT_NOTICE;
}

export function subscribeContextNotice(sessionId: string, listener: () => void): () => void {
  return add(contextNoticeListeners, sessionId, listener);
}

function notifyContextNotice(sessionId: string) {
  for (const listener of [...(contextNoticeListeners.get(sessionId) ?? [])]) listener();
}

export function dismissContextNotice(sessionId: string): void {
  if (!sessionId) return;
  const current = readContextNoticeMemory(sessionId);
  if (current.dismissed) return;
  writeViewSetting(sessionId, CONTEXT_NOTICE_KEY, { dismissed: true });
  notifyContextNotice(sessionId);
}

/**
 * Applies one usage reading to the session's remembered near-limit notice state (R7,
 * ADR-10). Called from the workbench event/store path as well as the notice itself so
 * usage falling below 0.6 while the session is hidden still re-arms a dismissed notice.
 */
export function observeContextNoticeUsage(
  sessionId: string,
  usage: { used: number; size: number } | null | undefined,
): ContextNoticeMemory {
  const current = readContextNoticeMemory(sessionId);
  if (!sessionId) return current;
  const next = contextNoticeState(current, usage).memory;
  if (next !== current) {
    writeViewSetting(sessionId, CONTEXT_NOTICE_KEY, next);
    notifyContextNotice(sessionId);
  }
  return next;
}

export function useContextNoticeMemory(sessionId: string): ContextNoticeMemory {
  const subscribe = useCallback((listener: () => void) => subscribeContextNotice(sessionId, listener), [sessionId]);
  const read = useCallback(() => readContextNoticeMemory(sessionId), [sessionId]);
  return useSyncExternalStore(subscribe, read, read);
}
