import { useEffect, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { mobileApi, normalizeCommandError, triggerNativeQrScan } from '../lib/mobileClient';
import type { NativeCapabilities, PairingTicketPreview, PairOutcome } from '../types/companion';
import { IconCamera } from './Icons';

type PairingSheetProps = {
  open: boolean;
  defaultDeviceName: string;
  capabilities: NativeCapabilities | null;
  onClose: () => void;
  onPaired: (outcome: PairOutcome) => void;
};

export function PairingSheet({
  open,
  defaultDeviceName,
  capabilities,
  onClose,
  onPaired,
}: PairingSheetProps) {
  const { t } = useMobileI18n();
  const [uri, setUri] = useState('');
  const [deviceName, setDeviceName] = useState(defaultDeviceName);
  const [preview, setPreview] = useState<PairingTicketPreview | null>(null);
  const [scanNotice, setScanNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setDeviceName(defaultDeviceName);
      setError(null);
      setScanNotice(null);
    }
  }, [open, defaultDeviceName]);

  useEffect(() => {
    if (!open) return;
    const trimmed = uri.trim();
    if (!trimmed) {
      setPreview(null);
      setError(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const info = await mobileApi.inspectPairingUri(trimmed);
        if (!cancelled) {
          setPreview(info);
          setError(null);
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
  }, [open, uri, t]);

  if (!open) return null;

  const handleScanQr = async () => {
    setScanNotice(null);
    setError(null);
    const scanned = await triggerNativeQrScan();
    if (scanned) {
      setUri(scanned);
      return;
    }
    if (!capabilities?.cameraQrScanner) {
      setScanNotice(t('pair.scanUnsupported'));
    } else {
      setScanNotice(t('pair.scanUnsupported'));
    }
  };

  const handlePair = async () => {
    const trimmed = uri.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setError(null);
    try {
      const outcome = await mobileApi.pairHost(trimmed, deviceName.trim() || null);
      setUri('');
      setPreview(null);
      onPaired(outcome);
    } catch (err) {
      const norm = normalizeCommandError(err);
      if (norm.code === 'pairing_expired') {
        setError(t('pair.error.pairing_expired'));
      } else if (norm.code === 'pairing_replayed') {
        setError(t('pair.error.pairing_replayed'));
      } else if (norm.code === 'pairing_invalid') {
        setError(t('pair.error.pairing_invalid'));
      } else {
        setError(norm.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="sheet-backdrop" role="dialog" aria-modal="true" data-testid="pairing-sheet">
      <div className="sheet">
        <div className="sheet__header">
          <h2 className="sheet__title">{t('pair.title')}</h2>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onClose}>
            {t('common.close')}
          </button>
        </div>

        <div className="sheet__body">
          <button
            type="button"
            className="btn btn--secondary btn--block"
            onClick={handleScanQr}
            data-testid="pair-scan-qr-btn"
          >
            <IconCamera size={16} /> {t('pair.scanQr')}
          </button>

          {scanNotice && <div className="notice-box notice-box--info">{scanNotice}</div>}

          <label className="field">
            <span className="field__label">{t('pair.uriLabel')}</span>
            <textarea
              className="field__textarea"
              rows={3}
              value={uri}
              onChange={(e) => setUri(e.target.value)}
              placeholder={t('pair.uriPlaceholder')}
              data-testid="pair-uri-input"
            />
          </label>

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
            onClick={handlePair}
            disabled={submitting || !uri.trim()}
            data-testid="pair-submit-btn"
          >
            {submitting ? t('pair.pairing') : t('pair.submit')}
          </button>
        </div>
      </div>
    </div>
  );
}
