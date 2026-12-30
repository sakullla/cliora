/**
 * Unified per-host local data cleanup for Cliora Mobile Companion (R6 / R9).
 *
 * Purges host-scoped drafts, saved & unsaved diff notes, launcher records, and notification
 * preferences without touching other hosts or the separate overview cache.
 */

import { clearDiffCommentsByPrefix } from '../../../src/features/sessions/acp/diffCommentsModel.ts';
import { purgeHostNoteDrafts } from '../components/changes/useNoteDraft.ts';
import type { DraftStorageLike } from '../models/companionModels.ts';
import { purgeHostComposerDrafts } from '../models/composerDraft.ts';
import {
  LAUNCH_DRAFT_STORAGE_PREFIX,
  LAUNCHER_MRU_STORAGE_PREFIX,
  MOBILE_ACP_CONFIG_CATALOG_PREFIX,
} from '../models/launcherModels.ts';
import { clearMutedSessions, notificationKinds } from './notificationPreferences.ts';
import { clearHostOfflineSessionCache } from './offlineSessionCache.ts';
import { forgetLaunchHost } from '../models/homeScope.ts';
import { readState } from '../models/readState.ts';

export type PurgeHostLocalDataOptions = {
  /** Clear composer text drafts and attachment metadata for this host. Default: true. */
  drafts?: boolean;
  /** Clear both unsaved and saved diff review notes for this host. Default: true. */
  diffNotes?: boolean;
  /** Clear launcher draft, MRU, and observed ACP config catalog for this host. Default: true. */
  launcher?: boolean;
  /** Clear per-host notification kinds and muted sessions (leaves browser-global pushOwner to webPush lifecycle). Default: true. */
  notifications?: boolean;
  /** Clear per-host offline read-only session snapshot cache (leaves overview cache intact). Default: true. */
  offlineCache?: boolean;
  /** Clear what was read on this phone, and this host as the place of the last launch. Default: true. */
  readState?: boolean;
  /** Optional storage override (for unit tests). */
  storage?: DraftStorageLike | null;
};

export type PurgeHostLocalDataResult = {
  composerDrafts: number;
  unsavedDiffNotes: number;
  savedDiffCommentSessions: number;
  launcherKeys: number;
  notificationKeys: number;
  offlineSessionCache: number;
  readState: number;
};

function resolveStorage(storage?: DraftStorageLike | null): DraftStorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function removeKeyIfPresent(store: DraftStorageLike | null, key: string): number {
  if (!store) return 0;
  try {
    const existed = store.getItem(key) !== null;
    store.removeItem(key);
    return existed ? 1 : 0;
  } catch {
    return 0;
  }
}

/**
 * Removes local user data scoped to `hostId` (drafts, saved/unsaved diff notes, launcher state,
 * and notification preferences). Safe to call when removing a host, handling `device_revoked`,
 * or replacing hosts during backup import.
 */
export function purgeHostLocalData(
  hostId: string | null | undefined,
  options: PurgeHostLocalDataOptions = {},
): PurgeHostLocalDataResult {
  const rawHost = (hostId ?? '').trim();
  const hostKey = rawHost || 'default';
  const store = resolveStorage(options.storage);

  let composerDrafts = 0;
  let unsavedDiffNotes = 0;
  let savedDiffCommentSessions = 0;
  let launcherKeys = 0;
  let notificationKeys = 0;
  let offlineSessionCache = 0;
  let readMarks = 0;

  if (options.drafts !== false) {
    composerDrafts = purgeHostComposerDrafts(hostKey, options.storage);
  }

  if (options.diffNotes !== false) {
    unsavedDiffNotes = purgeHostNoteDrafts(hostKey, options.storage);
    savedDiffCommentSessions = clearDiffCommentsByPrefix(`${hostKey}::`);
  }

  if (options.launcher !== false) {
    launcherKeys += removeKeyIfPresent(store, `${LAUNCH_DRAFT_STORAGE_PREFIX}.${hostKey}`);
    launcherKeys += removeKeyIfPresent(store, `${LAUNCHER_MRU_STORAGE_PREFIX}.${hostKey}`);
    launcherKeys += removeKeyIfPresent(store, `${MOBILE_ACP_CONFIG_CATALOG_PREFIX}.${hostKey}`);
  }

  if (options.notifications !== false) {
    const hostVariants = new Set([hostKey, ...(rawHost ? [rawHost] : [])]);
    for (const hid of hostVariants) {
      for (const kind of notificationKinds) {
        const key = 'cliora.mobile.notifications.' + JSON.stringify([hid, kind]);
        notificationKeys += removeKeyIfPresent(store, key);
      }
      // Under an injected storage the live choices of this phone are left alone.
      notificationKeys += options.storage === undefined ? clearMutedSessions(hid)
        : removeKeyIfPresent(store, 'cliora.mobile.notifications.muted.' + hid);
    }
  }

  if (options.offlineCache !== false) {
    offlineSessionCache = clearHostOfflineSessionCache(hostKey, options.storage);
  }

  if (options.readState !== false) {
    readMarks = readState.clear(hostKey, options.storage);
    forgetLaunchHost(hostKey, options.storage);
  }

  return {
    composerDrafts,
    unsavedDiffNotes,
    savedDiffCommentSessions,
    launcherKeys,
    notificationKeys,
    offlineSessionCache,
    readState: readMarks,
  };
}
