import { useEffect, useState } from 'react';
import { finishedPlanLabel } from '@cliora/features/sessions/acp/timelineModel';
import { useMobileI18n } from '../../i18n/mobileI18n';
import {
  evaluatePermissionProfileSwitch,
  resolveSessionPermissionProfile,
  summarizeContextUsage,
  type CapabilitySet,
  type PermissionProfileValue,
} from '../../models/companionModels';
import type { AcpSessionSnapshot } from '../../types/companion';
import { BottomSheet } from '../BottomSheet';
import { Button, ListGroup, ListRow, Select, SwitchRow } from '../ui';
import { SettingRow } from './SettingRow';
import styles from './SessionMenu.module.css';

const MODES: readonly PermissionProfileValue[] = ['manual', 'workspace_safe', 'auto_yolo'];

type SessionMenuProps = {
  open: boolean;
  snapshot: AcpSessionSnapshot;
  title: string;
  /** The CLI and the project: they are not repeated on the page. */
  subtitle: string;
  live: boolean;
  changes: number;
  turnCount: number;
  capabilities: CapabilitySet;
  busy: boolean;
  onClose: () => void;
  onOpenChanges: () => void;
  onOpenFiles?: () => void;
  onSearch: () => void;
  onOpenOutline: () => void;
  onShowPlan: () => void;
  onRename: (title: string) => void;
  onPermissionMode: (mode: PermissionProfileValue) => void;
  onFork?: () => void;
  onCompact: () => void;
  /** Present for an ended conversation that can also be resumed. */
  onReconnect?: () => void;
  onToggleArchive: () => void;
  onCloseSession: () => void;
  /** A choice of this phone, so a read-only one has it too. */
  muted: boolean;
  onMute: (muted: boolean) => void;
};

