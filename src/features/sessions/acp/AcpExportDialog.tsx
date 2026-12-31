import { useEffect, useMemo, useRef, useState } from 'react';
import { save as saveFileDialog } from '@tauri-apps/plugin-dialog';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../../components/GuideDialog';
import { Icon } from '../../../components/Icon';
import { Button } from '../../../components/ui';
import { writeClipboard } from '../../../lib/clipboard';
import { acp } from '../../../lib/native';
import type { AcpSessionSnapshot } from '../../../types/acp';
import { formatAcpMarkdown, suggestedExportFilename } from './acpExport';
import { visibleControls } from './acpView';
import styles from './acpComposer.module.css';
import { errorMessage } from '../../../lib/feedback';

const PREVIEW_MAX_CHARS = 12_000;

function errorText(value: unknown): string {
  return errorMessage(value);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Dialog for exporting an ACP conversation to sanitized Markdown (R9).
 *
 * Allows choosing whether to include thinking blocks and tool call summaries,
 * saving directly to a `.md` file via `safe_fs`-validated `acp_export_markdown`
 * or copying to the clipboard. Secret placeholders (`{{cliora-secret:<uuid>}}`)
 * remain unexpanded and credentials/diagnostics are excluded.
 */
export function AcpExportDialog({
  open,
  snapshot,
  toolName,
  branch = null,
  onClose,
  onExportFile,
  onPickDestination,
}: {
  open: boolean;
  snapshot: AcpSessionSnapshot;
  toolName: string;
  branch?: string | null;
  onClose: () => void;
  /** Optional override for writing the exported Markdown file (defaults to `acp.exportMarkdown`). */
  onExportFile?: (destination: string, content: string) => Promise<void>;
  /** Optional override for picking the destination path (defaults to `@tauri-apps/plugin-dialog` `save`). */
  onPickDestination?: (defaultPath: string) => Promise<string | null>;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.language || '').toLowerCase().startsWith('zh');
  const [includeThinking, setIncludeThinking] = useState(false);
  const [includeTools, setIncludeTools] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copyState, setCopyState] = useState<'' | 'copied' | 'failed'>('');
  const [savedPath, setSavedPath] = useState('');
  const [error, setError] = useState('');
  const savingRef = useRef(false);
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);
  useEffect(() => {
    if (!open) {
      savingRef.current = false;
      setSaving(false);
      setCopyState('');
      setSavedPath('');
      setError('');
    }
  }, [open]);

  const markdown = useMemo(
    () => (open
      ? formatAcpMarkdown(snapshot, {
        toolName,
        branch,
        includeThinking,
        includeTools,
        locale: isZh ? 'zh' : 'en',
      })
      : ''),
    [open, snapshot, toolName, branch, includeThinking, includeTools, isZh],
  );

  const byteSize = useMemo(() => (markdown ? new TextEncoder().encode(markdown).length : 0), [markdown]);
  const previewText = markdown.length > PREVIEW_MAX_CHARS
    ? `${markdown.slice(0, PREVIEW_MAX_CHARS)}\n\n${isZh ? '…（预览已截断，保存或复制将包含完整内容）' : '... (preview truncated; saving or copying uses the full output)'}`
    : markdown;

  function handleCopy() {
    setError('');
    // Run writeClipboard synchronously inside the click handler for WebKit user-activation rules.
    void writeClipboard(markdown).then((ok) => {
      setCopyState(ok ? 'copied' : 'failed');
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopyState(''), 1800);
    });
  }

  async function handleSave() {
    if (savingRef.current || saving) return;
    savingRef.current = true;
    setSaving(true);
    setError('');
    setSavedPath('');
    try {
      const defaultPath = suggestedExportFilename(snapshot, toolName);
      const destination = onPickDestination
        ? await onPickDestination(defaultPath)
        : await saveFileDialog({
          title: isZh ? '导出为 Markdown' : 'Export as Markdown',
          defaultPath,
          filters: [{ name: 'Markdown', extensions: ['md'] }],
        });
      // User cancelled the native save dialog: exit silently with no error and no overwrite.
      if (!destination) return;
      if (onExportFile) await onExportFile(destination, markdown);
      else await acp.exportMarkdown(destination, markdown);
      setSavedPath(destination);
    } catch (value) {
      setError(errorText(value));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const title = isZh ? `导出 ${toolName} 对话` : `Export ${toolName} conversation`;
  const hint = isZh
    ? '生成结构化 Markdown 文档，可保存为 .md 文件或复制到剪贴板。'
    : 'Generate structured Markdown to save as a .md file or copy to the clipboard.';
  const copyLabel = copyState === 'copied'
    ? t('sessions.acpCopied')
    : copyState === 'failed'
      ? t('sessions.acpCopyFailed')
      : (isZh ? '复制到剪贴板' : 'Copy to clipboard');

  return <GuideDialog open={open} wide title={title} hint={hint} closeDisabled={saving} onClose={onClose}>
    <div className={styles.exportDialog} data-acp-export-dialog="">
      <div className={styles.exportOptions}>
        <label className={styles.exportOption}>
          <input
            type="checkbox"
            checked={includeThinking}
            disabled={saving}
            data-acp-export-thinking=""
            onChange={(event) => {
              setIncludeThinking(event.currentTarget.checked);
              setSavedPath('');
            }}
          />
          <span>{isZh ? '包含思考过程（Thinking 折叠块）' : 'Include thinking blocks'}</span>
        </label>
        <label className={styles.exportOption}>
          <input
            type="checkbox"
            checked={includeTools}
            disabled={saving}
            data-acp-export-tools=""
            onChange={(event) => {
              setIncludeTools(event.currentTarget.checked);
              setSavedPath('');
            }}
          />
          <span>{isZh ? '包含工具调用摘要与输出' : 'Include tool call summaries & outputs'}</span>
        </label>
      </div>

      <p className={styles.exportNotice} data-acp-export-security="">
        <Icon name="shield" size={13} />
        <span>
          {isZh
            ? '安全脱敏：保留 {{cliora-secret:...}} 占位符原样，不展开任何密钥明文，也不导出诊断日志、凭据或原始二进制附件。'
            : 'Sanitized export: preserves {{cliora-secret:...}} placeholders verbatim without resolving secrets, and excludes credentials, diagnostics, and binary attachments.'}
        </span>
      </p>

      <div className={styles.exportMeta}>
        <span>{isZh ? 'Markdown 预览' : 'Markdown preview'}</span>
        <span className={styles.exportSize}>{formatByteSize(byteSize)}</span>
      </div>

      <pre className={styles.exportPreview} tabIndex={0} data-acp-export-preview="">
        {previewText}
      </pre>

      {error && <p className={styles.historyError} role="alert" data-acp-export-error="">{visibleControls(error)}</p>}
      {savedPath && !error && <p className={styles.exportStatus} role="status" data-acp-export-saved="">
        <Icon name="check" size={13} />
        <span>{isZh ? `已保存至 ${visibleControls(savedPath)}` : `Saved to ${visibleControls(savedPath)}`}</span>
      </p>}

      <div className={styles.exportActions}>
        <Button
          size="sm"
          variant="secondary"
          disabled={saving || !markdown}
          data-acp-export-copy=""
          data-copy-result={copyState || undefined}
          icon={<Icon name={copyState === 'copied' ? 'check' : 'copy'} size={13} />}
          onClick={handleCopy}
        >
          {copyLabel}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={saving || !markdown}
          data-acp-export-save=""
          icon={<Icon name="download" size={13} />}
          onClick={() => void handleSave()}
        >
          {saving ? (isZh ? '正在保存…' : 'Saving…') : (isZh ? '保存为 .md 文件' : 'Save as .md file')}
        </Button>
      </div>
    </div>
  </GuideDialog>;
}
