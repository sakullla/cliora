import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { acp } from '../../lib/native';
import { acpInboxRequests, type AcpStore } from './acpStore';
import type { GlobalInboxItem } from './GlobalInboxPopover';
import { inlineActions, sameInboxApproval } from './inboxDecision';

/** The team and global views can open in succession while native events are
 * still arriving. Scope submissions to one live card across both views. */
export function useInboxDecisions(items: GlobalInboxItem[], store: AcpStore) {
  const { t } = useTranslation();
  const active = useRef(new Set<string>());
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (!confirmed.size) return;
    const remaining = items.filter((item) => confirmed.has(item.id));
    if (remaining.length !== confirmed.size) setConfirmed(new Set(remaining.map((item) => item.id)));
  }, [items, confirmed]);
  const visible = useMemo(() => confirmed.size ? items.filter((item) => !confirmed.has(item.id)) : items, [items, confirmed]);

  const respond = useCallback(async (item: GlobalInboxItem, decision: 'approve' | 'deny') => {
    const shown = item.request;
    if (!shown?.id || item.section !== 'blocking' || !inlineActions(shown)[decision]) {
      throw new Error(t('sessions.inboxInlineBlocked'));
    }
    if (active.current.has(item.id) || confirmed.has(item.id)) throw new Error(t('sessions.inboxExpired'));
    store.flush();
    const live = acpInboxRequests(store.get(item.sessionId)?.snapshot).find((req) => req.id === shown.id);
    if (!live?.id || !sameInboxApproval(shown, live) || !inlineActions(live)[decision]) {
      throw new Error(t('sessions.inboxExpired'));
    }
    active.current.add(item.id);
    try {
      if (live.actionKind === 'access') {
        await acp.respondAccess(item.sessionId, live.id, decision === 'approve' ? 'once' : 'deny');
      } else {
        const option = decision === 'approve' ? live.allowOptionId : live.rejectOptionId;
        if (!option) throw new Error(t('sessions.inboxInlineBlocked'));
        await acp.respondPermission(item.sessionId, live.id, option);
      }
      setConfirmed((prior) => new Set(prior).add(item.id));
    } finally {
      active.current.delete(item.id);
    }
  }, [confirmed, store, t]);

  return { visible, respond };
}
