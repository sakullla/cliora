import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { WorkbenchLauncher, type LaunchAcpState, type WorkbenchLauncherProps } from './WorkbenchLauncher';

export type { LaunchAcpState };

export type NewSessionDialogProps = Omit<
  WorkbenchLauncherProps,
  'canClose' | 'windowChrome' | 'captionSlotRef' | 'remoteEnabled' | 'remoteTargets' | 'onTargetChange' | 'onManageHosts' | 'onOpenHome'
>;

/**
 * Legacy modal wrapper around `WorkbenchLauncher` retained only for compatibility.
 * The primary workbench flow renders `WorkbenchLauncher` directly on the main canvas.
 */
export function NewSessionDialog(props: NewSessionDialogProps) {
  const { t } = useTranslation();
  if (!props.open) return null;
  return (
    <GuideDialog
      open={props.open}
      title={t('sessions.newSessionDialogTitle')}
      hint={t('sessions.newSessionDialogHint')}
      wide
      onClose={props.onClose}
    >
      <WorkbenchLauncher {...props} canClose={false} />
    </GuideDialog>
  );
}
