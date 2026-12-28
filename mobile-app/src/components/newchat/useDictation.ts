import { useCallback, useEffect, useRef, useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';

interface RecognitionResultLike {
  isFinal?: boolean;
  length: number;
  [index: number]: { transcript?: string } | undefined;
}

interface RecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { resultIndex?: number; results: ArrayLike<RecognitionResultLike> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type RecognitionCtor = new () => RecognitionLike;

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function isInsecureContext(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext === false;
}

function dictationErrorKey(code: string) {
  if (code === 'not-allowed' || code === 'service-not-allowed') return 'chat.voiceDenied' as const;
  if (code === 'network') return 'chat.voiceNetwork' as const;
  if (code === 'audio-capture') return 'chat.voiceNoMic' as const;
  if (code === 'aborted' || code === 'no-speech') return null;
  return 'acp.voice.error' as const;
}

/**
 * Speech to text for the first message. It only adds to the draft and never sends.
 * Stopping, errors, or leaving the sheet always flush any interim words heard so far.
 */
export function useDictation(onText: (text: string) => void) {
  const { t, locale } = useMobileI18n();
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const current = useRef<RecognitionLike | null>(null);
  const interimRef = useRef('');
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const showInterim = (text: string) => {
    interimRef.current = text;
    setInterim(text);
  };

  const finish = useCallback(() => {
    const rest = interimRef.current;
    current.current = null;
    interimRef.current = '';
    setInterim('');
    setListening(false);
    if (rest.trim()) onTextRef.current(rest);
  }, []);

  const stop = useCallback(() => {
    const rec = current.current;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
    }
    finish();
    if (rec) {
      try {
        rec.stop();
      } catch {
        // It had ended by itself.
      }
    }
  }, [finish]);

  useEffect(() => stop, [stop]);

  const toggle = () => {
    if (listening) {
      stop();
      return;
    }
    setNotice(null);
    const Ctor = recognitionCtor();
    if (!Ctor) {
      setNotice(t(isInsecureContext() ? 'chat.voiceInsecureContext' : 'chat.voiceUnsupported'));
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = locale === 'zh' ? 'zh-CN' : 'en-US';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (ev) => {
        let final = '';
        let pending = '';
        for (let i = ev.resultIndex ?? 0; i < ev.results.length; i += 1) {
          const text = ev.results[i]?.[0]?.transcript ?? '';
          if (ev.results[i]?.isFinal) final += text;
          else pending += text;
        }
        if (final.trim()) onTextRef.current(final);
        showInterim(pending);
      };
      rec.onerror = (ev) => {
        const key = dictationErrorKey((ev.error ?? '').toLowerCase());
        if (key) setNotice(t(key));
        stop();
      };
      rec.onend = () => {
        if (current.current === rec) finish();
      };
      current.current = rec;
      setListening(true);
      rec.start();
    } catch {
      setNotice(t('acp.voice.error'));
      stop();
    }
  };

  const clearNotice = useCallback(() => setNotice(null), []);
  return { supported: recognitionCtor() !== null, listening, interim, notice, toggle, stop, clearNotice };
}
