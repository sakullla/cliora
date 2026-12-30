import { useMobileI18n } from '../../i18n/mobileI18n';
import type { MediaPreviewPayload } from './LazyMediaImage';
import { ZoomViewer, type Gallery } from './ZoomViewer';

type Props = { media: MediaPreviewPayload; gallery?: Gallery; onClose: () => void };

export function MediaLightbox({ media, onClose, gallery }: Props) {
  const { t } = useMobileI18n();
  return (
    <ZoomViewer kind="media" title={media.alt || t('chat.mediaPreviewTitle')} onClose={onClose} gallery={gallery}>
      <img src={`data:${media.mimeType};base64,${media.dataBase64}`} alt={media.alt} draggable={false} />
    </ZoomViewer>
  );
}
