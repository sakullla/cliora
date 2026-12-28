import { useCallback, useRef } from 'react';
import { isUnsupportedHostMethodError, normalizeCommandError } from '../lib/mobileClient';
import { isConnectionFailure } from '../models/launcherModels';
import { PUSH_BROWSER_TIMEOUT } from '../lib/pwaServiceWorker';
import { useMobileI18n } from './mobileI18n';

/**
 * What a failure means, in the language of the app. The client words its own errors in English; a refusal of the
 * desktop comes with a sentence of the desktop, which is kept. The function never changes, so it may be used in effects without being a dependency.
 */
export function useErrorText() {
  const { t } = useMobileI18n();
  const latest = useRef(t);
  latest.current = t;
  return useCallback((failure: unknown): string => {
    const t = latest.current;
    const error = normalizeCommandError(failure);
    const { code, message } = error;
    if (code === 'host_offline' || code === 'reconnecting') return t('error.offline');
    // No answer in time, or a line lost in between, which the native client words in English as well.
    if (isConnectionFailure(error)) return t('error.noAnswer');
    if (isUnsupportedHostMethodError(failure)) return t('acp.unsupportedHostMethod');
    if (message === PUSH_BROWSER_TIMEOUT) return t('settings.webPushBrowserTimeout');
    if (/^push_[a-z_]+$/.test(message)) return t('settings.webPushBrowserFailed');
    if (!message || message === 'Unexpected error') return t('error.unknown');
    return message;
  }, []);
}