/** Everything about a conversation that is not reading or answering. */
export function SessionMenu({
  open,
  snapshot,
  title,
  subtitle,
  live,
  changes,
  turnCount,
  capabilities,
  busy,
  onClose,
  onOpenChanges,
  onOpenFiles,
  onSearch,
  onOpenOutline,
  onShowPlan,
  onRename,
  onPermissionMode,
  onFork,
  onCompact,
  onReconnect,
  onToggleArchive,
  onCloseSession,
  muted,
  onMute,
}: SessionMenuProps) {
  const { t } = useMobileI18n();
  const [step, setStep] = useState<'menu' | 'rename' | 'close'>('menu');
  const [name, setName] = useState('');

  useEffect(() => {
    if (open) setStep('menu');
  }, [open]);

  const mode = resolveSessionPermissionProfile(snapshot);
  const manage = capabilities.canManageSession && !busy;
  const planLabel = finishedPlanLabel(snapshot);
  const contextUsage = summarizeContextUsage(snapshot.info?.usage);
  const canFork = live && Boolean(snapshot.agent?.sessionCapabilities?.fork) && Boolean(onFork);
  const menuSubtitle = contextUsage
    ? `${subtitle} · ${t('chat.contextUsage', {
        percent: contextUsage.percent,
        used: contextUsage.usedLabel,
        size: contextUsage.sizeLabel,
      })}`
    : subtitle;
  const then = (action: () => void) => () => {
    onClose();
    action();
  };

  if (step === 'rename') {
    return (
      <BottomSheet open={open} onClose={() => setStep('menu')} title={t('chat.rename')} testId="session-rename-sheet">
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && manage) onRename(name.trim());
          }}
        >
          <input
            className={styles.input}
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-label={t('chat.renamePlaceholder')}
            autoFocus
            enterKeyHint="done"
            data-testid="session-rename-input"
          />
          <Button type="submit" variant="primary" block disabled={!manage || !name.trim()} data-testid="session-rename-save-btn">
            {t('common.save')}
          </Button>
        </form>
      </BottomSheet>
    );
  }

  if (step === 'close') {
    return (
      <BottomSheet
        open={open}
        onClose={() => setStep('menu')}
        title={t('chat.closeQuestion')}
        role="alertdialog"
        testId="session-close-sheet"
      >
        <div className={styles.form}>
          <p className={styles.text}>{t('chat.closeConfirm')}</p>
          <Button variant="danger" block disabled={!manage} onClick={onCloseSession} data-testid="menu-confirm-close-btn">
            {t('chat.closeSession')}
          </Button>
        </div>
      </BottomSheet>
    );
  }

  return (
    <BottomSheet open={open} onClose={onClose} title={title} subtitle={menuSubtitle} testId="session-menu-sheet">
      <ListGroup>
        <ListRow
          title={t('chat.changesAndGit')}
          end={changes > 0 ? t('chat.fileCount', { count: changes }) : undefined}
          onClick={then(onOpenChanges)}
          testId="menu-action-changes"
        />
        {onOpenFiles && (
          <ListRow
            title={t('files.browse')}
            onClick={then(onOpenFiles)}
            testId="menu-action-files"
          />
        )}
        <ListRow title={t('chat.search')} onClick={then(onSearch)} testId="menu-action-search" />
        {turnCount > 0 && (
          <ListRow
            title={t('chat.outline')}
            end={t('chat.outlineCount', { count: turnCount })}
            onClick={then(onOpenOutline)}
            testId="menu-action-outline"
          />
        )}
        {planLabel && <ListRow title={t('chat.plan')} end={planLabel} onClick={then(onShowPlan)} testId="menu-action-plan" />}
      </ListGroup>
      <ListGroup>
        <SwitchRow title={t('chat.mute')} note={t('chat.muteHint')} checked={muted} onChange={onMute} testId="menu-action-mute" />
      </ListGroup>
      {capabilities.isReadOnly ? null : (
        <>
          <ListGroup>
            <ListRow
              title={t('chat.rename')}
              disabled={!manage}
              onClick={() => {
                setName(title);
                setStep('rename');
              }}
              testId="menu-action-rename"
            />
            <SettingRow name={t('chat.permissionMode')}>
              <Select
                label={t('chat.permissionMode')}
                value={mode}
                disabled={busy || !capabilities.canControl}
                options={MODES.map((value) => {
                  const check = evaluatePermissionProfileSwitch({
                    current: mode,
                    target: value,
                    capabilities,
                    locked: Boolean(snapshot.permissionProfileLocked),
                    autoApproveToggle: snapshot.autoApproveToggle,
                  });
                  return {
                    value,
                    label: t(`chat.perm.${value}`),
                    note: check.allowed || value === mode ? t(`chat.perm.${value}.note`)
                      : check.reason === 'high_risk_locked' ? t('chat.perm.needsDesktop')
                        : check.reason === 'locked' ? t('chat.perm.fixed')
                          : check.reason === 'auto_yolo_unsupported' ? t('chat.perm.unsupported')
                            : undefined,
                    disabled: !check.allowed && value !== mode,
                  };
                })}
                onChange={onPermissionMode}
                testId="perm-mode"
              />
            </SettingRow>
            {canFork && (
              <ListRow
                title={t('chat.forkSession')}
                disabled={!manage}
                onClick={onFork}
                testId="menu-action-fork"
              />
            )}
            {live && (
              <ListRow
                title={t('chat.compact')}
                note={contextUsage?.high ? t('chat.compactSuggested', { percent: contextUsage.percent }) : undefined}
                wrapNote={Boolean(contextUsage?.high)}
                disabled={!manage}
                onClick={onCompact}
                testId="menu-action-compact"
              />
            )}
            {onReconnect && <ListRow title={t('chat.endedReconnect')} disabled={!manage} onClick={then(onReconnect)} testId="menu-action-reconnect" />}
            <ListRow
              title={snapshot.archived ? t('chat.unarchive') : t('chat.archive')}
              disabled={!manage}
              onClick={onToggleArchive}
              testId="menu-action-archive"
            />
          </ListGroup>
          {live && (
            <ListGroup>
              <ListRow title={t('chat.closeSession')} danger disabled={!manage} onClick={() => setStep('close')} testId="menu-action-close" />
            </ListGroup>
          )}
        </>
      )}
    </BottomSheet>
  );
}
