import type { CapabilitySet } from '../models/companionModels';
import type {
  ConnectionState,
  HistorySession,
  LaunchCatalogPayload,
  LaunchResult,
  RemoteAcpConfigCatalogEntry,
  RemoteLaunchInteraction,
  RemoteSessionIndexEntry,
} from '../types/companion';
import { MobileSheet } from './MobileSheet';
import { SessionLauncher } from './SessionLauncher';

type QuickLaunchSheetProps = {
  open: boolean;
  hostId: string | null;
  hostName: string | null;
  capabilities: CapabilitySet;
  connectionState: ConnectionState;
  connectionReason?: string | null;
  catalog: LaunchCatalogPayload | null;
  onRefreshCatalog?: () => Promise<LaunchCatalogPayload | null>;
  observedConfigCatalog: RemoteAcpConfigCatalogEntry[];
  recentHistory: HistorySession[];
  unattachedRemoteSessions: RemoteSessionIndexEntry[];
  attachingId: string | null;
  initialMode?: 'new' | 'resume';
  initialResumeSession?: HistorySession | null;
  onClose: () => void;
  onAttachRemote: (entry: RemoteSessionIndexEntry) => void;
  onLaunched: (result: LaunchResult, interaction: RemoteLaunchInteraction) => void;
};

export function QuickLaunchSheet({
  open,
  hostId,
  hostName,
  capabilities,
  connectionState,
  connectionReason,
  catalog,
  onRefreshCatalog,
  observedConfigCatalog,
  recentHistory,
  unattachedRemoteSessions,
  attachingId,
  initialMode = 'new',
  initialResumeSession = null,
  onClose,
  onAttachRemote,
  onLaunched,
}: QuickLaunchSheetProps) {
  if (!open) return null;

  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      tall
      fullHeight
      testId="quick-launch-sheet"
    >
      <SessionLauncher
        variant="sheet"
        hostId={hostId}
        hostName={hostName}
        capabilities={capabilities}
        connectionState={connectionState}
        connectionReason={connectionReason}
        catalog={catalog}
        onRefreshCatalog={onRefreshCatalog}
        observedConfigCatalog={observedConfigCatalog}
        recentHistory={recentHistory}
        unattachedRemoteSessions={unattachedRemoteSessions}
        attachingId={attachingId}
        initialMode={initialMode}
        initialResumeSession={initialResumeSession}
        onClose={onClose}
        onAttachRemote={(entry) => {
          onClose();
          onAttachRemote(entry);
        }}
        onLaunched={onLaunched}
      />
    </MobileSheet>
  );
}
