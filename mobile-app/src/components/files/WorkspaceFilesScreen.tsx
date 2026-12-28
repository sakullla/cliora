import { useCallback, useState } from 'react';
import { BACK_PRIORITY, useBackHandler } from '../../lib/backNavigation';
import type { CapabilitySet } from '../../models/companionModels';
import { parentWorkspacePath } from '../../models/workspaceFilesModel';
import { FileTreePage } from './FileTreePage';
import { FileViewerPage } from './FileViewerPage';
import styles from './Files.module.css';

export type WorkspaceFilesScreenProps = {
  sessionId: string;
  hostId: string | null;
  projectLabel: string;
  capabilities: CapabilitySet;
  embedded?: boolean;
  onInsertToDraft?: (text: string) => void;
  onBack: () => void;
  onToast: (message: string) => void;
};

type FilesView = { kind: 'tree' } | { kind: 'file'; path: string };

/** Read-only workspace file browser + source viewer (R2). Resets per host/session. */
export function WorkspaceFilesScreen(props: WorkspaceFilesScreenProps) {
  const hostKey = props.hostId || 'default';
  return <WorkspaceFilesInner key={`${hostKey}::${props.sessionId}`} {...props} />;
}

function WorkspaceFilesInner({
  sessionId,
  hostId,
  projectLabel,
  capabilities,
  embedded = false,
  onInsertToDraft,
  onBack,
  onToast,
}: WorkspaceFilesScreenProps) {
  const [view, setView] = useState<FilesView>({ kind: 'tree' });
  const [currentPath, setCurrentPath] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshToken, setRefreshToken] = useState(0);

  const handleStepBack = useCallback(() => {
    if (view.kind === 'file') {
      setView({ kind: 'tree' });
      return;
    }
    const parent = parentWorkspacePath(currentPath);
    if (parent !== null) {
      setCurrentPath(parent);
      return;
    }
    onBack();
  }, [currentPath, onBack, view.kind]);

  useBackHandler(
    BACK_PRIORITY.SESSION_SUBVIEW,
    true,
    () => {
      handleStepBack();
      return true;
    },
    { swipeBack: !embedded, id: `workspace-files-${view.kind}` },
  );

  return (
    <div className={styles.root} data-testid="workspace-files-screen">
      {view.kind === 'file' ? (
        <FileViewerPage
          key={view.path}
          sessionId={sessionId}
          hostId={hostId}
          path={view.path}
          capabilities={capabilities}
          embedded={embedded}
          onInsertToDraft={onInsertToDraft}
          onBack={() => setView({ kind: 'tree' })}
          onToast={onToast}
        />
      ) : (
        <FileTreePage
          sessionId={sessionId}
          hostId={hostId}
          projectLabel={projectLabel}
          currentPath={currentPath}
          showHidden={showHidden}
          searchQuery={searchQuery}
          refreshToken={refreshToken}
          capabilities={capabilities}
          onChangePath={(next) => {
            setCurrentPath(next);
            setSearchQuery('');
          }}
          onToggleHidden={() => setShowHidden((prev) => !prev)}
          onChangeSearch={setSearchQuery}
          onRefresh={() => setRefreshToken((count) => count + 1)}
          onOpenFile={(filePath) => setView({ kind: 'file', path: filePath })}
          onInsertMention={onInsertToDraft}
          onBack={handleStepBack}
          onToast={onToast}
        />
      )}
    </div>
  );
}
