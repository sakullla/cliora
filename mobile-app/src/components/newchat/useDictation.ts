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
  const win = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

/** Speech to text for the first message. It only adds to the draft and never sends. */
export function useDictation(onText: (text: string) => void) {
  const { t, locale } = useMobileI18n();
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const current = useRef<RecognitionLike | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const stop = useCallback(() => {
    const rec = current.current;
    current.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.stop();
      } catch {
        // It had ended by itself.
      }
    }
    setListening(false);
    setInterim('');
  }, []);

  useEffect(() => stop, [stop]);

  const toggle = () => {
    if (listening) {
      stop();
      return;
    }
    setNotice(null);
    const Ctor = recognitionCtor();
    if (!Ctor) return;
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
        if (final) onTextRef.current(final);
        setInterim(pending);
      };
      rec.onerror = (ev) => {
        const code = (ev.error ?? '').toLowerCase();
        if (code === 'not-allowed' || code === 'service-not-allowed') setNotice(t('chat.voiceDenied'));
        else if (code !== 'aborted' && code !== 'no-speech') setNotice(t('acp.voice.error'));
        stop();
      };
      rec.onend = stop;
      current.current = rec;
      rec.start();
      setListening(true);
    } catch {
      setNotice(t('acp.voice.error'));
      stop();
    }
  };

  const clearNotice = useCallback(() => setNotice(null), []);
  return { supported: recognitionCtor() !== null, listening, interim, notice, toggle, stop, clearNotice };
}
