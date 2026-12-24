/**
 * Localized copy helpers for the redesigned AskUser single-question and batch
 * step-wizard experience (R9). Kept self-contained so AskUser UI labels evolve
 * cleanly alongside existing `sessions.*` i18n keys.
 */
export type AskUserCopy = {
  sectionAsk: string;
  sectionApprovals: string;
  sectionSwitcherLabel: string;
  progressBarLabel: string;
  progressCount: (answered: number, total: number) => string;
  minimizedProgress: (answered: number, total: number) => string;
  stepAria: (index: number, total: number, title: string, status: string) => string;
  statusCurrent: string;
  statusAnswered: string;
  statusUnanswered: string;
  statusMissing: string;
  prevStep: string;
  nextStep: string;
  submitSingle: string;
  submitAll: (count: number) => string;
  submitAllSimple: string;
  submitting: string;
  skipCancel: string;
  skipCurrent: string;
  urlAccept: string;
  urlDecline: string;
  missingRequiredBanner: (count: number) => string;
  batchSubmitPrefix: string;
  batchSubmitSucceeded: (count: number) => string;
  batchSubmitExpired: (count: number) => string;
  batchSubmitFailed: (count: number) => string;
  batchSubmitDraftsKept: string;
  shortcutSingleChoice: string;
  shortcutSingleForm: string;
  shortcutMultiStep: string;
  shortcutQuestionSingle: string;
  shortcutQuestionBatch: string;
  questionRequiredError: string;
  emptyStepFallbackTitle: string;
  multiChoiceHint: string;
};

function isEnglish(language?: string | null): boolean {
  return typeof language === 'string' && /^en\b/i.test(language.trim());
}

const ZH_COPY: AskUserCopy = {
  sectionAsk: '问答',
  sectionApprovals: '审批',
  sectionSwitcherLabel: '切换问答与审批',
  progressBarLabel: '题目进度',
  progressCount: (answered, total) => `已答 ${answered} / ${total}`,
  minimizedProgress: (answered, total) => `待回答（已答 ${answered}/${total}）`,
  stepAria: (index, total, title, status) => `第 ${index + 1}/${total} 题：${title}（${status}）`,
  statusCurrent: '当前',
  statusAnswered: '已答',
  statusUnanswered: '未答',
  statusMissing: '必填未答',
  prevStep: '上一题',
  nextStep: '下一题',
  submitSingle: '提交回答',
  submitAll: (count) => `提交全部回答（${count}）`,
  submitAllSimple: '提交全部回答',
  submitting: '正在提交…',
  skipCancel: '跳过 / 取消',
  skipCurrent: '跳过此题',
  urlAccept: '打开链接',
  urlDecline: '暂不打开',
  missingRequiredBanner: (count) => `还有 ${count} 道必填题未完成，已为你定位到首个未答题`,
  batchSubmitPrefix: '批量提交完成：',
  batchSubmitSucceeded: (count) => `已提交 ${count} 项`,
  batchSubmitExpired: (count) => `跳过 ${count} 项已过期`,
  batchSubmitFailed: (count) => `${count} 项失败`,
  batchSubmitDraftsKept: '其余未提交题目的草稿已保留',
  shortcutSingleChoice: '1–9 选择 · Enter 提交 · Esc 收起',
  shortcutSingleForm: 'Enter 提交 · Esc 收起',
  shortcutMultiStep: '1–9 选择 · Enter 下一题/提交 · Esc 收起',
  shortcutQuestionSingle: '↑↓ 或 1–9 选择 · Enter 提交 · Esc 收起',
  shortcutQuestionBatch: '↑↓ 或 1–9 选择 · 点击题号切换 · Esc 收起',
  questionRequiredError: '请选择一个选项后再提交',
  emptyStepFallbackTitle: '待确认问题',
  multiChoiceHint: '可多选',
};

const EN_COPY: AskUserCopy = {
  sectionAsk: 'Questions',
  sectionApprovals: 'Approvals',
  sectionSwitcherLabel: 'Switch between questions and approvals',
  progressBarLabel: 'Question progress',
  progressCount: (answered, total) => `Answered ${answered} / ${total}`,
  minimizedProgress: (answered, total) => `Questions (${answered}/${total})`,
  stepAria: (index, total, title, status) => `Question ${index + 1} of ${total}: ${title} (${status})`,
  statusCurrent: 'Current',
  statusAnswered: 'Answered',
  statusUnanswered: 'Unanswered',
  statusMissing: 'Required',
  prevStep: 'Previous',
  nextStep: 'Next',
  submitSingle: 'Submit answer',
  submitAll: (count) => `Submit all (${count})`,
  submitAllSimple: 'Submit all answers',
  submitting: 'Submitting…',
  skipCancel: 'Skip / Cancel',
  skipCurrent: 'Skip question',
  urlAccept: 'Open link',
  urlDecline: 'Not now',
  missingRequiredBanner: (count) => `${count} required question(s) still need an answer; jumped to the first one`,
  batchSubmitPrefix: 'Batch answers submitted: ',
  batchSubmitSucceeded: (count) => `${count} submitted`,
  batchSubmitExpired: (count) => `${count} expired`,
  batchSubmitFailed: (count) => `${count} failed`,
  batchSubmitDraftsKept: 'Drafts for remaining questions were kept',
  shortcutSingleChoice: '1–9 select · Enter submit · Esc minimize',
  shortcutSingleForm: 'Enter submit · Esc minimize',
  shortcutMultiStep: '1–9 select · Enter next/submit · Esc minimize',
  shortcutQuestionSingle: '↑↓ or 1–9 select · Enter submit · Esc minimize',
  shortcutQuestionBatch: '↑↓ or 1–9 select · Click step to jump · Esc minimize',
  questionRequiredError: 'Please choose an option before submitting',
  emptyStepFallbackTitle: 'Question',
  multiChoiceHint: 'Select one or more',
};

export function askUserCopy(language?: string | null): AskUserCopy {
  return isEnglish(language) ? EN_COPY : ZH_COPY;
}

export function formatBatchAskSummary(
  copy: AskUserCopy,
  result: { succeeded: number; expired: number; failed: number },
): string {
  const parts: string[] = [];
  if (result.succeeded > 0) parts.push(copy.batchSubmitSucceeded(result.succeeded));
  if (result.expired > 0) parts.push(copy.batchSubmitExpired(result.expired));
  if (result.failed > 0) parts.push(copy.batchSubmitFailed(result.failed));
  if (!parts.length) parts.push(copy.batchSubmitSucceeded(0));
  if (result.expired > 0 || result.failed > 0) {
    parts.push(copy.batchSubmitDraftsKept);
  }
  return `${copy.batchSubmitPrefix}${parts.join(' · ')}`;
}
