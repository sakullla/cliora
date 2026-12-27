import { useLayoutEffect, useState } from 'react';
import { isWebCompanionRuntime } from '../lib/mobileClient';
import { isIosBrowser, isStandaloneDisplayMode } from '../lib/pwaServiceWorker';

type InstallPrompt = Event & {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

const HIDE_HINT = 'cliora.pwa.hideInstallHint';

function installPlatform(): 'ios' | 'iosChrome' | 'android' | 'wechat' | null {
  if (!isWebCompanionRuntime() || !window.isSecureContext) return null;
  const ua = navigator.userAgent;
  if (/MicroMessenger/i.test(ua)) return 'wechat';
  if (isIosBrowser(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) {
    return /CriOS/i.test(ua) ? 'iosChrome' : 'ios';
  }
  return /Android/i.test(ua) ? 'android' : null;
}

// Retain the single-use browser event across navigation between screens.
export function usePwaInstall() {
  const [platform] = useState(installPlatform);
  const [standalone, setStandalone] = useState(isStandaloneDisplayMode);
  const [installed, setInstalled] = useState(false);
  const [prompt, setPrompt] = useState<InstallPrompt | null>(null);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem(HIDE_HINT) === '1'; } catch { return false; }
  });

  useLayoutEffect(() => {
    if (!platform || installed) return;
    const media = window.matchMedia('(display-mode: standalone)');
    const syncDisplay = () => setStandalone(isStandaloneDisplayMode());
    const onPrompt = (event: Event) => {
      if (platform !== 'android' || isStandaloneDisplayMode()) return;
      event.preventDefault();
      setPrompt(event as InstallPrompt);
    };
    const onInstalled = () => {
      setInstalled(true);
      setPrompt(null);
    };
    media.addEventListener('change', syncDisplay);
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      media.removeEventListener('change', syncDisplay);
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, [platform, installed]);

  if (!platform || standalone || installed) return null;
  const dismiss = () => {
    setHidden(true);
    try { localStorage.setItem(HIDE_HINT, '1'); } catch { /* Session only. */ }
  };
  const install = prompt && (async () => {
    setPrompt(null);
    setBusy(true);
    try {
      await prompt.prompt();
      if ((await prompt.userChoice).outcome === 'accepted') setInstalled(true);
    } finally {
      setBusy(false);
    }
  });
  return { platform, hidden, dismiss, busy, install };
}

export type PwaInstall = ReturnType<typeof usePwaInstall>;
