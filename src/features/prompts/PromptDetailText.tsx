import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button, StatePanel } from '../../components/ui';
import { formatFailure } from '../../lib/feedback';
import { native } from '../../lib/native';
import type { PromptContext } from '../../types/prompts';
import { LibraryText } from '../library/LibrarySplit';
import { maskPlainSecrets } from './plainSecrets';
import styles from './Prompts.module.css';

/** Arrowing through the list reads only the prompt it stops at. */
const READ_DELAY = 120;

/**
 * The stored text of one prompt version. The list's preview stands in while the text loads and when
 * it cannot be read. Secret references stay the placeholders they are stored as; no value is resolved.
 */
export function PromptDetailText({ context, source, id, version, preview, known, query }: {
  context: PromptContext;
  /** Identity of the host the prompt belongs to. */
  source: string;
  id: string;
  version: number;
  preview: string;
  query?: string;
  /** Text already at hand, for example just saved while the list could not be read again. */
  known?: string;
}) {
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([source, id, version]);
  const [result, setResult] = useState<{ key: string; body?: string; error?: string } | null>(null);
  useEffect(() => {
    if (known !== undefined) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void native.getPrompt(context, id, version)
        .then((value) => { if (live) setResult({ key, body: value.body }); })
        .catch((error) => { if (live) setResult({ key, error: formatFailure(error, t('library.detail.readFailed'), '') }); });
    }, READ_DELAY);
    return () => { live = false; window.clearTimeout(timer); };
    // `key` names the host, the prompt and its version; `context` is rebuilt on every render.
  }, [key, attempt, known !== undefined]);
  const current = result?.key === key ? result : null;
  const body = known ?? current?.body;
  const text = body ?? preview ?? '';
  const masked = useMemo(() => maskPlainSecrets(text), [text]);
  // Another prompt, or another version of it, starts hidden again.
  const [shownKey, setShownKey] = useState('');
  const shown = shownKey === key;
  return <>
    {body === undefined && current?.error && <StatePanel layout="inline" state="error" title={t('library.detail.readFailed')} detail={current.error}
      action={<Button size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => { setResult(null); setAttempt((value) => value + 1); }}>{t('prompts.retry')}</Button>} />}
    {masked.count > 0 && <div className={styles.plainSecret} role="note" data-plain-secrets={masked.count}>
      <Icon name="lock" size={14} /><span>{t(shown ? 'prompts.plainSecretsShown' : 'prompts.plainSecrets', { count: masked.count })}</span>
      <Button size="sm" variant="ghost" aria-pressed={shown} onClick={() => setShownKey(shown ? '' : key)}>{t(shown ? 'prompts.plainSecretsHide' : 'prompts.plainSecretsShow')}</Button>
    </div>}
    <LibraryText query={query} text={shown ? text : masked.text} busy={body === undefined && !current?.error} />
    {body === '' && <p>{t('library.page.emptyBody')}</p>}
  </>;
}
