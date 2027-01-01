import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/** A class that no longer exists is `undefined` at runtime, and neither TypeScript nor the build says so.
 *  Found are `styles.name` and `styles['name']`. A class chosen by a variable is not: check those by hand before removing one. */
const root = fileURLToPath(new URL('../../src/', import.meta.url));
const files = readdirSync(root, { recursive: true }).map((name) => name.replaceAll('\\', '/'));
const code = new Map(files.filter((name) => /\.tsx?$/.test(name)).map((name) => [name, readFileSync(path.join(root, name), 'utf8')]));
const resolve = (from, to) => path.posix.join(path.posix.dirname(from), to);
const classesOf = (css) => new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/:global\([^)]*\)/g, '').matchAll(/\.([A-Za-z_][\w-]*)/g)].map((match) => match[1]));
const escape = (name) => name.replace(/[$]/g, '\\$&');

/** Module by file and local name, also where one file passes the classes of its module on to others. */
function bindings() {
  const passedOn = new Map();
  const bound = [];
  for (const [file, text] of code) for (const [, local, from] of text.matchAll(/import (\w+) from '(\.[^']*\.module\.css)'/g)) {
    const sheet = resolve(file, from);
    bound.push({ file, local, sheet });
    for (const [, name] of text.matchAll(new RegExp(`export \\{ ${local} as (\\w+) \\}`, 'g'))) passedOn.set(`${file.replace(/\.tsx?$/, '')}#${name}`, sheet);
  }
  for (const [file, text] of code) for (const [, list, from] of text.matchAll(/import (?:\w+, )?\{([^}]*)\} from '(\.[^']*)'/g)) for (const item of list.split(',')) {
    const [name, local = name] = item.trim().split(/\s+as\s+/);
    const sheet = passedOn.get(`${resolve(file, from).replace(/\.tsx?$/, '')}#${name}`);
    if (sheet) bound.push({ file, local, sheet });
  }
  return bound;
}

test('every class a component takes from its style sheet exists there', () => {
  const bound = bindings();
  assert.ok(bound.length > 80);
  assert.ok(bound.some(({ file, sheet }) => file.endsWith('McpWorkspace.tsx') && sheet.endsWith('DocumentWorkspace.module.css')), 'classes passed on by another file are followed');
  const sheets = new Map();
  const missing = [];
  for (const { file, local, sheet } of bound) {
    if (!sheets.has(sheet)) sheets.set(sheet, classesOf(readFileSync(path.join(root, sheet), 'utf8')));
    const used = new Set([...code.get(file).matchAll(new RegExp(`(?<![\\w.$])${escape(local)}(?:\\.(\\w+)|\\['([\\w-]+)'\\])`, 'g'))].map((match) => match[1] ?? match[2]));
    for (const name of used) if (!sheets.get(sheet).has(name)) missing.push(`${file}: ${local}.${name}`);
  }
  // In this file a document read from disk has the same name inside one function.
  const local = new Set(['features/memory/MemoryWorkspace.tsx: doc.text', 'features/memory/MemoryWorkspace.tsx: doc.fingerprint']);
  assert.deepEqual(missing.filter((item) => !local.has(item)), []);
});
