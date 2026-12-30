import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import {
  cancelNativeQrScan,
  isWebCompanionRuntime,
  mobileApi,
  normalizeCommandError,
  openNativeCameraSettings,
  redeemPairingShortCode,
  triggerNativeQrScan,
  type PairingOrigin,
} from '../lib/mobileClient';
import {
  classifyPairingError,
  classifyPairingInput,
  formatRemainingCountdown,
  isLanOnlyEndpoints,
} from '../models/companionModels';
import type {
  ActiveSessionRoute,
  NativeCapabilities,
  PairingTicketPreview,
  PairOutcome,
} from '../types/companion';
import { BottomSheet } from './BottomSheet';
import { readTextFromClipboard } from './clipboard';
import { createWebQrScanner } from '../lib/webQrScanner';
import { IconCamera, IconCopy, IconImage, IconLock, IconX } from './Icons';
import { Button, IconButton } from './ui';
import styles from './PairingSheet.module.css';

type PairingSheetProps = {
  pairingOrigin: PairingOrigin | null;
  open: boolean;
  defaultDeviceName: string;
  capabilities: NativeCapabilities | null;
  /** A link that was opened or scanned outside this sheet. It pairs nothing before the user confirms. */
  initialUri?: string | null;
  /** The conversation that link leads to. */
  initialTarget?: ActiveSessionRoute | null;
  onClose: () => void;
  onPaired: (outcome: PairOutcome, targetRoute?: ActiveSessionRoute | null) => void;
};

