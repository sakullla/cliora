import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { startInterfaceDensity } from './lib/interfaceDensity';
import i18n from './i18n';
import './style.css';

// Disable macOS WKWebView native spellcheck / inline autocorrect ("teh" -> "The") across
// developer inputs (project filters, CLI commands, prompts, code identifiers) unless an
// element explicitly opts in with spellcheck="true".
document.addEventListener('focusin', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable)) return;
  if (target.getAttribute('spellcheck') === 'true') return;
  target.spellcheck = false;
  target.setAttribute('spellcheck', 'false');
  target.setAttribute('autocorrect', 'off');
  target.setAttribute('autocapitalize', 'off');
}, true);

// Screen reader pronunciation and :lang() layout rules follow the in-app choice.
function setDocumentLanguage(language: string) {
  document.documentElement.lang = language === 'zh' ? 'zh-CN' : language;
}
setDocumentLanguage(i18n.language);
i18n.on('languageChanged', setDocumentLanguage);

// Before the first render, so nothing is laid out at one density and painted at another.
startInterfaceDensity();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
