import { useSyncExternalStore } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { quickReplies } from '../../models/quickReplies';

/** The replies to offer. The built-in ones follow the language until something was changed. */
export function useQuickReplies(): { enabled: boolean; items: string[] } {
  const { t } = useMobileI18n();
  const { enabled, items } = useSyncExternalStore(quickReplies.subscribe, quickReplies.read);
  return {
    enabled,
    items: items ?? [t('chat.quickReply.continue'), t('chat.quickReply.test'), t('chat.quickReply.explain')],
  };
}
