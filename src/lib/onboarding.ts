// The first-run guide is finished once a CLI is enabled or the guide is closed. The backend keeps that
// in its preferences; this device-local copy covers a write there that failed. It never joins
// migration bundles or WebDAV sync.

const ONBOARDING_COMPLETE_KEY = 'cliora:onboarding-complete';

export function readOnboardingComplete(): boolean {
  try { return localStorage.getItem(ONBOARDING_COMPLETE_KEY) === 'true'; } catch { return false; }
}

export function completeOnboarding() {
  try { localStorage.setItem(ONBOARDING_COMPLETE_KEY, 'true'); } catch { /* The backend preference still holds. */ }
}

/** The entry in the settings shows the guide again. */
export function reopenOnboarding() {
  try { localStorage.removeItem(ONBOARDING_COMPLETE_KEY); } catch { /* Nothing to reopen without storage. */ }
}

/**
 * What a start shows. `finish` records a guide that is over: it was closed here while the backend could
 * not save that, or a CLI is enabled, which is all it asks for. `check` has no record either way.
 */
export function onboardingStart({ saved, local, managed }: { saved: boolean | undefined; local: boolean; managed: number }): 'show' | 'finish' | 'hide' | 'check' {
  if (saved === true) return local ? 'hide' : 'finish';
  if (local || managed > 0) return saved === false ? 'finish' : 'hide';
  return saved === false ? 'show' : 'check';
}
