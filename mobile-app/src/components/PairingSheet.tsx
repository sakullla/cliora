import { useEffect, useMemo, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import {
  cancelNativeQrScan,
  canRedeemSameOriginShortCode,
  isWebCompanionRuntime,
  mobileApi,
  normalizeCommandError,
  openNativeCameraSettings,
  redeemPairingShortCode,
  triggerNativeQrScan,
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
import { readTextFromClipboard } from './clipboard';
import { IconCamera, IconClipboard } from './Icons';
import { MobileSheet } from './MobileSheet';

type PairingSheetProps = {
  open: boolean;
  defaultDeviceName: string;
  capabilities: NativeCapabilities | null;
  initialUri?: string | null;
  initialError?: string | null;
  onClose: () => void;
  onPaired: (outcome: PairOutcome, targetRoute?: ActiveSessionRoute | null) => void;
};

export function PairingSheet({
  open,
  defaultDeviceName,
  capabilities,
  initialUri,
  initialError,
  onClose,
  onPaired,
}: PairingSheetProps) {
  const { t } = useMobileI18n();
  const [uri, setUri] = useState('');
  const [deviceName, setDeviceName] = useState(defaultDeviceName);
  const [preview, setPreview] = useState<PairingTicketPreview | null>(null);
  const [scanNotice, setScanNotice] = useState<string | null>(null);
  const [cameraDenied, setCameraDenied] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const shortCodeAllowed = canRedeemSameOriginShortCode();
  const classified = useMemo(() => classifyPairingInput(uri), [uri]);

  useEffect(() => {
    if (open) {
      setDeviceName(defaultDeviceName);
      setUri(initialUri ?? '');
      setPreview(null);
      setError(initialError ?? null);
      setScanNotice(null);
      setCameraDenied(false);
    }
  }, [open, defaultDeviceName, initialUri, initialError]);

  useEffect(() => {
    if (!open) return;
    const preserveInitialError = Boolean(initialError && initialUri && uri === initialUri);
    if (classified.kind === 'empty') {
      setPreview(null);
      if (!preserveInitialError) setError(null);
      return;
    }
    if (classified.kind === 'short_code') {
      setPreview(null);
      if (!preserveInitialError) setError(null);
      return;
    }

    const uriToInspect = classified.normalized;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const info = await mobileApi.inspectPairingUri(uriToInspect);
        if (!cancelled) {
          setPreview(info);
          if (!preserveInitialError) {
            setError(null);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setPreview(null);
          const norm = normalizeCommandError(err);
          if (norm.code === 'pairing_expired') {
            setError(t('pair.error.pairing_expired'));
          } else {
            setError(t('pair.error.pairing_invalid'));
          }
        }
      }
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, classified.kind, classified.normalized, uri, initialUri, initialError, t]);

  const handleScanQr = async () => {
    setScanNotice(null);
    setCameraDenied(false);
    setError(null);
    setScanning(true);
    try {
      const result = await triggerNativeQrScan();
      switch (result.status) {
        case 'scanned':
          setUri(result.value);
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
          setScanNotice(
            isWebCompanionRuntime() || capabilities?.platform === 'web'
              ? t('pair.scanUnsupportedWeb')
              : shortCodeAllowed
                ? t('pair.scanUnsupported')
                : t('pair.scanUnsupportedNative'),
          );
          break;
      }
    } finally {
      setScanning(false);
    }
  };

  const handleCancelScan = async () => {
    await cancelNativeQrScan();
    setScanning(false);
  };

  const handleOpenSettings = async () => {
    await openNativeCameraSettings();
  };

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
    setUri(text);
    setError(null);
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
      let targetUri = classified.normalized;
      let targetRoute: ActiveSessionRoute | null =
        classified.targetSessionId
          ? {
              kind: classified.targetSessionKind ?? 'acp',
              sessionId: classified.targetSessionId,
            }
          : null;

      if (classified.kind === 'short_code') {
        try {
          const redeemed = await redeemPairingShortCode(classified.normalized);
          targetUri = redeemed.uri;
          if (redeemed.targetSessionId) {
            targetRoute = {
              kind: redeemed.targetSessionKind ?? 'acp',
              sessionId: redeemed.targetSessionId,
            };
          }
        } catch (err) {
          const norm = normalizeCommandError(err);
          const errCode = classifyPairingError(norm);
          if (
            errCode === 'pairing_expired' ||
            errCode === 'pairing_replayed' ||
            errCode === 'short_code_unsupported_origin' ||
            errCode === 'rate_limited'
          ) {
            setError(t(`pair.error.${errCode}`));
          } else {
            setError(t('pair.error.short_code_failed'));
          }
          return;
        }
      }

      const outcome = await mobileApi.pairHost(targetUri, deviceName.trim() || null);
      setUri('');
      setPreview(null);
      onPaired(outcome, targetRoute);
    } catch (err) {
      const norm = normalizeCommandError(err);
      const errCode = classifyPairingError(norm, {
        lanOnly: isLanOnlyEndpoints(preview?.endpoints),
      });
      setError(t(`pair.error.${errCode}`));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      {scanning && (
        <div className="qr-scan-overlay" data-testid="qr-scan-cancel-overlay">
          <div className="qr-scan-overlay__hint">{t('pair.scanningTitle')}</div>
          <div className="qr-scan-overlay__frame" />
          <button
            type="button"
            className="btn btn--secondary qr-scan-overlay__cancel"
            onClick={() => void handleCancelScan()}
            data-testid="qr-scan-cancel-btn"
          >
            {t('pair.cancelScan')}
          </button>
        </div>
      )}

      <MobileSheet
        open={open}
        onClose={onClose}
        dismissible={!submitting && !scanning}
        testId="pairing-sheet"
      >
        <div className="sheet__header">
          <h2 className="sheet__title">{t('pair.title')}</h2>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={onClose}
            disabled={submitting || scanning}
          >
            {t('common.close')}
          </button>
        </div>

        <div className="sheet__body">
          <div className="action-row" style={{ marginTop: 0 }}>
            <button
              type="button"
              className="btn btn--secondary"
              style={{ flex: 1 }}
              onClick={() => void handleScanQr()}
              disabled={submitting || scanning}
              data-testid="pair-scan-qr-btn"
            >
              <IconCamera size={16} /> {t('pair.scanQr')}
            </button>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => void handlePaste()}
              disabled={submitting || scanning}
              data-testid="pair-paste-btn"
            >
              <IconClipboard size={15} /> {t('common.paste')}
            </button>
          </div>

          {scanNotice && (
            <div
              className={`notice-box ${cameraDenied ? 'notice-box--warning' : 'notice-box--info'}`}
              data-testid={cameraDenied ? 'pair-camera-denied' : 'pair-scan-notice'}
            >
              <div>{scanNotice}</div>
              {cameraDenied && (
                <div className="action-row">
                  <button
                    type="button"
                    className="btn btn--xs btn--secondary"
                    onClick={() => void handleOpenSettings()}
                    data-testid="pair-open-settings-btn"
                  >
                    {t('pair.openSettings')}
                  </button>
                </div>
              )}
            </div>
          )}

          <label className="field">
            <span className="field__label">
              {shortCodeAllowed ? t('pair.uriLabel') : t('pair.uriLabelNative')}
            </span>
            <textarea
              className="field__textarea"
              rows={3}
              value={uri}
              onChange={(e) => setUri(e.target.value)}
              placeholder={
                shortCodeAllowed ? t('pair.uriPlaceholder') : t('pair.uriPlaceholderNative')
              }
              data-testid="pair-uri-input"
            />
          </label>

          {classified.kind === 'short_code' &&
            (shortCodeAllowed ? (
              <div className="notice-box notice-box--accent" data-testid="pair-short-code-hint">
                {t('pair.shortCodeDetected', { code: classified.normalized })}
              </div>
            ) : (
              <div
                className="notice-box notice-box--warning"
                role="alert"
                data-testid="pair-short-code-unsupported"
              >
                {t('pair.shortCodeUnsupportedHint')}
              </div>
            ))}

          {classified.kind === 'web_url' && !preview && !error && (
            <div className="notice-box notice-box--info">{t('pair.webUrlDetected')}</div>
          )}

          <label className="field">
            <span className="field__label">{t('pair.deviceNameLabel')}</span>
            <input
              type="text"
              className="field__input"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              data-testid="pair-device-name-input"
            />
          </label>

          {preview && (
            <div className="card card--subtle" data-testid="pair-ticket-preview">
              <div className="card__label">{t('pair.previewTitle')}</div>
              <div className="kv-line">{t('pair.previewHost', { name: preview.hostName })}</div>
              <div className="kv-line mono-wrap">
                {t('pair.previewFp', { fp: preview.hostFingerprint })}
              </div>
              <div className="kv-line">
                {t('pair.previewRoutes', {
                  routes: preview.endpoints.map((ep) => ep.kind.toUpperCase()).join(' → '),
                })}
              </div>
            </div>
          )}

          {error && (
            <div className="notice-box notice-box--danger" role="alert" data-testid="pair-error">
              {error}
            </div>
          )}
        </div>

        <div className="sheet__footer">
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={submitting}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void handlePair()}
            disabled={
              submitting ||
              classified.kind === 'empty' ||
              (classified.kind === 'short_code' && !shortCodeAllowed)
            }
            data-testid="pair-submit-btn"
          >
            {submitting
              ? t('pair.pairing')
              : classified.kind === 'short_code' && shortCodeAllowed
                ? t('pair.submitShortCode')
                : t('pair.submit')}
          </button>
        </div>
      </MobileSheet>
    </>
  );
}
