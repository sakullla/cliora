/**
 * Looks for personal data in the files Git tracks: home folders of real people, private keys and
 * access tokens, and the words listed in `.git/info/privacy-words` (one per line, never committed).
 * Only the place is printed, not what was found. Usage: node scripts/check-privacy.mjs
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Made-up people of fixtures and documentation. A new sample uses one of these. */
const SAMPLE_NAMES = new Set(['al', 'alice', 'alice2', 'bad', 'bob', 'com1', 'con', 'con.txt', 'demo', 'demouser', 'dev', 'developer', 'example', 'fixture', 'fixture-user', 'local', 'me', 'nul', 'other', 'someone', 'source-user', 'test', 'tester', 'trailing', 'u', 'user', 'x']);
const HOME = /(?:\/Users\/|\b[A-Za-z]:(?:\\{1,4}|\/)Users(?:\\{1,4}|\/))([A-Za-z0-9][A-Za-z0-9_.-]*)/g;
const SECRET = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----\s*(?:\\n)?[A-Za-z0-9+/]{40}|\bgh[pousr]_[A-Za-z0-9]{36}\b|\bAKIA[0-9A-Z]{16}\b/g;

export function findPrivate(text, words = []) {
  const found = [];
  const at = (index) => text.slice(0, index).split('\n').length;
  for (const match of text.matchAll(HOME)) if (!SAMPLE_NAMES.has(match[1].toLowerCase().replace(/[.]+$/, ''))) found.push({ line: at(match.index), kind: 'home folder' });
  for (const match of text.matchAll(SECRET)) found.push({ line: at(match.index), kind: 'key or token' });
  const lower = text.toLowerCase();
  for (const word of words) for (let index = lower.indexOf(word); index >= 0; index = lower.indexOf(word, index + word.length)) found.push({ line: at(index), kind: 'listed word' });
  return found;
}

export function checkRepository() {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const list = path.resolve(root, git('rev-parse', '--git-path', 'info/privacy-words').trim());
  const words = fs.existsSync(list) ? fs.readFileSync(list, 'utf8').split('\n').map((word) => word.trim().toLowerCase()).filter((word) => word.length > 2) : [];
  return git('ls-files', '-z').split('\0').filter(Boolean).flatMap((file) => {
    const full = path.join(root, file);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return [];
    const bytes = fs.readFileSync(full);
    if (bytes.subarray(0, 8000).includes(0)) return [];
    return findPrivate(bytes.toString('utf8'), words).map((item) => ({ file, ...item }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const found = checkRepository();
  for (const { file, line, kind } of found) console.error(`${file}:${line}: ${kind}`);
  console.log(found.length ? `${found.length} places to clean` : 'No personal data found');
  process.exitCode = found.length ? 1 : 0;
}