/** Mounted anew for every opening, so that nothing of an earlier link is left. */
export function PairingSheet({
  pairingOrigin,
  open,
  defaultDeviceName,
  capabilities,
  initialUri,
  initialTarget,
  onClose,
  onPaired,
}: PairingSheetProps) {
  const { t } = useMobileI18n();
  const [uri, setUri] = useState(() => initialUri ?? '');
  const [preview, setPreview] = useState<PairingTicketPreview | null>(null);
  const [scanNotice, setScanNotice] = useState<string | null>(null);
  const [cameraDenied, setCameraDenied] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [readingPhoto, setReadingPhoto] = useState(false);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [webScanning, setWebScanning] = useState(false);
  /** Why the code in the field cannot be used. It lasts until another check, which every input starts. */
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkRound, setCheckRound] = useState(0);
  /** Why the last attempt to connect failed. */
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const pasteSerial = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);
  const webVideoRef = useRef<HTMLVideoElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const webStreamRef = useRef<MediaStream | null>(null);
  const webTimerRef = useRef<number | null>(null);
  const webActiveRef = useRef(false);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const reqIdRef = useRef(0);
  /** The conversation a redeemed short code or an opened link leads to; it belongs to that link only. */
  const linkRef = useRef<{ uri: string; target: ActiveSessionRoute | null } | null>(
    initialUri ? { uri: initialUri, target: initialTarget ?? null } : null,
  );

  const stopWebScanner = useCallback(() => {
    reqIdRef.current += 1;
    webActiveRef.current = false;
    if (webTimerRef.current !== null) {
      window.clearTimeout(webTimerRef.current);
      webTimerRef.current = null;
    }
    const stream = webStreamRef.current;
    webStreamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    if (webVideoRef.current) {
      try {
        webVideoRef.current.pause();
      } catch {
        // ignore
      }
      webVideoRef.current.srcObject = null;
    }
    if (mountedRef.current) {
      setWebScanning(false);
      setReadingPhoto(false);
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopWebScanner();
    };
  }, [stopWebScanner]);

  useEffect(() => {
    if (!open) stopWebScanner();
  }, [open, stopWebScanner]);

  useEffect(() => {
    if (!webScanning || !webStreamRef.current || !webVideoRef.current) return;
    const requestId = reqIdRef.current;
    const failed = () => {
      if (reqIdRef.current !== requestId) return;
      stopWebScanner();
      setScanNotice(t('pair.scanFailed'));
    };
    try {
      webVideoRef.current.srcObject = webStreamRef.current;
      void webVideoRef.current.play().catch(failed);
    } catch {
      failed();
    }
  }, [webScanning, stopWebScanner, t]);

  const shortCodeAllowed = pairingOrigin === 'web';
  const classified = useMemo(() => classifyPairingInput(uri), [uri]);
  const unsupportedCode = classified.kind === 'short_code' && pairingOrigin !== null && !shortCodeAllowed;
  const partial = shortCodeAllowed && classified.kind === 'unknown'
    && /^(?:[a-z0-9]{1,3}|[a-z0-9]{4}[-\s]?[a-z0-9]{0,3})$/i.test(classified.normalized);
  const expires = preview?.expiresAt ?? 0;
  const expired = expires > 0 && expires <= now;
  const remaining = formatRemainingCountdown(expires, now);
  const visibleError = unsupportedCode ? t('pair.error.short_code_unsupported_origin')
    : expired && !submitting ? t('pair.error.pairing_expired') : error ?? checkError;

  useEffect(() => {
    if (!open || !expires || expired) return;
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [open, expires, expired]);

  useEffect(() => {
    const stopWhenHidden = () => {
      if (document.hidden && webActiveRef.current) stopWebScanner();
    };
    document.addEventListener('visibilitychange', stopWhenHidden);
    return () => document.removeEventListener('visibilitychange', stopWhenHidden);
  }, [stopWebScanner]);

  const changeInput = (value: string) => {
    pasteSerial.current += 1;
    if (linkRef.current?.uri !== value) linkRef.current = null;
    setPreview(null);
    setScanNotice(null);
    setUri(value);
    setError(null);
    setCheckError(null);
    // The same code again is checked again: it may have expired, and its error was just taken away.
    setCheckRound((n) => n + 1);
  };

  useEffect(() => {
    if (!open) return;
    // This only reads the code. A valid one does not mean that the connection succeeded, so the
    // connection error stays until a new input or another attempt.
    if (classified.kind === 'empty' || classified.kind === 'short_code' || partial) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const info = await mobileApi.inspectPairingUri(classified.normalized);
        if (cancelled) return;
        setNow(Math.floor(Date.now() / 1000));
        setPreview(info);
        setCheckError(null);
      } catch (err) {
        if (!cancelled) {
          setPreview(null);
          const norm = normalizeCommandError(err);
          setCheckError(norm.code === 'protocol_version_mismatch' ? t('pair.error.protocol_version_mismatch')
            : norm.code === 'pairing_expired' ? t('pair.error.pairing_expired') : t('pair.error.pairing_invalid'));
        }
      }
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, classified.kind, classified.normalized, partial, checkRound, t]);

  const startWebQrScanner = async () => {
    if (typeof window === 'undefined' || !window.isSecureContext) {
      setScanNotice(t('pair.scanWebInsecure'));
      return;
    }
    const mediaDevices = navigator?.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      setScanNotice(t('pair.scanWebNoCamera'));
      return;
    }
    stopWebScanner();
    setScanning(true);
    const scan = createWebQrScanner();
    const requestId = ++reqIdRef.current;
    let stream: MediaStream;
    try {
      stream = await mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } },
        audio: false,
      });
    } catch (err) {
      if (!mountedRef.current || !openRef.current || reqIdRef.current !== requestId) return;
      setScanning(false);
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        setCameraDenied(true);
        setScanNotice(t('pair.scanWebDenied'));
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        setScanNotice(t('pair.scanWebNoCamera'));
      } else {
        setScanNotice(t('pair.scanFailed'));
      }
      return;
    }
    if (!mountedRef.current || !openRef.current || reqIdRef.current !== requestId) {
      stream.getTracks().forEach((tr) => tr.stop());
      return;
    }
    webStreamRef.current = stream;
    if (document.hidden) {
      stopWebScanner();
      return;
    }
    webActiveRef.current = true;
    setWebScanning(true);

    const tick = async () => {
      if (!webActiveRef.current || !mountedRef.current || !openRef.current || reqIdRef.current !== requestId) return;
      const video = webVideoRef.current;
      if (video && video.readyState >= 2) {
        try {
          const value = await scan(video);
          if (reqIdRef.current !== requestId) return;
          if (value) {
            stopWebScanner();
            changeInput(value);
            return;
          }
        } catch {
          if (reqIdRef.current !== requestId) return;
          stopWebScanner();
          setScanNotice(t('pair.scanFailed'));
          return;
        }
      }
      if (webActiveRef.current && mountedRef.current && openRef.current && reqIdRef.current === requestId) {
        webTimerRef.current = window.setTimeout(() => void tick(), 180);
      }
    };
    webTimerRef.current = window.setTimeout(() => void tick(), 180);
  };

  const scanImage = async (file: File) => {
    if (submittingRef.current) return;
    pasteSerial.current += 1;
    stopWebScanner();
    setReadingPhoto(true);
    const requestId = ++reqIdRef.current;
    setScanning(true);
    setScanNotice(null);
    setError(null);
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (reqIdRef.current !== requestId) return;
      const value = await createWebQrScanner()(image);
      if (reqIdRef.current !== requestId) return;
      if (value) changeInput(value);
      else setScanNotice(t('pair.scanImageFailed'));
    } catch {
      if (reqIdRef.current === requestId) setScanNotice(t('pair.scanImageFailed'));
    } finally {
      URL.revokeObjectURL(url);
      if (reqIdRef.current === requestId) {
        setReadingPhoto(false);
        setScanning(false);
      }
    }
  };

  const handleScanQr = async () => {
    pasteSerial.current += 1;
    setScanNotice(null);
    setCameraDenied(false);
    setError(null);
    if (isWebCompanionRuntime() || capabilities?.cameraQrScanner === false) {
      await startWebQrScanner();
      return;
    }
    const requestId = ++reqIdRef.current;
    setScanning(true);
    try {
      const result = await triggerNativeQrScan();
      if (reqIdRef.current !== requestId) return;
      switch (result.status) {
        case 'scanned':
          changeInput(result.value);
          break;
        case 'cancelled':
          break;
        case 'denied':
          setCameraDenied(true);
          setScanNotice(shortCodeAllowed ? t('pair.scanDenied') : t('pair.scanDeniedNative'));
          break;
        case 'failed':
          setScanNotice(t(result.reason === 'camera_busy' ? 'pair.cameraBusy' : 'pair.scanFailed'));
          break;
        case 'unsupported':
          if (window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === 'function') {
            await startWebQrScanner();
            return;
          }
          setScanNotice(shortCodeAllowed ? t('pair.scanUnsupported') : t('pair.scanUnsupportedNative'));
          break;
      }
    } finally {
      if (reqIdRef.current === requestId) setScanning(false);
    }
  };

  const handleCancelScan = async () => {
    stopWebScanner();
    if (!readingPhoto && !webScanning && !isWebCompanionRuntime()) await cancelNativeQrScan();
  };

  useBackHandler(
    BACK_PRIORITY.QR_SCANNER,
    scanning || webScanning,
    () => {
      void handleCancelScan();
      return true;
    },
    { swipeBack: false, id: 'qr-scanner' },
  );

  const handlePaste = async () => {
    setScanNotice(null);
    const serial = ++pasteSerial.current;
    const res = await readTextFromClipboard();
    if (serial !== pasteSerial.current || !mountedRef.current || !openRef.current) return;
    if (!res.ok) {
      setScanNotice(t('common.pasteFailed'));
      return;
    }
    const text = res.text.trim();
    if (!text) {
      setScanNotice(t('common.pasteEmpty'));
      return;
    }
    changeInput(text);
  };

  const handlePair = async () => {
    if (submittingRef.current || scanning || classified.kind === 'empty') return;
    if (classified.kind !== 'short_code' && !preview) return;
    if (preview && preview.expiresAt > 0 && preview.expiresAt <= Math.floor(Date.now() / 1000)) {
      setNow(Math.floor(Date.now() / 1000));
      return;
    }
    if (classified.kind === 'short_code' && !shortCodeAllowed) {
      setError(t('pair.error.short_code_unsupported_origin'));
      return;
    }
    submittingRef.current = true;
    pasteSerial.current += 1;
    setSubmitting(true);
    setError(null);
    try {
      if (classified.kind === 'short_code') {
        // A code names no desktop. Show whose it is; connecting is a step of its own.
        const redeemed = await redeemPairingShortCode(classified.normalized);
        linkRef.current = {
          uri: redeemed.uri,
          target: redeemed.targetSessionId
            ? { kind: redeemed.targetSessionKind ?? 'acp', sessionId: redeemed.targetSessionId }
            : null,
        };
        changeInput(redeemed.uri);
        return;
      }
      const targetUri = classified.normalized;
      const targetRoute: ActiveSessionRoute | null = classified.targetSessionId
        ? { kind: classified.targetSessionKind ?? 'acp', sessionId: classified.targetSessionId }
        : linkRef.current?.uri === uri ? linkRef.current.target : null;
      const outcome = await mobileApi.pairHost(targetUri, defaultDeviceName || null);
      onPaired(outcome, targetRoute);
    } catch (err) {
      const norm = normalizeCommandError(err);
      let lanOnly = false;
      if (norm.code === 'reconnecting' || norm.code === 'host_offline') {
        const inspected = preview ?? (await mobileApi.inspectPairingUri(classified.normalized).catch(() => null));
        lanOnly = isLanOnlyEndpoints(inspected?.endpoints);
      }
      const code = classifyPairingError(norm, { lanOnly });
      setError(t(`pair.error.${code}` as Parameters<typeof t>[0]));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const busy = scanning || submitting;
  const shortCode = classified.kind === 'short_code' && shortCodeAllowed;
  const checking = !partial && classified.kind !== 'empty' && !shortCode && !preview && !visibleError;
  const inputLabel = shortCodeAllowed ? t('pair.inputPlaceholder') : t('pair.uriPlaceholderNative');
  const changeCode = () => {
    changeInput('');
    inputRef.current?.focus({ preventScroll: true });
  };

  const action = scanning ? (
    <Button block onClick={() => void handleCancelScan()} data-testid="pair-cancel-scan">{t('common.cancel')}</Button>
  ) : (preview && !expired) || shortCode || checking || submitting ? (
    <Button
      variant="primary"
      block
      disabled={busy || checking}
      onClick={() => void handlePair()}
      data-testid="pair-submit-btn"
    >
      {checking || (submitting && shortCode) ? t('pair.checking')
        : submitting ? t('pair.connectingBtn') : shortCode ? t('pair.nextBtn') : t('pair.connectBtn')}
    </Button>
  ) : (
    <Button variant="primary" block onClick={() => void handleScanQr()} data-testid="pair-scan-btn">
      <IconCamera size={20} />
      {t(classified.kind === 'empty' || partial ? 'pair.scanBtn' : 'pair.rescanBtn')}
    </Button>
  );

  return (
    <BottomSheet
      open={open}
      dismissible={!submitting}
      onClose={() => {
        if (submittingRef.current) return;
        if (scanning) void handleCancelScan();
        else onClose();
      }}
      title={t(preview && !scanning ? 'pair.verify' : 'pair.oneStepTitle')}
      testId="pairing-sheet"
      footer={action}
    >
      <div className={styles.stack}>
        {scanning ? (
          <>
            {webScanning && (
              <div className={styles.scannerBox}>
                <video ref={webVideoRef} className={styles.video} playsInline muted autoPlay />
              </div>
            )}
            <p className={styles.hint} role="status">
              {t(readingPhoto ? 'pair.readImage' : webScanning ? 'pair.scanGuide' : 'pair.scanWaiting')}
            </p>
          </>
        ) : preview ? (
          <div className={styles.preview} data-testid="pair-preview-card">
            <strong>{preview.hostName}</strong>
            <div className={styles.fingerprint}>
              <span><IconLock size={16} />{t('pair.fingerprint')}</span>
              <code dir="ltr">{preview.hostFingerprint}</code>
              <p>{t('pair.compareFingerprint')}</p>
            </div>
            <div className={styles.links}>
              <button type="button" className={styles.link} disabled={busy} onClick={changeCode} data-testid="pair-replace">
                {t('pair.replace')}
              </button>
              {!expired && remaining && <span role="timer">{t('pair.expiresIn', { time: remaining })}</span>}
            </div>
          </div>
        ) : (
          <>
            <p className={styles.hint}>{t('pair.where')}</p>
            <div className={styles.other}>
              <div className={styles.inputRow}>
                <input
                  ref={inputRef}
                  className={styles.input}
                  readOnly={busy}
                  value={uri}
                  onChange={(event) => changeInput(event.target.value)}
                  placeholder={inputLabel}
                  aria-label={inputLabel}
                  aria-invalid={!!visibleError}
                  aria-describedby={visibleError ? 'pair-problem' : undefined}
                  data-link={classified.kind === 'web_url' || classified.kind === 'uri' || undefined}
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoComplete="off"
                  spellCheck={false}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                      event.preventDefault();
                      if (shortCode) void handlePair();
                      else inputRef.current?.blur();
                    }
                  }}
                  data-testid="pair-uri-input"
                />
                {uri && <IconButton label={t('pair.clear')} onClick={changeCode} disabled={busy} testId="pair-clear">
                  <IconX size={18} />
                </IconButton>}
              </div>
              {partial && <p role="status" className={styles.hint}>
                {t('pair.shortProgress', { count: classified.normalized.replace(/[-\s]/g, '').length })}
              </p>}
              <div className={styles.links}>
                <button type="button" className={styles.link} disabled={busy} onClick={() => void handlePaste()}
                  data-testid="pair-paste-btn">
                  <IconCopy size={18} />{t('common.paste')}
                </button>
                <button type="button" className={styles.link} disabled={busy}
                  onClick={() => imageInputRef.current?.click()}>
                  <IconImage size={18} />{t('pair.scanImage')}
                </button>
              </div>
            </div>
          </>
        )}

        {!scanning && scanNotice && (
          <div className={styles.hint} role="status">
            <p>{scanNotice}</p>
            {cameraDenied && !isWebCompanionRuntime() && (
              <button type="button" className={styles.link} onClick={() => void openNativeCameraSettings()}>
                {t('pair.openSettings')}
              </button>
            )}
          </div>
        )}
        {!scanning && visibleError && (
          <p className={styles.error} role="alert" id="pair-problem" data-testid="pair-error">{visibleError}</p>
        )}
        <input hidden type="file" accept="image/*" ref={imageInputRef} data-testid="pair-image-input"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void scanImage(file);
          }} />
      </div>
    </BottomSheet>
  );
}
