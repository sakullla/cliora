import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import { mobileSessionStore, usePtyLiveOutput, usePtyReconnectReplay } from '../lib/mobileSessionStore';
import {
  buildPtyAccessorySequence, decodeBase64Bytes, encodeUtf8Base64, extractDirectoryBasename,
  PTY_ACCESSORY_KEY_ITEMS, ptyBytesPastEnd, type CapabilitySet,
} from '../models/companionModels';
import type { WorkbenchSession } from '../types/companion';
import { IconChevronLeft, IconRefresh } from './Icons';
import styles from './TerminalScreen.module.css';

type Props = {
  hostId: string;
  sessionId: string;
  session?: WorkbenchSession;
  capabilities: CapabilitySet;
  refresh: number;
  onBack: () => void;
};

export default function TerminalScreen({ hostId, sessionId, session, capabilities, refresh, onBack }: Props) {
  const { t } = useMobileI18n();
  const mount = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const end = useRef(0);
  const consumed = useRef(0);
  const chunks = usePtyLiveOutput(hostId, sessionId);
  const reconnect = usePtyReconnectReplay(hostId, sessionId);
  const [retry, setRetry] = useState(0);
  const [ready, setReady] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const writable = ready && capabilities.canWritePty && Boolean(session?.running) && !sending;
  useBackHandler(BACK_PRIORITY.SESSION, true, () => {
    onBack();
    return true;
  }, { swipeBack: true, id: `pty-${sessionId}` });

  useEffect(() => {
    const node = mount.current!;
    const tokens = getComputedStyle(node);
    const term = new Terminal({
      disableStdin: true, fontSize: 13, scrollback: 2000,
      fontFamily: tokens.getPropertyValue('--font-mono').trim(),
      theme: {
        background: tokens.getPropertyValue('--toast-bg').trim(),
        foreground: tokens.getPropertyValue('--toast-ink').trim(),
      },
    });
    terminal.current = term;
    term.open(node);
    return () => {
      terminal.current = null;
      term.dispose();
    };
  }, []);

  // A subscription can contain only a delta. On each new connection take a fresh
  // screen after the desktop has acknowledged focus, then drain overlapping events.
  useEffect(() => {
    setReady(false);
    const term = terminal.current;
    if (!capabilities.isConnected || !term) return;
    let active = true;
    setError('');
    void (async () => {
      await remoteRpc.setFocusSession(sessionId, hostId);
      if (!active) return;
      // A full snapshot includes all output already delivered before this request.
      consumed.current = mobileSessionStore.getPtyOutputChunks(hostId, sessionId).at(-1)?.seq ?? 0;
      const snapshot = await remoteRpc.ptyReplay(sessionId, null, hostId);
      if (!active) return;
      if (snapshot.session_id !== sessionId) throw new Error(t('common.retry'));
      const bytes = decodeBase64Bytes(snapshot.data_base64);
      term.reset();
      term.resize(snapshot.cols, snapshot.rows);
      term.write(bytes);
      end.current = snapshot.end_offset;
      setTruncated(snapshot.truncated);
      setReady(true);
    })().catch((err) => {
      if (active) setError(normalizeCommandError(err).message);
    });
    return () => { active = false; };
  }, [hostId, sessionId, capabilities.isConnected, refresh, retry, reconnect?.seq, t]);

  useEffect(() => {
    if (!ready || !terminal.current) return;
    for (const chunk of chunks) {
      if (chunk.seq <= consumed.current) continue;
      if (chunk.offset > end.current) {
        // The bounded live buffer dropped data. Never splice an incomplete escape sequence.
        setReady(false);
        setRetry((n) => n + 1);
        return;
      }
      const next = ptyBytesPastEnd(decodeBase64Bytes(chunk.dataBase64), chunk.offset, end.current);
      if (next.bytes.length) terminal.current.write(next.bytes);
      end.current = next.endOffset ?? end.current;
      consumed.current = chunk.seq;
    }
  }, [chunks, ready]);

  const send = async (text: string, clear = false) => {
    if (!writable) return;
    setSending(true);
    setError('');
    try {
      await remoteRpc.ptyWriteInput(sessionId, encodeUtf8Base64(text), hostId);
      if (clear) setDraft((current) => current === draft ? '' : current);
    } catch (err) {
      setError(`${normalizeCommandError(err).message} · ${t('pty.verifyBeforeRetry')}`);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={styles.screen} data-testid="terminal-screen">
      <header className={styles.header}>
        <button type="button" aria-label={t('common.back')} onClick={onBack} data-testid="terminal-back">
          <IconChevronLeft size={20} />
        </button>
        <strong>{t('newChat.terminal')}{session && ` · ${session.toolId} · ${extractDirectoryBasename(session.directory)}`}</strong>
        <button type="button" disabled={!capabilities.isConnected} aria-label={t('common.retry')}
          onClick={() => setRetry((n) => n + 1)}><IconRefresh size={18} /></button>
      </header>
      {truncated && <div className={styles.notice}>{t('pty.truncatedNotice')}</div>}
      <div className={styles.viewport}><div ref={mount} className={styles.mount} /></div>
      {error && <div role="alert" className={styles.error}>{error}</div>}
      <div className={styles.notice} role="status">
        {!capabilities.isConnected ? t('transport.offline')
          : session && !session.running ? t('pty.exitedNotice', { code: session.exitCode ?? '–' })
          : capabilities.isReadOnly ? t('pty.readonlyBanner')
          : !ready ? !error && t('common.loading') : t('pty.desktopSwipeHint')}
      </div>
      <div className={styles.keys}>
        {PTY_ACCESSORY_KEY_ITEMS.filter((key) => key.primary && !key.modifier).map((key) => (
          <button key={key.id} type="button" disabled={!writable}
            onClick={() => void send(buildPtyAccessorySequence(key.id))}>{key.label}</button>
        ))}
      </div>
      <form className={styles.input} onSubmit={(event) => {
        event.preventDefault();
        void send(draft + '\r', true);
      }}>
        <input value={draft} disabled={!ready || !capabilities.canWritePty || !session?.running} data-testid="terminal-input"
          autoCapitalize="off" autoCorrect="off" spellCheck={false}
          aria-label={t('pty.inputPlaceholder')} placeholder={t('pty.inputPlaceholder')}
          onChange={(event) => setDraft(event.target.value)} />
        <button type="submit" disabled={!writable || !draft} data-testid="terminal-send">{t('pty.sendLine')}</button>
      </form>
    </div>
  );
}
