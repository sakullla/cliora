import { useCallback, useState } from 'react';
import type { MobileRemoteConfig, MobileRemoteConfigUpdate } from '../../types/mobileRemote';
import { DEFAULT_VAPID_SUBJECT } from '../remote/mobileRemoteHelpers';

function readFields(config?: MobileRemoteConfig) {
  return {
    hostName: config?.hostName ?? '',
    bindPort: String(config?.bindPort ?? 37219),
    tunnelUrl: config?.tunnelUrl ?? '',
    relayUrl: config?.relayUrl ?? '',
    relayRoomId: config?.relayRoomId ?? '',
    relayToken: '',
    companionEntryUrl: config?.companionEntryUrl ?? '',
    vapidSubject: config?.vapidSubject?.trim() || DEFAULT_VAPID_SUBJECT,
  };
}

type Field = keyof ReturnType<typeof readFields>;
type Edits = Partial<Record<Field, string>>;

// Keep only local edits. Untouched controls follow the live service, even while
// another form is dirty. Never put a draft token in a status snapshot or storage.
export function useMobileRemoteDrafts(config?: MobileRemoteConfig) {
  const persisted = readFields(config);
  const [edits, setEdits] = useState<Edits>({});
  function edit(key: Field, value: string) {
    setEdits(current => {
      const next = { ...current };
      if (value === persisted[key]) delete next[key];
      else next[key] = value;
      return next;
    });
  }

  const clearEdits = useCallback(() => setEdits({}), []);
  const acknowledge = useCallback((saved: MobileRemoteConfigUpdate) => {
    setEdits(current => {
      const next = { ...current };
      for (const key of Object.keys(current) as Field[]) {
        const value = current[key];
        if (value === undefined || saved[key] === undefined) continue;
        // A slow save must not clear text entered after it started.
        if ((key === 'bindPort' ? Number(value) : value.trim()) === saved[key]) delete next[key];
      }
      return next;
    });
  }, []);
  return { draft: { ...persisted, ...edits }, edit, clearEdits, acknowledge };
}
