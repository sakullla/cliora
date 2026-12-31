import { maskDetectedSecrets } from '../../lib/contextText.ts';

/** Preview only. Keep template parameters and stored secret references intact. */
export function maskPlainSecrets(text: string): { text: string; count: number } {
  return maskDetectedSecrets(text, true);
}
