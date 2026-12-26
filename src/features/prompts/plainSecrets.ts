/** A label people write before a password, then its value on the same line. References to stored secrets are not plain. */
const LABELLED = /((?:密码|口令|密钥|\b(?<!cliora-)(?:password|passwd|pwd|api[ _-]?key|(?:access |auth )?token|secret))[ \t]*(?:[:：=]|是)[ \t]*)([^\s，。；、]+)/gi;
const MASK = '••••••';

/** Hides labelled passwords for reading. It never changes what is stored, copied or sent. */
export function maskPlainSecrets(text: string): { text: string; count: number } {
  let count = 0;
  const masked = text.replace(LABELLED, (whole, label: string, value: string) => {
    if (value.includes('{{') || value.length < 4) return whole;
    count += 1;
    return label + MASK;
  });
  return { text: masked, count };
}
