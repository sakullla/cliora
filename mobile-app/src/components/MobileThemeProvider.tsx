import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  nextThemePreference,
  parseThemePreference,
  resolveMobileTheme,
  themeColorForMode,
  type MobileThemePreference,
  type ResolvedMobileTheme,
} from '../models/companionModels';

const THEME_STORAGE_KEY = 'cliora.mobile.theme';

function readInitialThemePreference(): MobileThemePreference {
  if (typeof window === 'undefined') return 'system';
  const param = new URLSearchParams(window.location.search).get('theme');
  if (param === 'light' || param === 'dark' || param === 'system') return param;
  try {
    return parseThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

function readSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

type MobileThemeContextValue = {
  themePreference: MobileThemePreference;
  resolvedTheme: ResolvedMobileTheme;
  setThemePreference: (next: MobileThemePreference) => void;
  cycleTheme: () => void;
};

const MobileThemeContext = createContext<MobileThemeContextValue | null>(null);

export function MobileThemeProvider({ children }: { children: React.ReactNode }) {
  const [themePreference, setThemePreferenceState] = useState<MobileThemePreference>(
    readInitialThemePreference,
  );
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(readSystemPrefersDark);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent) => {
      setSystemPrefersDark(event.matches);
    };
    setSystemPrefersDark(mq.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);

  const resolvedTheme = useMemo(
    () => resolveMobileTheme(themePreference, systemPrefersDark),
    [themePreference, systemPrefersDark],
  );

  const setThemePreference = useCallback((next: MobileThemePreference) => {
    setThemePreferenceState(next);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Ignore storage quota / private mode failures
      }
    }
  }, []);

  const cycleTheme = useCallback(() => {
    setThemePreference(nextThemePreference(themePreference));
  }, [themePreference, setThemePreference]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    root.dataset.theme = resolvedTheme;
    root.dataset.themePreference = themePreference;

    const themeColor = themeColorForMode(resolvedTheme);
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.content = themeColor;

    const statusBar = document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]');
    if (statusBar) {
      statusBar.content = resolvedTheme === 'dark' ? 'black' : 'default';
    }
  }, [resolvedTheme, themePreference]);

  const value = useMemo<MobileThemeContextValue>(
    () => ({
      themePreference,
      resolvedTheme,
      setThemePreference,
      cycleTheme,
    }),
    [themePreference, resolvedTheme, setThemePreference, cycleTheme],
  );

  return <MobileThemeContext.Provider value={value}>{children}</MobileThemeContext.Provider>;
}

export function useMobileTheme(): MobileThemeContextValue {
  const ctx = useContext(MobileThemeContext);
  if (!ctx) throw new Error('useMobileTheme must be used within MobileThemeProvider');
  return ctx;
}
