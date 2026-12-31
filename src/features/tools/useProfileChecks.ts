import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { native, nativeAvailable } from '../../lib/native';
import { useFeedback } from '../../lib/toast';
import type { CheckStep, RegisteredToolWorkspace } from '../../types/native';

type ProfileCheck = Omit<CheckStep, 'state' | 'message'> & {
  state: CheckStep['state'] | 'running' | 'cancelled' | 'missing';
  checkedAt?: number;
  message?: string;
};

export function useProfileChecks(toolId: string, context: string, workspace: RegisteredToolWorkspace | null) {
  const { t } = useTranslation();
  const { setNotice, setError } = useFeedback();
  const [speedChecks, setSpeedChecks] = useState<Record<string, ProfileCheck>>({});
  const [batchSpeedId, setBatchSpeedId] = useState<string | null>(null);
  const batch = useRef<string | null>(null);
  const revision = useMemo(() => JSON.stringify([
    workspace?.effectiveContextId, workspace?.common?.version, workspace?.common?.revision,
    workspace?.profiles.map(({ id, version, revision }) => [id, version, revision]),
  ]), [workspace]);

  useLayoutEffect(() => {
    setSpeedChecks({});
    setBatchSpeedId(null);
    return () => {
      const id = batch.current;
      batch.current = null;
      if (id) void native.cancelBatchConnectionCheck(id).catch(() => {});
    };
  }, [context, revision]);

  function errorDetail(failure: unknown) {
    return failure && typeof failure === 'object' && 'message' in failure
      ? String(failure.message) : t('tools.workspace.operationFailed');
  }

  async function runSpeedChecks(profileIds: string[] | null) {
    if (!nativeAvailable || !workspace || batch.current) return;
    const ids = profileIds ?? workspace.profiles.map(item => item.id);
    if (!ids.length) return;
    const id = crypto.randomUUID();
    batch.current = id;
    setBatchSpeedId(id);
    const update = (get: (profileId: string) => ProfileCheck) => setSpeedChecks(current => ({
      ...current, ...Object.fromEntries(ids.map(profileId => [profileId, get(profileId)])),
    }));
    update(() => ({ state: 'running' }));
    try {
      const results = await native.batchCheckRegisteredConnections(toolId, ids, id);
      if (batch.current !== id) return;
      const byId = new Map(results.map(item => [item.id, item]));
      update(profileId => {
        const item = byId.get(profileId);
        if (!item) return { state: 'missing' };
        if (item.cancelled) return { state: 'cancelled', checkedAt: item.checkedAt };
        const { format, connectivity } = item.check;
        return { ...(format.state === 'failed' ? format : connectivity), checkedAt: item.checkedAt };
      });
      if (profileIds === null) {
        setNotice(results.some(item => item.cancelled)
          ? t('tools.speed.batchCancelled') : t('tools.speed.batchDone', { count: results.length }));
      }
    } catch (failure) {
      if (batch.current !== id) return;
      const message = errorDetail(failure);
      update(() => ({ state: 'failed', message }));
      setError(t('tools.speed.batchFailed', { detail: message }));
    } finally {
      if (batch.current === id) {
        batch.current = null;
        setBatchSpeedId(null);
      }
    }
  }

  function cancelSpeedChecks() {
    const id = batch.current;
    if (!id) return;
    void native.cancelBatchConnectionCheck(id).catch(failure => {
      if (batch.current === id) setError(errorDetail(failure));
    });
  }

  return { speedChecks, batchSpeedId, runSpeedChecks, cancelSpeedChecks };
}
