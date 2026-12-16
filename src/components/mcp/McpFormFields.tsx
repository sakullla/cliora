import { useEffect, useId, useMemo, useState, type ClipboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { isRemoteMcp, mcpCommandLine, mcpDraftIssues, mcpParseIssueTexts, mcpTransportBadge, parseMcpServerCollection, type KeyValueRow, type McpParsedServer } from '../../lib/mcp';
import { writeClipboard } from '../../lib/clipboard';
import type { McpDraft, McpTransport } from '../../types/resources';
import { Icon } from '../Icon';
import { KeyValueRows } from './KeyValueRows';
import { navigateChoices } from '../../lib/choiceNavigation';
import styles from './McpFormFields.module.css';
import { Badge, Button } from '../ui';

const transports: Array<{ value: McpTransport; label: string; icon: 'terminal' | 'globe' }> = [
  { value: 'stdio', label: 'stdio', icon: 'terminal' },
  { value: 'http', label: 'HTTP', icon: 'globe' },
];

export function McpFormFields({ draft, onChange, envRows, onEnvRowsChange, headerRows, onHeaderRowsChange, disabled = false, showIssues = false, onImport, initialPasteOpen = false, initialPasteText = '', title }: {
  draft: McpDraft;
  onChange: (draft: McpDraft) => void;
  envRows: KeyValueRow[];
  onEnvRowsChange: (rows: KeyValueRow[]) => void;
  headerRows: KeyValueRow[];
  onHeaderRowsChange: (rows: KeyValueRow[]) => void;
  disabled?: boolean;
  /** Reveals empty-field issues after a save attempt; malformed names show while typing. */
  showIssues?: boolean;
  /** Enables JSON paste import. Return true when the source must stay available for corrections. */
  onImport?: (parsed: McpParsedServer[], source: string) => boolean | void;
  initialPasteOpen?: boolean;
  initialPasteText?: string;
  title?: string;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [pasteOpen, setPasteOpen] = useState(initialPasteOpen || !!initialPasteText);
  const [pasteText, setPasteText] = useState(initialPasteText);
  const [pasteNotice, setPasteNotice] = useState('');
  const [urlBlurred, setUrlBlurred] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    if (!pasteNotice) return;
    const timer = window.setTimeout(() => setPasteNotice(''), 4000);
    return () => window.clearTimeout(timer);
  }, [pasteNotice]);
  const liveParsed = useMemo(() => (pasteText.trim() ? parseMcpServerCollection(pasteText) : []), [pasteText]);
  const liveError = pasteText.trim().length > 0 && liveParsed.length === 0 ? t('library.resources.pasteImportError') : '';
  const issues = mcpDraftIssues(draft);
  const nameIssue = issues.name === 'nameInvalid' || (showIssues && issues.name) ? issues.name : undefined;
  const commandIssue = showIssues ? issues.command : undefined;
  const urlIssue = showIssues || (urlBlurred && draft.url.trim()) ? issues.url : undefined;
  const preview = draft.transport === 'stdio' ? mcpCommandLine(draft.command, draft.args) : '';
  const cardOn = (value: McpTransport) => value === 'stdio' ? draft.transport === 'stdio' : isRemoteMcp(draft.transport);
  const cwd = draft.transport === 'stdio' ? (draft.cwd ?? '').trim() : '';

  function serverSummary(server: McpParsedServer) {
    return isRemoteMcp(server.transport)
      ? (server.url.trim() || t('library.resources.noUrl'))
      : (mcpCommandLine(server.command, server.args) || t('library.resources.noCommand'));
  }

  function applyParsed(parsed: McpParsedServer[], source: string) {
    if (!parsed.length) return;
    const needsCorrection = onImport?.(parsed, source) ?? false;
    const filledName = parsed.length === 1 ? (parsed[0].name.trim() || draft.name.trim()) : '';
    setPasteNotice(filledName ? t('library.resources.pasteImportFilled', { name: filledName }) : t('tools.mcp.pasted'));
    if (!needsCorrection) {
      setPasteText('');
      setPasteOpen(false);
    }
  }

  function handlePasteBoxPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!onImport) return;
    // Only auto-fill when pasting into an empty/fully-selected box so partial edits aren't hijacked.
    const el = event.currentTarget;
    const replacesAll = el.selectionStart === 0 && el.selectionEnd === el.value.length;
    if (!replacesAll && el.value.trim()) return;
    const text = event.clipboardData.getData('text/plain');
    if (!text.trim()) return;
    const parsed = parseMcpServerCollection(text);
    if (parsed.length === 1 && parsed[0].invalid.length === 0) {
      event.preventDefault();
      applyParsed(parsed, text);
    }
  }

  function pasteIntoName(event: ClipboardEvent<HTMLInputElement>) {
    if (!onImport) return;
    const text = event.clipboardData.getData('text/plain');
    if (!/[{:]/.test(text)) return;
    const parsed = parseMcpServerCollection(text);
    if (!parsed.length) return;
    event.preventDefault();
    if (parsed.length === 1) {
      applyParsed(parsed, text);
      return;
    }
    setPasteText(text);
    setPasteOpen(true);
  }

  return <div className={styles.form}>
    {(onImport || title) && <div className={styles.formHead}>
      {title ? <h3>{title}</h3> : <span />}
      {pasteNotice && <span className={styles.pasteNotice} role="status"><Icon name="check" size={14} />{pasteNotice}</span>}
      {onImport && <button type="button" className={styles.pasteToggle} aria-expanded={pasteOpen} disabled={disabled} onClick={() => { setPasteOpen((value) => !value); setPasteNotice(''); }}><Icon name="clipboard" size={14} />{t('library.resources.pasteImport')}</button>}
    </div>}
    {onImport && pasteOpen && <div className={styles.pasteBox} data-mcp-paste-box="">
      <div className={styles.pasteHead}>
        <p>{t('library.resources.pasteImportHint')}</p>
        <button type="button" className={styles.pasteClose} aria-label={t('common.dialog.close')} onClick={() => { setPasteOpen(false); }}><Icon name="close" size={14} /></button>
      </div>
      <textarea
        aria-label={t('library.resources.pasteImportAria')}
        rows={4}
        value={pasteText}
        spellCheck={false}
        onChange={(event) => setPasteText(event.target.value)}
        onPaste={handlePasteBoxPaste}
        placeholder={'{"mcpServers":{"name":{"command":"npx","args":["-y","pkg"]}}}'}
      />
      {liveError && <p className={styles.fieldError} role="alert">{liveError}</p>}
      {liveParsed.length === 1 && (() => {
        const item = liveParsed[0];
        const warning = mcpParseIssueTexts(t, item).join(' ');
        return <div className={styles.pastePreview} data-mcp-paste-preview="">
          <div className={styles.pastePreviewRow}>
            <div className={styles.pastePreviewInfo}>
              <div className={styles.pastePreviewTitle}>
                <strong>{item.name.trim() || draft.name.trim() || t('tools.mcp.batchUnnamed', { index: 1 })}</strong>
                <Badge tone={isRemoteMcp(item.transport) ? 'info' : 'neutral'}>{mcpTransportBadge(item.transport)}</Badge>
              </div>
              <code>{serverSummary(item)}</code>
              {warning && <small className={styles.pasteWarning}>{warning}</small>}
            </div>
            <Button variant="primary" size="sm" onClick={() => applyParsed([item], pasteText)}>{t('library.resources.pasteImportApply')}</Button>
          </div>
        </div>;
      })()}
      {liveParsed.length > 1 && <div className={styles.pastePreview} data-mcp-paste-preview="">
        <div className={styles.pasteMultiHead}>
          <span>{t('library.resources.pasteImportMatchedMulti', { count: liveParsed.length })}</span>
          <Button variant="primary" size="sm" onClick={() => applyParsed(liveParsed, pasteText)}>{t('library.resources.pasteImportBatch', { count: liveParsed.length })}</Button>
        </div>
        <ul className={styles.pasteMultiList}>
          {liveParsed.map((item, idx) => {
            const warning = mcpParseIssueTexts(t, item).join(' ');
            return <li key={`${idx}-${item.name}`} className={styles.pastePreviewRow}>
              <div className={styles.pastePreviewInfo}>
                <div className={styles.pastePreviewTitle}>
                  <strong>{item.name.trim() || t('tools.mcp.batchUnnamed', { index: idx + 1 })}</strong>
                  <Badge tone={isRemoteMcp(item.transport) ? 'info' : 'neutral'}>{mcpTransportBadge(item.transport)}</Badge>
                </div>
                <code>{serverSummary(item)}</code>
                {warning && <small className={styles.pasteWarning}>{warning}</small>}
              </div>
              <Button variant="ghost" size="sm" onClick={() => applyParsed([item], pasteText)}>{t('library.resources.pasteImportFillOne')}</Button>
            </li>;
          })}
        </ul>
      </div>}
    </div>}
    <label className={styles.field}>{t('tools.mcp.name')}
      <input aria-label={t('tools.mcp.nameAria')} aria-invalid={!!nameIssue || undefined} aria-describedby={nameIssue ? `${id}-name` : undefined} value={draft.name} disabled={disabled} spellCheck={false} autoComplete="off" onChange={(event) => onChange({ ...draft, name: event.target.value })} onPaste={pasteIntoName} placeholder={t('tools.mcp.namePlaceholder')} />
      {nameIssue && <small id={`${id}-name`} className={styles.fieldError}>{t(`tools.mcp.issue.${nameIssue}`)}</small>}
    </label>
    <div className={styles.typeField}><span>{t('tools.mcp.type')}</span>
      <div className={styles.typeSwitch} role="radiogroup" aria-label={t('tools.mcp.transport')} onKeyDown={navigateChoices}>{transports.map((item) => <button key={item.value} type="button" role="radio" aria-checked={cardOn(item.value)} tabIndex={cardOn(item.value) ? 0 : -1} aria-label={item.label} aria-describedby={`${id}-${item.value}`} disabled={disabled} onClick={() => onChange({ ...draft, transport: item.value === 'http' && isRemoteMcp(draft.transport) ? draft.transport : item.value })}>
        <span className={styles.typeIcon}><Icon name={item.icon} size={16} /></span>
        <span className={styles.typeText}><strong>{t(`tools.mcp.transportCard.${item.value}.title`)}<code>{item.label}</code></strong><small id={`${id}-${item.value}`}>{t(`tools.mcp.transportCard.${item.value}.detail`)}</small></span>
        <span className={styles.typeCheck} aria-hidden="true"><Icon name="check" size={12} strokeWidth={3} /></span>
      </button>)}</div>
      {isRemoteMcp(draft.transport) && <div className={styles.remoteKind} role="radiogroup" aria-label={t('tools.mcp.remoteKind')} onKeyDown={navigateChoices}>{(['http', 'sse'] as const).map((kind) => <button key={kind} type="button" role="radio" aria-checked={draft.transport === kind} tabIndex={draft.transport === kind ? 0 : -1} disabled={disabled} onClick={() => onChange({ ...draft, transport: kind })}>{t('tools.mcp.transportName.' + kind)}</button>)}</div>}
      {draft.transport === 'sse' && <p className={styles.legacyNote} role="note">{t('tools.mcp.sseNote')}</p>}
    </div>
    {draft.transport === 'stdio' ? <>
      <label className={styles.field}>{t('tools.mcp.command')}
        <input className={styles.mono} aria-label={t('tools.mcp.command')} aria-invalid={!!commandIssue || undefined} aria-describedby={commandIssue ? `${id}-command` : undefined} value={draft.command} disabled={disabled} spellCheck={false} autoComplete="off" onChange={(event) => onChange({ ...draft, command: event.target.value })} placeholder={t('tools.mcp.commandPlaceholder')} />
        {commandIssue && <small id={`${id}-command`} className={styles.fieldError}>{t(`tools.mcp.issue.${commandIssue}`)}</small>}
      </label>
      <KeyValueRows single label={t('tools.mcp.args')} rows={draft.args.length ? draft.args.map((value) => ({ key: '', value })) : [{ key: '', value: '' }]} disabled={disabled} onChange={(rows) => onChange({ ...draft, args: rows.map((row) => row.value) })} valuePlaceholder={t('tools.mcp.argPlaceholder')} />
      <label className={styles.field}>{t('tools.mcp.cwd')}
        <input className={styles.mono} aria-label={t('tools.mcp.cwd')} value={draft.cwd ?? ''} disabled={disabled} spellCheck={false} autoComplete="off" onChange={(event) => onChange({ ...draft, cwd: event.target.value })} placeholder={t('tools.mcp.cwdPlaceholder')} />
      </label>
      {preview && <div className={styles.preview}>
        <span className={styles.previewLabel}><Icon name="terminal" size={13} />{t('tools.mcp.commandPreview')}</span>
        <code>{preview}</code>
        {cwd && <small className={styles.previewCwd}><span>{t('tools.mcp.cwd')}</span><code>{cwd}</code></small>}
        <button type="button" className={styles.previewCopy} data-copied={copied || undefined} aria-label={copied ? t('tools.mcp.commandCopied') : t('tools.mcp.copyCommand')} title={t('tools.mcp.copyCommand')} onClick={() => void writeClipboard(preview).then(ok => setCopied(ok))}><Icon name={copied ? 'check' : 'copy'} size={14} /></button>
      </div>}
      <KeyValueRows maskSensitive label={t('tools.mcp.env')} rows={envRows} disabled={disabled} onChange={onEnvRowsChange} keyPlaceholder={t('tools.mcp.envKeyPlaceholder')} valuePlaceholder={t('tools.mcp.envValuePlaceholder')} />
    </> : <>
      <label className={styles.field}>URL
        <input className={styles.mono} aria-label={t('tools.mcp.urlAria')} aria-invalid={!!urlIssue || undefined} aria-describedby={urlIssue ? `${id}-url` : undefined} value={draft.url} disabled={disabled} spellCheck={false} autoComplete="off" inputMode="url" onBlur={() => setUrlBlurred(true)} onChange={(event) => onChange({ ...draft, url: event.target.value })} placeholder={t('tools.mcp.urlPlaceholder')} />
        {urlIssue && <small id={`${id}-url`} className={styles.fieldError}>{t(`tools.mcp.issue.${urlIssue}`)}</small>}
      </label>
      <KeyValueRows maskSensitive label={t('tools.mcp.headers')} rows={headerRows} disabled={disabled} onChange={onHeaderRowsChange} keyPlaceholder={t('tools.mcp.headerKeyPlaceholder')} valuePlaceholder={t('tools.mcp.headerValuePlaceholder')} />
    </>}
  </div>;
}
