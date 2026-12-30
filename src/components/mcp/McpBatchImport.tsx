import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { hasMcpIssues, isRemoteMcp, keptMcpArgs, maskMcpArgs, maskMcpCommand, maskMcpUrl, mcpCwdOf, mcpDraftIssues, mcpTransportBadge } from '../../lib/mcp';
import type { McpCommitResult, McpDraft, McpDraftPreview, McpDraftTargetRequest } from '../../types/resources';
import { McpConflictCompare } from './McpConflictCompare';
import { GuideDialog } from '../GuideDialog';
import { Icon } from '../Icon';
import { Badge, Button } from '../ui';
import { batchWrites, coversBatchTargets, pendingBatchTargets, recordBatchResult } from './mcpBatchModel';
import styles from './McpBatchImport.module.css';

function failure(error: unknown) {
  return error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
}

/** Parse diagnostics are fixed. Name validation updates with the editable field. */
export type McpBatchItem = { key: string; draft: McpDraft; blocked?: string; generatedName?: boolean };
type Row = McpBatchItem & {
  selected: boolean;
  preview: McpDraftPreview | null;
  replace: boolean;
  result: McpCommitResult | null;
  error: string;
  pending: boolean;
};
type Progress = { phase: 'preview' | 'commit'; index: number; total: number };

