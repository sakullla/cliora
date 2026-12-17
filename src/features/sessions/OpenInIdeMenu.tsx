import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { formatFailure } from '../../lib/feedback';
import { native, nativeAvailable } from '../../lib/native';
import type { ExternalIde } from '../../types/launch';
import styles from './OpenInIdeMenu.module.css';

const LAST_IDE_KEY = 'cliora:last-external-ide';

let cachedIdes: ExternalIde[] | null = null;

function readRememberedIde(): string {
  try { return localStorage.getItem(LAST_IDE_KEY) ?? ''; } catch { return ''; }
}

function saveRememberedIde(id: string) {
  try { localStorage.setItem(LAST_IDE_KEY, id); } catch { /* ignore */ }
}

export async function openSessionWithPreferredIde(
  sessionId: string,
  directory: string | null | undefined,
): Promise<{ ok: true; ide: ExternalIde } | { ok: false; ide: ExternalIde | null; error: string }> {
  if (!nativeAvailable) {
    return { ok: false, ide: null, error: 'Native IDE detection is unavailable' };
  }
  const ides = cachedIdes ?? await native.detectExternalIdes().then((rows) => {
    const list = Array.isArray(rows) ? rows : [];
    cachedIdes = list;
    return list;
  }).catch(() => [] as ExternalIde[]);
  const remembered = readRememberedIde();
  const preferred = ides.find((item) => item.id === remembered && item.available)
    ?? ides.find((item) => item.kind === 'ide' && item.available)
    ?? ides.find((item) => item.available)
    ?? null;
  if (!preferred) {
    return { ok: false, ide: null, error: 'No available external IDE detected' };
  }
  try {
    await native.openSessionInIde(sessionId, preferred.id, directory);
    saveRememberedIde(preferred.id);
    return { ok: true, ide: preferred };
  } catch (err) {
    return { ok: false, ide: preferred, error: formatFailure(err, preferred.label, '') };
  }
}

type Props = {
  sessionId: string;
  directory: string;
  compact?: boolean;
  /** When true, omits the header trigger button and renders only the portaled IDE picker popover. */
  headless?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  anchorRef?: RefObject<HTMLElement | null>;
  onFallbackFolder?: () => void;
  onFallbackTerminal?: () => void;
};

