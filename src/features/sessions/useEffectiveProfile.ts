import { useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { native, nativeAvailable } from '../../lib/native';
import type { Project } from '../../types/launch';
import type { ProfileChoice, RegisteredToolWorkspace } from '../../types/native';
import { effectiveProfile, type BindingRead, type EffectiveProfile } from './effectiveProfile';

type Snapshot = { key: string; current: EffectiveProfile | null };

const list = <T,>(read: Promise<T[]>) => read.then(rows => Array.isArray(rows) ? rows : null, () => null);
const binding = (read: Promise<RegisteredToolWorkspace>): Promise<BindingRead> => read
  .then(value => value && 'binding' in value ? { binding: value.binding, profiles: value.profiles ?? [] } : null, () => null);

/**
 * Reads the configuration in effect for one CLI and folder, and again after every change of a
 * configuration anywhere. A read that fails leaves no older answer behind, and an older read never
 * replaces a newer one. `current` is null until the first read of this CLI and folder ends.
 * Going to another session reads the records of its folder only; the lists stay until something changes.
 */
export function useEffectiveProfile({ active, local, activeToolId, directory, fallbackTool }: {
  active: boolean;
  /** Off for a session on another computer. Changes are still followed. */
  local: boolean;
  activeToolId: string | null;
  directory: string | null;
  fallbackTool: (choices: ProfileChoice[]) => string | null;
}) {
  const [choices, setChoices] = useState<ProfileChoice[]>([]);
  const [snapshot, setSnapshot] = useState<Snapshot>({ key: '', current: null });
  const [listening, setListening] = useState(false);
  const lists = useRef<Promise<[ProfileChoice[] | null, Project[] | null]> | null>(null);
  const reader = useRef<(() => Promise<void>) | null>(null);
  const latest = useRef<Promise<void>>(Promise.resolve());
  const toolId = activeToolId ?? fallbackTool(choices);
  const key = JSON.stringify([toolId, directory]);

  useEffect(() => {
    if (!active || !nativeAvailable) return;
    let live = true;
    const stops: Array<() => void> = [];
    const changed = () => {
      if (!live) return;
      // A read that started before the change must not answer for the time after it.
      lists.current = null;
      native.dropWorkspaceReads();
      if (reader.current) latest.current = reader.current();
    };
    window.addEventListener('cliora:profile-switched', changed);
    stops.push(() => window.removeEventListener('cliora:profile-switched', changed));
    // Listening first, so that no change falls between the read and the subscription. Both come from the native side.
    void Promise.all(['cliora:bindings-changed', 'cliora:projects-changed'].map(event => listen(event, changed).then(stop => {
      if (live) stops.push(stop); else stop();
    }).catch(() => {}))).then(() => { if (live) setListening(true); });
    return () => { live = false; lists.current = null; setListening(false); stops.forEach(stop => stop()); };
  }, [active]);

  useEffect(() => {
    if (!listening || !local) return;
    let live = true;
    let turn = 0;
    async function read() {
      const mine = ++turn;
      const none = Promise.resolve(null);
      const shared = lists.current ??= Promise.all([list<ProfileChoice>(native.listProfileChoices()), list<Project>(native.listProjects())]);
      const [[rows, projects], global, own] = await Promise.all([
        shared,
        toolId ? binding(native.getRegisteredToolWorkspace(toolId, 'global', undefined, true)) : none,
        toolId && directory?.trim() ? binding(native.getRegisteredToolWorkspace(toolId, 'project', directory, true)) : none,
      ]);
      // A failed list is asked for again next time.
      if ((!rows || !projects) && lists.current === shared) lists.current = null;
      if (!live || mine !== turn) return;
      // The names stay known when only this read fails; what is in use does not.
      if (rows) setChoices(rows);
      setSnapshot({ key, current: toolId ? effectiveProfile({ toolId, directory, projects, choices: rows, own, global }) : null });
    }
    reader.current = read;
    latest.current = read();
    return () => { live = false; reader.current = null; };
  }, [listening, local, toolId, directory, key]);

  /** Resolves once the newest read has ended. */
  async function settled() {
    for (let seen: Promise<void> | null = null; seen !== latest.current;) await (seen = latest.current);
  }
  return { toolId, choices, current: snapshot.key === key ? snapshot.current : null, settled };
}
