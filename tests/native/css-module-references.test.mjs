import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'vite';

const root = fileURLToPath(new URL('../../', import.meta.url));

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]
  ));
}

/** Class names a CSS Module exports: `:global(...)`, comments, strings and urls do not count. */
function definedClasses(css) {
  const rules = css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '')
    .replace(/url\([^)]*\)/g, '')
    .replace(/:global\([^)]*\)/g, '');
  return new Set([...rules.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((match) => match[1]));
}

/** Classes a source file reads from its CSS Module imports and the module does not define. */
function undefinedReferences(source, fileName, readCss) {
  const { program, errors } = parseSync(fileName, source);
  assert.deepEqual(errors, [], `${fileName} does not parse`);
  const modules = new Map();
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || !statement.source.value.endsWith('.module.css')) continue;
    const name = statement.specifiers.find((item) => item.type === 'ImportDefaultSpecifier')?.local.name;
    if (name) modules.set(name, definedClasses(readCss(statement.source.value)));
  }
  const missing = [];
  const visit = (node) => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    if (node.type === 'MemberExpression' && node.object.type === 'Identifier' && modules.has(node.object.name)) {
      const { property } = node;
      const name = !node.computed ? property.name
        : property.type === 'Literal' ? property.value
          : property.type === 'TemplateLiteral' && !property.expressions.length ? property.quasis[0].value.cooked : null;
      if (typeof name === 'string' && !modules.get(node.object.name).has(name)) {
        missing.push(`${fileName}:${source.slice(0, node.start).split('\n').length} ${node.object.name}.${name}`);
      }
    }
    Object.values(node).forEach(visit);
  };
  if (modules.size) visit(program.body);
  return missing;
}

test('the check reports a class the CSS Module does not define', () => {
  const css = '/* .ghost */ .row:hover > .name { width: .5em } :global(.outer) .row { background: url(a.png) }';
  const source = [
    "import styles from './A.module.css';",
    "const label = t('tools.styles.ghost');",
    'export const A = () => <a className={`${styles.row} ${styles.fileDir}`}><b className={styles["name"]} /><i className={styles?.ghost} /><u className={styles.outer} /></a>;',
  ].join('\n');
  assert.deepEqual(undefinedReferences(source, 'A.tsx', () => css), [
    'A.tsx:3 styles.fileDir', 'A.tsx:3 styles.ghost', 'A.tsx:3 styles.outer',
  ]);
});

test('every CSS Module class referenced from src is defined', () => {
  const missing = [];
  let checked = 0;
  for (const file of files(join(root, 'src'))) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = readFileSync(file, 'utf8');
    if (!source.includes('.module.css')) continue;
    checked += 1;
    missing.push(...undefinedReferences(source, relative(root, file), (path) => readFileSync(resolve(dirname(file), path), 'utf8')));
  }
  assert.ok(checked > 50, `only ${checked} files import a CSS Module`);
  assert.deepEqual(missing, []);
});
