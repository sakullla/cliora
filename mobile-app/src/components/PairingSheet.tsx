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
import { IconCamera } from './Icons';
import { Button } from './ui';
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
  const [webScanning, setWebScanning] = useState(false);
  /** Why the code in the field cannot be used. It lasts until another check, which every input starts. */
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkRound, setCheckRound] = useState(0);
  /** Why the last attempt to connect failed. */
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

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
  const visibleError = unsupportedCode ? t('pair.error.short_code_unsupported_origin') : error ?? checkError;

  const changeInput = (value: string) => {
    if (value !== uri) setPreview(null);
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
    if (classified.kind === 'empty' || classified.kind === 'short_code') return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const info = await mobileApi.inspectPairingUri(classified.normalized);
        if (cancelled) return;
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
  }, [open, classified.kind, classified.normalized, checkRound, t]);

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
    stopWebScanner();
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
      if (reqIdRef.current === requestId) setScanning(false);
    }
  };

  const handleScanQr = async () => {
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
    if (!isWebCompanionRuntime()) await cancelNativeQrScan();
    setScanning(false);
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
    const res = await readTextFromClipboard();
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
    if (classified.kind === 'empty') return;
    if (classified.kind === 'short_code' && !shortCodeAllowed) {
      setError(t('pair.error.short_code_unsupported_origin'));
      return;
    }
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
        setPreview(null);
        setUri(redeemed.uri);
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
      setSubmitting(false);
    }
  };

  // One filled button at a time: scan first, connect once the code is recognised.
  const canConnect = classified.kind === 'short_code' ? shortCodeAllowed : preview !== null;
  const checking = classified.kind !== 'empty' && !canConnect && !visibleError;
  const busy = scanning || submitting;

  return (
    <BottomSheet
      open={open}
      onClose={() => {
        stopWebScanner();
        onClose();
      }}
      title={t('pair.oneStepTitle')}
      testId="pairing-sheet"
    >
      <div className={styles.stack}>
        {webScanning ? (
          <div className={styles.scannerBox}>
            <video ref={webVideoRef} className={styles.video} playsInline muted autoPlay />
          </div>
        ) : preview ? (
          <div className={styles.preview} data-testid="pair-preview-card">
            <strong>{preview.hostName}</strong>
            <code>{preview.hostFingerprint}</code>
            <p>{t('pair.compareFingerprint')}</p>
          </div>
        ) : classified.kind === 'empty' && (
          <p className={styles.hint}>{t('pair.where')}</p>
        )}

        {scanNotice && (
          <div className={styles.hint} role="status">
            <p>{scanNotice}</p>
            {cameraDenied && !isWebCompanionRuntime() && (
              <button type="button" className={styles.link} onClick={() => void openNativeCameraSettings()}>
                {t('pair.openSettings')}
              </button>
            )}
          </div>
        )}
        {visibleError && (
          <p className={styles.error} role="alert" data-testid="pair-error">{visibleError}</p>
        )}

        {webScanning ? (
          <Button block onClick={() => void handleCancelScan()}>{t('common.cancel')}</Button>
        ) : (
          <>
            {(canConnect || checking) && (
              <Button
                variant="primary"
                block
                disabled={!canConnect || busy}
                onClick={() => void handlePair()}
                data-testid="pair-submit-btn"
              >
                {submitting ? t('pair.connectingBtn')
                  : classified.kind === 'short_code' ? t('pair.nextBtn') : t('pair.connectBtn')}
              </Button>
            )}
            {(!(canConnect || checking) || visibleError || scanNotice) && (
              <Button
                variant={canConnect || checking ? 'secondary' : 'primary'}
                block
                disabled={busy}
                onClick={() => void handleScanQr()}
                data-testid="pair-scan-btn"
              >
                <IconCamera size={20} />
                {t(classified.kind === 'empty' ? 'pair.scanBtn' : 'pair.rescanBtn')}
              </Button>
            )}

            <div className={styles.other}>
              <input
                className={`${styles.input} ${preview ? styles.inputQuiet : ''}`}
                readOnly={busy}
                value={uri}
                onChange={(e) => changeInput(e.target.value)}
                placeholder={shortCodeAllowed ? t('pair.inputPlaceholder') : t('pair.uriPlaceholderNative')}
                aria-label={shortCodeAllowed ? t('pair.inputPlaceholder') : t('pair.uriPlaceholderNative')}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                data-testid="pair-uri-input"
              />
              {!preview && <div className={styles.links}>
                <button type="button" className={styles.link} disabled={busy} onClick={() => void handlePaste()}
                  data-testid="pair-paste-btn">
                  {t('common.paste')}
                </button>
                <button type="button" className={styles.link} disabled={busy}
                  onClick={() => imageInputRef.current?.click()}>
                  {t('pair.scanImage')}
                </button>
              </div>}
            </div>
          </>
        )}
        <input hidden type="file" accept="image/*" ref={imageInputRef} data-testid="pair-image-input"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (file) void scanImage(file);
          }} />
      </div>
    </BottomSheet>
  );
}
