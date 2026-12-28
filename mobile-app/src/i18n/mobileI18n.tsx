import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { approvalEn, approvalZh } from './areas/approval';
import { changesEn, changesZh } from './areas/changes';
import { chatEn, chatZh } from './areas/chat';
import { commonEn, commonZh } from './areas/common';
import { homeEn, homeZh } from './areas/home';
import { launchEn, launchZh } from './areas/launch';
import { overviewEn, overviewZh } from './areas/overview';
import { pairingEn, pairingZh } from './areas/pairing';
import { settingsEn, settingsZh } from './areas/settings';
import { terminalEn, terminalZh } from './areas/terminal';

export type MobileLocale = 'zh' | 'en';

const LOCALE_STORAGE_KEY = 'cliora.mobile.locale';

/*
 * Every screen keeps its words in its own file under `areas/`, with both languages side by side. A key
 * belongs to one file only (tests/native/i18n-keys.test.mjs checks this); words that several screens show
 * are in `areas/common.ts`.
 */
const zhMessages = {
  ...commonZh,
  ...homeZh,
  ...overviewZh,
  ...pairingZh,
  ...chatZh,
  ...approvalZh,
  ...launchZh,
  ...changesZh,
  ...settingsZh,
  ...terminalZh,
};

export type MobileMessageKey = keyof typeof zhMessages;

const enMessages: Record<MobileMessageKey, string> = {
  ...commonEn,
  ...homeEn,
  ...overviewEn,
  ...pairingEn,
  ...chatEn,
  ...approvalEn,
  ...launchEn,
  ...changesEn,
  ...settingsEn,
  ...terminalEn,
};

const dictionaries: Record<MobileLocale, Record<MobileMessageKey, string>> = {
  zh: zhMessages,
  en: enMessages,
};

function detectInitialLocale(): MobileLocale {
  if (typeof window !== 'undefined') {
    const param = new URLSearchParams(window.location.search).get('lang');
    if (param === 'zh' || param === 'en') return param;
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
    const nav = (window.navigator?.language ?? '').toLowerCase();
    if (nav.startsWith('en')) return 'en';
  }
  return 'zh';
}

type MobileI18nContextValue = {
  locale: MobileLocale;
  setLocale: (next: MobileLocale) => void;
  toggleLocale: () => void;
  t: (key: MobileMessageKey, vars?: Record<string, string | number | null | undefined>) => string;
  sharedCommon: (key: string, fallback?: string) => string;
  formatTimestamp: (unixSecsOrMs: number | null | undefined) => string;
};

const MobileI18nContext = createContext<MobileI18nContextValue | null>(null);

export function MobileI18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<MobileLocale>(detectInitialLocale);

  const setLocale = useCallback((next: MobileLocale) => {
    setLocaleState(next);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
      document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en';
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  }, [locale]);

  const toggleLocale = useCallback(() => {
    setLocale(locale === 'zh' ? 'en' : 'zh');
  }, [locale, setLocale]);

  const t = useCallback(
    (key: MobileMessageKey, vars?: Record<string, string | number | null | undefined>) => {
      let text = dictionaries[locale][key] ?? zhMessages[key] ?? key;
      if (vars) {
        for (const [varName, value] of Object.entries(vars)) {
          text = text.replaceAll(`{{${varName}}}`, String(value ?? ''));
        }
      }
      return text;
    },
    [locale],
  );

  /** Lightweight inline common lookup (no desktop i18n catalog import). */
  const sharedCommon = useCallback(
    (key: string, fallback = '') => {
      const mobileKey = `common.${key}` as MobileMessageKey;
      const val = dictionaries[locale][mobileKey];
      return typeof val === 'string' ? val : fallback;
    },
    [locale],
  );

  const formatTimestamp = useCallback(
    (unixSecsOrMs: number | null | undefined) => {
      if (!unixSecsOrMs || !Number.isFinite(unixSecsOrMs)) return '—';
      const ms = unixSecsOrMs > 1e12 ? unixSecsOrMs : unixSecsOrMs * 1000;
      const d = new Date(ms);
      return d.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
    },
    [locale],
  );

  const value = useMemo<MobileI18nContextValue>(
    () => ({ locale, setLocale, toggleLocale, t, sharedCommon, formatTimestamp }),
    [locale, setLocale, toggleLocale, t, sharedCommon, formatTimestamp],
  );

  return <MobileI18nContext.Provider value={value}>{children}</MobileI18nContext.Provider>;
}

export function useMobileI18n(): MobileI18nContextValue {
  const ctx = useContext(MobileI18nContext);
  if (!ctx) throw new Error('useMobileI18n must be used within MobileI18nProvider');
  return ctx;
}
