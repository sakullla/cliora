import { useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import type { CapabilitySet } from '../models/companionModels';
import type { AcpQueue } from '../types/companion';
import { IconBolt, IconClip } from './Icons';

type AcpQueuePanelProps = {
  sessionId: string;
  queue: AcpQueue;
  capabilities: CapabilitySet;
  sendNowLabel?: string;
  onSendNow: (id: string) => void;
  sending: boolean;
  onMutated: () => void;
};

export function AcpQueuePanel({ sessionId, queue, capabilities, sendNowLabel, onSendNow, sending, onMutated }: AcpQueuePanelProps) {
  const { t } = useMobileI18n();
  const [newText, setNewText] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runAction = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onMutated();
    } catch (err) {
      setError(normalizeCommandError(err).message);
    } finally {
      setBusy(false);
    }
  };

  const handleAdd = async () => {
    const trimmed = newText.trim();
    if (!trimmed) return;
    await runAction(async () => {
      await remoteRpc.acpQueueAdd(sessionId, trimmed, []);
      setNewText('');
    });
  };

  const handleSaveEdit = async (itemId: string) => {
    const trimmed = editingText.trim();
    if (!trimmed) return;
    await runAction(async () => {
      await remoteRpc.acpQueueUpdate(sessionId, itemId, trimmed);
      setEditingId(null);
      setEditingText('');
    });
  };

  return (
    <div className="view-stack" data-testid="acp-queue-panel">
      <div className="section__header">
        <h3 className="section__title">
          {t('queue.title', { count: queue.items.length })}
          <span className={`pill ${queue.paused ? 'pill--warning' : 'pill--ok'}`}>
            {queue.paused ? t('queue.paused') : t('queue.active')}
          </span>
        </h3>
        <button
          type="button"
          className="btn btn--sm btn--secondary"
          disabled={busy || !capabilities.canWriteSession}
          onClick={() => runAction(() => remoteRpc.acpQueueSetPaused(sessionId, !queue.paused))}
          data-testid="queue-toggle-pause-btn"
        >
          {queue.paused ? t('queue.resume') : t('queue.pause')}
        </button>
      </div>

      {(error || queue.error) && (
        <div className="notice-box notice-box--danger">{error || queue.error}</div>
      )}

      {capabilities.canWriteSession && (
        <div className="card">
          <textarea
            className="field__textarea"
            rows={2}
            value={newText}
            onChange={(e) => setNewText(e.target.value)}
            placeholder={t('queue.addPlaceholder')}
            data-testid="queue-add-input"
          />
          <div className="card__footer">
            <span />
            <button
              type="button"
              className="btn btn--sm btn--primary"
              disabled={busy || !newText.trim()}
              onClick={handleAdd}
              data-testid="queue-add-btn"
            >
              + {t('queue.addBtn')}
            </button>
          </div>
        </div>
      )}

      {queue.items.length === 0 ? (
        <div className="card card--muted">{t('queue.empty')}</div>
      ) : (
        <div className="card-list">
          {queue.items.map((item, idx) => {
            const isEditing = editingId === item.id;
            return (
              <div key={item.id} className="card" data-testid={`queue-item-${item.id}`}>
                <div className="card__top">
                  <span className="pill pill--neutral">#{idx + 1}</span>
                  {item.attachments?.length > 0 && (
                    <span className="meta-text">
                      <IconClip size={12} /> {item.attachments.length}
                    </span>
                  )}
                </div>

                {isEditing ? (
                  <>
                    <textarea
                      className="field__textarea"
                      rows={2}
                      value={editingText}
                      onChange={(e) => setEditingText(e.target.value)}
                      data-testid={`queue-edit-input-${item.id}`}
                    />
                    <div className="card__footer">
                      <button
                        type="button"
                        className="btn btn--sm btn--ghost"
                        onClick={() => setEditingId(null)}
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        disabled={busy || !editingText.trim()}
                        onClick={() => handleSaveEdit(item.id)}
                        data-testid={`queue-save-btn-${item.id}`}
                      >
                        {t('common.save')}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="body-text">{item.text}</div>
                    <div className="action-row">
                      {sendNowLabel && <button
                        type="button"
                        className="btn btn--xs btn--primary"
                        disabled={busy || sending || !capabilities.canWriteSession}
                        onClick={() => onSendNow(item.id)}
                        data-testid={`queue-send-now-${item.id}`}
                      >
                        <IconBolt size={12} /> {sendNowLabel}
                      </button>}
                      <button
                        type="button"
                        className="btn btn--xs btn--ghost"
                        disabled={busy || !capabilities.canWriteSession}
                        onClick={() => {
                          setEditingId(item.id);
                          setEditingText(item.text);
                        }}
                        data-testid={`queue-edit-btn-${item.id}`}
                      >
                        {t('common.edit')}
                      </button>
                      <button
                        type="button"
                        className="btn btn--xs btn--danger-outline"
                        disabled={busy || !capabilities.canWriteSession}
                        onClick={() =>
                          runAction(() => remoteRpc.acpQueueRemove(sessionId, item.id))
                        }
                        data-testid={`queue-remove-btn-${item.id}`}
                      >
                        {t('common.delete')}
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
