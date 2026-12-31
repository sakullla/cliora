import { readFileSync } from 'node:fs';
import { transformWithOxc } from 'vite';

const source = new URL('../../../src/lib/feedback.ts', import.meta.url);
export const programErrorUrl = new URL('../../../src/lib/programError.ts', import.meta.url).href;

/** `src/lib/feedback.ts` as a data URL whose i18n returns `texts[key]`, or the key itself. */
export async function feedbackUrl({ language = 'zh', texts = {} } = {}) {
  const { code } = await transformWithOxc(readFileSync(source, 'utf8'), 'feedback.ts');
  const linked = code.replace(/^import .+;$/gm, (line) => {
    if (line.includes('../i18n')) return `const texts = ${JSON.stringify(texts)}; const i18n = { language: '${language}', resolvedLanguage: '${language}', t: key => texts[key] ?? key };`;
    if (line.includes('./programError')) return line.replace(/(["'])\.\/programError(?:\.ts)?\1/, `'${programErrorUrl}'`);
    throw new Error(`Unexpected runtime dependency: ${line}`);
  });
  return `data:text/javascript;base64,${Buffer.from(linked).toString('base64')}`;
}
