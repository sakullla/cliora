import { useCallback, useEffect, useRef, useState } from 'react';
import { native, nativeAvailable, onLaunchSettingsChange } from '../../lib/native';
import type { LaunchSettings } from '../../types/launch';
import { withinSettingsLimit } from '../sessions/workbenchLaunch';

/** `unread`: the settings could not be read, so a launch cannot know what the user prefers. */
export type LaunchSettingsRead = { settings: LaunchSettings | null; unread: boolean };
export type LaunchPreferences = Pick<ReturnType<typeof useLaunchSettings>, 'settings' | 'ready'>;

/**
 * The launch settings for display, and `ready` for a launch: it waits for the read that is under way,
 * so a click right after the page opens still follows the user's worktree and YOLO preferences.
 * Every page that starts or resumes sessions reads them here. A page that stays mounted in the
 * background passes `active`: it reads again when it comes to the front, and hears changes meanwhile.
 */
export function useLaunchSettings(active = true) {
  const [answered, setRead] = useState<LaunchSettingsRead | null>(null);
  const { settings, unread } = answered ?? { settings: null, unread: false };
  const read = useRef<Promise<LaunchSettingsRead> | null>(null);
  const reload = useCallback(() => {
    const answer = native.getLaunchSettings();
    const next: Promise<LaunchSettingsRead> = withinSettingsLimit(answer).then(
      value => ({ settings: value, unread: false }),
      // Settings from before are not a stand-in: they may still say YOLO after the user turned it off.
      () => ({ settings: null, unread: true }),
    ).then(result => {
      if (read.current === next) setRead(result);
      return result;
    });
    read.current = next;
    // An answer after the limit still updates the page, unless something newer is known by then.
    void answer.then(value => next.then(result => {
      if (!result.unread || read.current !== next) return;
      const late = { settings: value, unread: false };
      read.current = Promise.resolve(late);
      setRead(late);
    })).catch(() => {});
    return next;
  }, []);
  useEffect(() => {
    if (nativeAvailable && active) void reload();
  }, [active, reload]);
  /** What a save returned is newer than any read. */
  const adopt = useCallback((value: LaunchSettings) => {
    const result = { settings: value, unread: false };
    read.current = Promise.resolve(result);
    setRead(result);
  }, []);
  useEffect(() => {
    if (!nativeAvailable) return;
    // The change carries what was saved, so no further read can lose it.
    return onLaunchSettingsChange(value => {
      if (!value) { void reload(); return; }
      adopt(value);
    });
  }, [adopt, reload]);
  /** The newest read; a failed one is tried once more, because this launch depends on it. */
  const ready = useCallback(async (): Promise<LaunchSettingsRead> => {
    for (;;) {
      const waiting = read.current ?? reload();
      const result = await waiting;
      if (read.current !== waiting) continue;
      return result.unread ? reload() : result;
    }
  }, [reload]);
  /** Nothing is known yet: neither settings nor that they cannot be read. */
  const reading = nativeAvailable && !answered;
  return { settings, unread, reading, ready, adopt };
}