export function OpenInIdeMenu({
  sessionId,
  directory,
  compact = false,
  headless = false,
  open: controlledOpen,
  onOpenChange,
  anchorRef,
  onFallbackFolder,
  onFallbackTerminal,
}: Props) {
  const { t } = useTranslation();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const setOpen = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(open) : next;
    if (!isControlled) setUncontrolledOpen(resolved);
    onOpenChange?.(resolved);
  }, [isControlled, onOpenChange, open]);
  const [ides, setIdes] = useState<ExternalIde[]>(() => cachedIdes ?? []);
  const [loading, setLoading] = useState(false);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [rememberedId, setRememberedId] = useState<string>(readRememberedIde);
  const [errorState, setErrorState] = useState<{ ideLabel: string; message: string } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ top: number; left: number } | null>(null);

  const loadIdes = useCallback(async (force = false) => {
    if (!nativeAvailable) return;
    if (!force && cachedIdes) {
      setIdes(cachedIdes);
      return;
    }
    setLoading(true);
    try {
      const detected = await native.detectExternalIdes();
      const list = Array.isArray(detected) ? detected : [];
      cachedIdes = list;
      setIdes(list);
    } catch {
      setIdes([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!nativeAvailable) return;
    if (!cachedIdes) void loadIdes(false);
  }, [loadIdes]);

  useEffect(() => {
    if (open && nativeAvailable && !ides.length) {
      void loadIdes(true);
    }
  }, [open, ides.length, loadIdes]);

  useEffect(() => {
    setErrorState(null);
  }, [sessionId, directory]);

  useLayoutEffect(() => {
    if (!open && !errorState) {
      setBox(null);
      return;
    }
    const place = () => {
      const vw = window.innerWidth;
      const width = Math.min(248, vw - 16);
      const anchor = anchorRef?.current ?? wrapRef.current;
      const rect = anchor?.getBoundingClientRect();
      if (!rect) {
        setBox({ top: 48, left: Math.max(8, vw - width - 12) });
        return;
      }
      const left = Math.max(8, Math.min(rect.right - width, vw - width - 8));
      const top = Math.min(rect.bottom + 6, Math.max(8, window.innerHeight - 240));
      setBox({ top, left });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, errorState, anchorRef]);

  useEffect(() => {
    if (!open && !errorState) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
      setErrorState(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setErrorState(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, errorState, setOpen]);

  const preferred = useMemo(() => {
    return ides.find((item) => item.id === rememberedId && item.available)
      ?? ides.find((item) => item.kind === 'ide' && item.available)
      ?? ides.find((item) => item.available)
      ?? null;
  }, [ides, rememberedId]);

  const editorItems = useMemo(() => ides.filter((item) => item.kind === 'ide'), [ides]);
  const systemItems = useMemo(() => ides.filter((item) => item.kind !== 'ide'), [ides]);

  const launchIde = async (ide: ExternalIde) => {
    if (!ide.available || launchingId) return;
    setLaunchingId(ide.id);
    setErrorState(null);
    try {
      await native.openSessionInIde(sessionId, ide.id, directory);
      saveRememberedIde(ide.id);
      setRememberedId(ide.id);
      setOpen(false);
    } catch (err) {
      setErrorState({
        ideLabel: ide.label,
        message: formatFailure(err, t('sessions.openInIdeFailed', { ide: ide.label, reason: '' }), ''),
      });
      setOpen(true);
    } finally {
      setLaunchingId(null);
    }
  };

  const handlePrimaryClick = () => {
    if (preferred) {
      void launchIde(preferred);
    } else {
      setOpen((v) => !v);
      void loadIdes(true);
    }
  };

  const primaryLabel = preferred ? preferred.label : t('sessions.openInIdeLabel');

  const popover = (open || errorState) ? createPortal(
    <div
      ref={menuRef}
      className={styles.menu}
      role="menu"
      aria-label={t('sessions.openInIdeLabel')}
      data-open-ide-popover=""
      data-workbench-popover="open"
      style={box ? { top: box.top, left: box.left } : { top: 48, right: 12 }}
    >
      {errorState && (
        <div className={styles.errorBox} role="alert" data-open-ide-error="">
          <div className={styles.errorHead}>
            <Icon name="alert" size={13} />
            <span>{t('sessions.openInIdeFailed', { ide: errorState.ideLabel, reason: errorState.message })}</span>
          </div>
          <div className={styles.fallbackRow}>
            {onFallbackFolder && (
              <Button
                size="sm"
                variant="secondary"
                data-open-ide-fallback="folder"
                icon={<Icon name="folderOpen" size={12} />}
                onClick={() => {
                  setErrorState(null);
                  setOpen(false);
                  onFallbackFolder();
                }}
              >
                {t('sessions.openInIdeFallbackFolder')}
              </Button>
            )}
            {onFallbackTerminal && (
              <Button
                size="sm"
                variant="secondary"
                data-open-ide-fallback="terminal"
                icon={<Icon name="terminal" size={12} />}
                onClick={() => {
                  setErrorState(null);
                  setOpen(false);
                  onFallbackTerminal();
                }}
              >
                {t('sessions.openInIdeFallbackTerminal')}
              </Button>
            )}
          </div>
        </div>
      )}

      {loading ? (
        <p className={styles.hint} role="status">{t('sessions.openInIdeDetecting')}</p>
      ) : (
        <>
          {editorItems.length > 0 && (
            <div className={styles.group}>
              <span className={styles.groupLabel}>{t('sessions.openInIdeGroupIde')}</span>
              {editorItems.map((ide) => (
                <button
                  key={ide.id}
                  type="button"
                  role="menuitem"
                  className={styles.item}
                  data-ide-id={ide.id}
                  data-current={ide.id === preferred?.id || undefined}
                  disabled={!ide.available || !!launchingId}
                  onClick={() => void launchIde(ide)}
                >
                  <Icon name="laptop" size={13} />
                  <span className={styles.itemLabel}>{ide.label}</span>
                  {!ide.available && <em className={styles.itemMeta}>{t('sessions.openInIdeUnavailable')}</em>}
                  {ide.available && ide.id === preferred?.id && <Icon name="check" size={12} className={styles.checkIcon} />}
                </button>
              ))}
            </div>
          )}

          {systemItems.length > 0 && (
            <div className={styles.group}>
              <span className={styles.groupLabel}>{t('sessions.openInIdeGroupSystem')}</span>
              {systemItems.map((ide) => (
                <button
                  key={ide.id}
                  type="button"
                  role="menuitem"
                  className={styles.item}
                  data-ide-id={ide.id}
                  disabled={!ide.available || !!launchingId}
                  onClick={() => void launchIde(ide)}
                >
                  <Icon name={ide.kind === 'terminal' ? 'terminal' : 'folderOpen'} size={13} />
                  <span className={styles.itemLabel}>{ide.label}</span>
                  {!ide.available && <em className={styles.itemMeta}>{t('sessions.openInIdeUnavailable')}</em>}
                </button>
              ))}
            </div>
          )}

          {!editorItems.some((item) => item.available) && !systemItems.some((item) => item.available) && (
            <div className={styles.emptyBox}>
              <p className={styles.hint}>{t('sessions.openInIdeNone')}</p>
              <div className={styles.fallbackRow}>
                {onFallbackFolder && (
                  <Button size="sm" variant="ghost" onClick={() => { setOpen(false); onFallbackFolder(); }}>
                    {t('sessions.openInIdeFallbackFolder')}
                  </Button>
                )}
                {onFallbackTerminal && (
                  <Button size="sm" variant="ghost" onClick={() => { setOpen(false); onFallbackTerminal(); }}>
                    {t('sessions.openInIdeFallbackTerminal')}
                  </Button>
                )}
              </div>
            </div>
          )}

          <div className={styles.foot}>
            <IconButton
              size="sm"
              aria-label={t('sessions.openInIdeRefresh')}
              title={t('sessions.openInIdeRefresh')}
              icon={<Icon name="refresh" size={12} />}
              onClick={() => void loadIdes(true)}
            />
            <span className={styles.footHint}>{t('sessions.openInIdeRefresh')}</span>
          </div>
        </>
      )}
    </div>,
    document.body,
  ) : null;

  if (headless) {
    return popover;
  }

  return (
    <div ref={wrapRef} className={styles.wrap} data-open-ide-menu="">
      <div className={styles.split}>
        <button
          type="button"
          className={styles.primaryBtn}
          data-open-ide-primary=""
          data-compact={compact || undefined}
          disabled={!!launchingId}
          title={preferred ? `${t('sessions.openInIdeLabel')}: ${preferred.label}` : t('sessions.openInIdeLabel')}
          aria-label={preferred ? `${t('sessions.openInIdeLabel')}: ${preferred.label}` : t('sessions.openInIdeLabel')}
          onClick={handlePrimaryClick}
        >
          <Icon name="arrowUpRight" size={13} />
          {!compact && <span className={styles.primaryLabel}>{primaryLabel}</span>}
        </button>
        <button
          type="button"
          className={styles.caretBtn}
          data-open-ide-caret=""
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('sessions.openInIdeLabel')}
          title={t('sessions.openInIdeLabel')}
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (next && !ides.length) void loadIdes(true);
          }}
        >
          <Icon name="chevronDown" size={11} />
        </button>
      </div>
      {popover}
    </div>
  );
}
