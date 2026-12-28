/**
 * Lightweight tactile feedback helper (R8).
 *
 * Uses `navigator.vibrate` when supported, strictly respects `prefers-reduced-motion: reduce`,
 * and degrades silently without side effects in unsupported environments.
 */

export type HapticKind = 'light' | 'medium' | 'confirm' | 'warning';

const PATTERNS: Record<HapticKind, number | number[]> = {
  light: 10,
  medium: 18,
  confirm: [12, 24, 12],
  warning: [20, 30, 20],
};

export type HapticEnv = {
  prefersReducedMotion?: boolean;
  vibrate?: ((pattern: number | number[]) => boolean) | null;
};

function isReducedMotionPreferred(env?: HapticEnv): boolean {
  if (env?.prefersReducedMotion !== undefined) return env.prefersReducedMotion;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

/** Triggers a subtle haptic pulse if supported and reduced motion is not requested. */
export function triggerHaptic(kind: HapticKind, env?: HapticEnv): boolean {
  if (isReducedMotionPreferred(env)) return false;
  const vibrate =
    env && 'vibrate' in env
      ? env.vibrate
      : typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function'
        ? (pattern: number | number[]) => navigator.vibrate(pattern)
        : null;
  if (!vibrate) return false;
  try {
    return Boolean(vibrate(PATTERNS[kind]));
  } catch {
    return false;
  }
}
