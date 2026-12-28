import { useCallback, useEffect, useRef, useState } from 'react';
import { useMobileI18n } from '../../i18n/mobileI18n';

type SpeechRecognitionAlternativeLike = {
  transcript?: string;
};

type SpeechRecognitionResultLike = {
  isFinal?: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
};

type SpeechRecognitionEventLike = {
  resultIndex?: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike | undefined;
  };
};

type SpeechRecognitionErrorEventLike = {
  error?: string;
};

type SpeechRecognitionInstanceLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type SpeechRecognitionCtorLike = new () => SpeechRecognitionInstanceLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtorLike | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtorLike;
    webkitSpeechRecognition?: SpeechRecognitionCtorLike;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function isInsecureContext(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext === false;
}

function voiceErrorKey(code: string) {
  if (code === 'not-allowed' || code === 'service-not-allowed') return 'chat.voiceDenied' as const;
  if (code === 'network') return 'chat.voiceNetwork' as const;
  if (code === 'audio-capture') return 'chat.voiceNoMic' as const;
  if (code === 'aborted' || code === 'no-speech') return null;
  return 'acp.voice.error' as const;
}

/**
 * Speech to text with the recognition of the browser. The words go to `onText` for the draft; nothing is ever
 * sent. Leaving the conversation, losing `allowed` or an error stops it; what was heard until then is kept.
 */
export function useVoiceDictation({
  allowed,
  onText,
  onToast,
}: {
  allowed: boolean;
  onText: (text: string) => void;
  onToast: (message: string) => void;
}) {
  const { t, locale } = useMobileI18n();
  const recognitionRef = useRef<SpeechRecognitionInstanceLike | null>(null);
  const interimRef = useRef('');
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');

  const showInterim = (text: string) => {
    interimRef.current = text;
    setInterim(text);
  };

  /** Words that were heard but not final yet go to the draft as well. */
  const finish = useCallback(() => {
    const rest = interimRef.current;
    recognitionRef.current = null;
    interimRef.current = '';
    setInterim('');
    setListening(false);
    if (rest.trim()) onTextRef.current(rest);
  }, []);

  const abort = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
    finish();
    try {
      recognition.abort();
    } catch {
      // It has stopped already.
    }
  }, [finish]);

  useEffect(() => abort, [abort]);
  useEffect(() => {
    if (!allowed) abort();
  }, [allowed, abort]);

  /** Ends the dictation and immediately keeps what was heard. */
  const stop = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
    finish();
    try {
      recognition.stop();
    } catch {
      // It has stopped already.
    }
  }, [finish]);

  const start = () => {
    if (!allowed || recognitionRef.current) return;
    const Recognition = getSpeechRecognitionCtor();
    if (!Recognition) {
      onToast(t(isInsecureContext() ? 'chat.voiceInsecureContext' : 'chat.voiceUnsupported'));
      return;
    }
    try {
      const recognition = new Recognition();
      recognition.lang = locale === 'zh' ? 'zh-CN' : 'en-US';
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.onresult = (event) => {
        let final = '';
        let pending = '';
        for (let index = event.resultIndex ?? 0; index < event.results.length; index += 1) {
          const result = event.results[index];
          const words = result?.[0]?.transcript ?? '';
          if (result?.isFinal) final += words;
          else pending += words;
        }
        if (final.trim()) onTextRef.current(final);
        showInterim(pending);
      };
      recognition.onerror = (event) => {
        finish();
        const key = voiceErrorKey((event?.error ?? '').toLowerCase());
        if (key) onToast(t(key));
      };
      recognition.onend = () => {
        if (recognitionRef.current === recognition) finish();
      };
      recognitionRef.current = recognition;
      setListening(true);
      recognition.start();
    } catch {
      finish();
      onToast(t('acp.voice.error'));
    }
  };

  return { supported: getSpeechRecognitionCtor() !== null, listening, interim, start, stop };
}
