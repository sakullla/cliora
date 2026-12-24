import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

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
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const modules = new Map();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.moduleSpecifier.text.endsWith('.module.css')) continue;
    const name = statement.importClause?.name?.text;
    if (name) modules.set(name, definedClasses(readCss(statement.moduleSpecifier.text)));
  }
  const missing = [];
  const check = (node, owner, name) => {
    if (!ts.isIdentifier(owner) || !modules.has(owner.text) || modules.get(owner.text).has(name)) return;
    const { line } = tree.getLineAndCharacterOfPosition(node.getStart());
    missing.push(`${fileName}:${line + 1} ${owner.text}.${name}`);
  };
  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node)) check(node, node.expression, node.name.text);
    else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) check(node, node.expression, node.argumentExpression.text);
    ts.forEachChild(node, visit);
  };
  if (modules.size) visit(tree);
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
