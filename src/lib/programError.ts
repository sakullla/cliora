/**
 * Exceptions the JavaScript engine raises for a defect in the app. Their text ("Cannot read
 * properties of undefined") says nothing to a reader. This module has no imports, so pure models
 * can use it too; the words shown instead come from `errorMessage` in `feedback.ts`.
 */
const PROGRAM_ERRORS: ReadonlySet<string> = new Set([
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'EvalError',
  'URIError',
  'InternalError',
]);

/** A classified failure (it carries a `code`) and a plain `Error` with a written message are not one. */
export function isProgramError(error: unknown): error is Error {
  if (!(error instanceof Error) || typeof (error as { code?: unknown }).code === 'string') return false;
  return PROGRAM_ERRORS.has(error.name);
}

const reported = new WeakSet<Error>();

/** Writes the original to the console, once per exception. Only the exception itself: no arguments, no form content. */
export function reportProgramError(error: Error): void {
  if (reported.has(error)) return;
  reported.add(error);
  console.error('Unexpected program error', error);
}
