import { useMobileI18n } from '../../i18n/mobileI18n';
import type { FileProblem } from '../../models/draftFiles';
import type { ImageProblem } from '../../models/draftPictures';

/** Something that was picked and not taken, with its name and the reason. */
export type AttachmentIssue = { name: string; kind: 'picture'; problem: ImageProblem } | { name: string; kind: 'file'; problem: FileProblem };

const MAX_NAMES = 3;

export function useAttachmentText() {
  const { t } = useMobileI18n();
  const names = (list: readonly string[]) =>
    `${list.slice(0, MAX_NAMES).join(' · ')}${list.length > MAX_NAMES ? ` +${list.length - MAX_NAMES}` : ''}`;
  return {
    names,
    /** One line per reason, so that many files with the same one stay readable. */
    issues(list: readonly AttachmentIssue[]): string {
      const byReason = new Map<string, string[]>();
      for (const issue of list) {
        const reason = issue.kind === 'picture'
          ? t(`acp.attachError.${issue.problem}`) : t(`chat.file.problem.${issue.problem}`);
        byReason.set(reason, [...(byReason.get(reason) ?? []), issue.name]);
      }
      return [...byReason].map(([reason, files]) => {
        const known = files.filter(Boolean);
        return known.length ? t('chat.attachIssue', { names: names(known), reason }) : reason;
      }).join('\n');
    },
  };
}
