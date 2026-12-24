import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { startInterfaceDensity } from './lib/interfaceDensity';
import './i18n';
import './style.css';

// Disable macOS WKWebView native spellcheck / inline autocorrect ("etoe" -> "Toe") across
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

// Before the first render, so nothing is laid out at one density and painted at another.
startInterfaceDensity();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