export function McpBatchImport({
  items, reservedNames = [], hint, targetPicker, targets, targetName, onPreview, onCommit,
  onBack, onClose, onFinish, onDefinitionSaved, onRefresh,
}: {
  items: McpBatchItem[];
  reservedNames?: string[];
  hint: string;
  targetPicker?: ReactNode;
  targets: McpDraftTargetRequest[];
  targetName: (toolId: string) => string;
  onPreview: (draft: McpDraft, targets: McpDraftTargetRequest[]) => Promise<McpDraftPreview>;
  onCommit: (draft: McpDraft, targets: McpDraftTargetRequest[]) => Promise<McpCommitResult>;
  onBack: () => void;
  onClose: () => void;
  onFinish: () => void;
  onDefinitionSaved: (result: McpCommitResult) => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  // Keep the opening snapshot. An entry we just saved must not block its own retry.
  const [reserved] = useState(() => new Set(reservedNames));
  function issueOf(row: Row, names: Map<string, string>) {
    if (row.result) return '';
    if (row.blocked) return row.blocked;
    const issues = mcpDraftIssues(row.draft);
    if (hasMcpIssues(issues)) return Object.values(issues).map(value => t('tools.mcp.issue.' + value)).join(' ');
    const name = row.draft.name.trim();
    return reserved.has(name) || names.get(name) !== row.key ? t('tools.mcp.batchDuplicate', { name }) : '';
  }
  function indexNames(list: Row[]) {
    const names = new Map<string, string>();
    for (const row of list) {
      const name = row.draft.name.trim();
      if (row.result || !names.has(name)) names.set(name, row.key);
    }
    return names;
  }
  const [rows, setRows] = useState<Row[]>(() => {
    const initial = items.map((item): Row => ({ ...item, selected: false, preview: null, replace: false, result: null, error: '', pending: false }));
    const names = indexNames(initial);
    return initial.map(row => ({ ...row, selected: !issueOf(row, names) }));
  });
  const [progress, setProgress] = useState<Progress | null>(null);
  const busy = !!progress;
  const writing = progress?.phase === 'commit';
  const mounted = useRef(true);
  const generation = useRef(0);
  const committing = useRef(false);
  const targetsKey = JSON.stringify(targets);
  const lastTargets = useRef(targetsKey);
  const names = indexNames(rows);
  const issues = new Map(rows.map(row => [row.key, issueOf(row, names)]));
  const complete = (row: Row) => !!row.result && coversBatchTargets(targets, row.result.targets)
    && row.result.targets.every(target => target.status === 'written');
  const selectable = (row: Row) => !complete(row) && !issues.get(row.key);
  const eligible = rows.filter(selectable);
  const selected = eligible.filter(row => row.selected);
  const ready = (row: Row) => !!row.preview && !row.error
    && batchWrites(pendingBatchTargets(targets, row.result), row.preview, row.replace) !== null;
  const confirmable = selected.filter(ready);
  const done = rows.filter(complete).length;
  const saved = rows.some(row => row.result);
  const finished = done === rows.length;
  const canConfirm = confirmable.length > 0 && confirmable.length === selected.length;
  const needsPreview = selected.some(row => !row.preview || !!row.error ||
    row.preview.targets.some(target => target.status !== 'ready' && target.status !== 'conflict'));
  const allChecked = !!eligible.length && selected.length === eligible.length;
  const mixed = !allChecked && selected.length > 0;

  function patch(key: string, value: Partial<Row>) {
    setRows(current => current.map(row => row.key === key ? { ...row, ...value } : row));
  }
  function markRows(keys: Set<string>) {
    setRows(current => current.map(row => {
      const selected = keys.has(row.key);
      return row.selected === selected ? row : { ...row, selected, replace: false };
    }));
  }
  function rename(row: Row, name: string) {
    patch(row.key, { draft: { ...row.draft, name }, generatedName: false, selected: true, preview: null, replace: false, error: '' });
  }
  async function preview() {
    if (committing.current || !selected.length) return;
    const request = ++generation.current;
    const valid = () => mounted.current && generation.current === request;
    for (const [index, row] of selected.entries()) {
      if (!valid()) return;
      setProgress({ phase: 'preview', index: index + 1, total: selected.length });
      patch(row.key, { pending: true, error: '', preview: null, replace: false });
      const pending = pendingBatchTargets(targets, row.result);
      try {
        const value = await onPreview({
          ...row.draft, name: row.draft.name.trim(), args: keptMcpArgs(row.draft.args), cwd: mcpCwdOf(row.draft),
        }, pending);
        if (!valid()) return;
        if (!coversBatchTargets(pending, value.targets)) throw new Error(t('tools.mcp.batchTargetChanged'));
        patch(row.key, { preview: value, pending: false });
      } catch (error) {
        if (!valid()) return;
        patch(row.key, { error: failure(error), pending: false });
      }
    }
    if (valid()) setProgress(null);
  }
  const autoPreviewed = useRef(false);
  useEffect(() => {
    mounted.current = true;
    if (!autoPreviewed.current) {
      autoPreviewed.current = true;
      void preview();
    }
    return () => { mounted.current = false; };
  }, []);
  // Changing destinations never carries an old overwrite consent across contexts.
  useLayoutEffect(() => {
    if (lastTargets.current === targetsKey) return;
    lastTargets.current = targetsKey;
    generation.current++;
    if (!committing.current) setProgress(null);
    setRows(current => current.map(row => ({
      ...row, preview: null, replace: false, error: '', pending: false,
    })));
  }, [targetsKey]);

  async function commit() {
    if (busy || committing.current || !canConfirm) return;
    committing.current = true;
    let changed = false;
    try {
      for (const [index, row] of confirmable.entries()) {
        if (!mounted.current || targetsKey !== lastTargets.current) break;
        const writes = row.preview && batchWrites(pendingBatchTargets(targets, row.result), row.preview, row.replace);
        if (!row.preview || !writes) continue;
        setProgress({ phase: 'commit', index: index + 1, total: confirmable.length });
        patch(row.key, { pending: true, error: '' });
        try {
          const result = await onCommit(row.preview.draft, writes);
          if (!mounted.current) break;
          const next = recordBatchResult(row.draft, row.result, result);
          const success = coversBatchTargets(writes, result.targets) && result.targets.every(target => target.status === 'written');
          patch(row.key, {
            ...next, selected: !success, preview: null, replace: false, pending: false,
            error: success ? '' : t('tools.mcp.partialFailed'),
          });
          changed = true;
          onDefinitionSaved(result);
        } catch (error) {
          if (mounted.current) patch(row.key, { error: failure(error), preview: null, replace: false, pending: false });
        }
      }
    } finally {
      committing.current = false;
      if (mounted.current) {
        setProgress(null);
        if (changed) onRefresh();
      }
    }
  }

  const canFinish = finished || (done > 0 && !selected.length);
  const count = progress?.total ?? selected.length;
  const footer = <>
    {!finished && <Button disabled={writing} onClick={onBack}>{t('library.resources.back')}</Button>}
    <span className={styles.summary} role="status">
      {progress
        ? t(progress.phase === 'commit' ? 'tools.mcp.batchWriting' : 'tools.mcp.batchChecking', progress)
        : t('tools.mcp.batchSummary', { selected: selected.length, done, total: rows.length })}
    </span>
    <span className="dialog-footer-gap" />
    {!busy && confirmable.length > 0 && !canConfirm && <Button
      onClick={() => markRows(new Set(confirmable.map(row => row.key)))}
    >{t('tools.mcp.batchSelectReady', { count: confirmable.length })}</Button>}
    {canFinish && !busy
      ? <Button variant="primary" data-dialog-save onClick={onFinish}>{t('tools.mcp.batchFinish')}</Button>
      : (writing || !busy && selected.length > 0 && !needsPreview)
        ? <Button variant="primary" data-dialog-save disabled={busy || !canConfirm} onClick={() => void commit()}>{t('tools.mcp.batchConfirm', { count })}</Button>
        : <Button variant="primary" data-dialog-save disabled={busy || !selected.length || !needsPreview} onClick={() => void preview()}>{t('tools.mcp.batchPreview', { count })}</Button>}
  </>;

  return <GuideDialog
    wide open title={t('tools.mcp.batchTitle')} hint={hint}
    closeDisabled={writing} onClose={canFinish ? onFinish : onClose} footer={footer}
  >
    <div className={styles.batch}>
      {targetPicker && <fieldset className={styles.destinations} disabled={busy || saved}>
        {targetPicker}
        {saved && !finished && <p className={styles.lock}>{t('tools.mcp.batchLocked')}</p>}
      </fieldset>}
      <div className={styles.controls}>
        <label>
          <input
            type="checkbox"
            ref={node => { if (node) node.indeterminate = mixed; }}
            checked={allChecked}
            disabled={busy || !eligible.length}
            onChange={() => markRows(new Set(allChecked ? [] : eligible.map(row => row.key)))}
          />
          {t('tools.mcp.batchChooseAll')}
        </label>
        <span className={styles.intro}>
          {!busy && !canConfirm && selected.length > 0 && selected.some(row => row.error || row.preview && !ready(row))
            ? t('tools.mcp.batchResolve')
            : t('tools.mcp.batchIntro')}
        </span>
      </div>
      <ul className={styles.list} aria-label={t('tools.mcp.batchList')}>{rows.map((row, index) => {
        const issue = issues.get(row.key);
        const conflicts = row.preview?.targets.filter(target => target.status === 'conflict') ?? [];
        const unavailable = row.preview?.targets.filter(target => target.status === 'unsupported' || target.status === 'failed') ?? [];
        const written = complete(row);
        const partial = !!row.result && !written;
        const blocked = !row.result && (!!row.error || unavailable.length > 0);
        const remote = isRemoteMcp(row.draft.transport);
        const args = keptMcpArgs(row.draft.args);
        const cwd = mcpCwdOf(row.draft);
        const label = row.draft.name || t('tools.mcp.batchUnnamed', { index: index + 1 });
        const conflict = conflicts.length > 0 && !row.replace;
        const state = row.pending ? 'pending' : written ? 'written' : blocked || partial && !row.preview ? 'failed'
          : issue || conflict ? 'attention' : row.preview ? 'ready' : 'waiting';
        return <li className={styles.item} key={row.key} data-state={state}>
          <div className={styles.rowHead}>
            <label className={styles.choose}>
              <input
                type="checkbox"
                aria-label={t('tools.mcp.batchSelect', { name: label })}
                checked={row.selected && !issue}
                disabled={busy || !!issue || written}
                onChange={event => patch(row.key, { selected: event.target.checked, replace: false })}
              />
              {row.result ? <strong>{label}</strong> : <span>{t('tools.mcp.batchNameLabel')}</span>}
            </label>
            {!row.result && <input
              className={styles.name}
              aria-label={t('tools.mcp.batchNameAria', { index: index + 1 })}
              aria-invalid={!!issue || undefined}
              value={row.draft.name}
              disabled={busy}
              spellCheck={false}
              autoComplete="off"
              onChange={event => rename(row, event.target.value)}
            />}
            <span className={styles.transport} title={t('tools.mcp.transportName.' + row.draft.transport)}>{mcpTransportBadge(row.draft.transport)}</span>
            <Badge
              className={styles.state}
              data-preview-state={blocked ? 'unavailable' : undefined}
              tone={state === 'written' ? 'success' : state === 'failed' ? 'danger' : state === 'attention' ? 'warning' : state === 'ready' ? 'accent' : 'neutral'}
            >{row.pending ? t('tools.mcp.batchPending') : written ? t('tools.mcp.batchDone')
                : issue ? t('tools.mcp.batchNeedsInput') : blocked ? t('library.mcpBatch.unavailable')
                : conflict ? t('tools.mcp.batchConflict') : unavailable.length ? t('tools.mcp.batchFailed')
                : row.preview ? t('tools.mcp.batchReady') : partial ? t('tools.mcp.batchPartial') : t('tools.mcp.batchWaiting')}</Badge>
          </div>
          {row.generatedName && !row.result && <p className={styles.note}>{t('tools.mcp.batchNameDefault')}</p>}
          <dl className={styles.review} aria-label={t('tools.mcp.batchReview')}>
            {remote ? <div><dt>{t('tools.mcp.urlAria')}</dt><dd><code>{maskMcpUrl(row.draft.url.trim()) || '—'}</code></dd></div> : <>
              <div><dt>{t('tools.mcp.command')}</dt><dd><code>{maskMcpCommand(row.draft.command.trim()) || '—'}</code></dd></div>
              {args.length > 0 && <div><dt>{t('library.mcpBatch.argsReadOnly')}</dt><dd><ol>{maskMcpArgs(args).map((arg, argIndex) => <li key={argIndex}><code>{arg}</code></li>)}</ol></dd></div>}
              {cwd && <div><dt>{t('tools.mcp.cwd')}</dt><dd><code>{cwd}</code></dd></div>}
            </>}
          </dl>
          {issue && <p className={styles.error}>{issue}</p>}
          {row.error && <p className={styles.error} role="alert">{row.error}</p>}
          {unavailable.map((target, targetIndex) => <p className={styles.error} key={targetIndex}>
            <strong>{targetName(target.toolId)}</strong> · {target.detail || t('library.mcpBatch.unavailable')}
          </p>)}
          {conflicts.length > 0 && <div className={styles.conflicts}>
            {conflicts.map((target, targetIndex) => <McpConflictCompare
              key={targetIndex}
              title={targetName(target.toolId)}
              banner={target.detail || undefined}
              target={target}
            />)}
            <label className={styles.replace}>
              <input type="checkbox" checked={row.replace} disabled={busy || !row.selected} onChange={event => patch(row.key, { replace: event.target.checked })} />
              {t('tools.mcp.batchReplace')}
            </label>
          </div>}
          {row.result && <div className={styles.results} aria-label={t('tools.mcp.batchResults', { name: row.result.definition.name })}>
            <p role="status"><Icon name="check" size={13} />{t('tools.mcp.batchSaved', { name: row.result.definition.name })}</p>
            {row.result.targets.map((target, targetIndex) => <p key={targetIndex} data-status={target.status}>
              <strong>{targetName(target.toolId)}</strong>
              {target.status === 'written' ? t('tools.mcp.batchWritten') : t('tools.mcp.batchTargetFailed', { detail: target.detail })}
            </p>)}
          </div>}
        </li>;
      })}</ul>
    </div>
  </GuideDialog>;
}
