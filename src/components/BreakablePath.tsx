import { Fragment } from 'react';

/** Keep each name together when possible, without adding spaces to copied paths. */
export function BreakablePath({ path }: { path: string }) {
  const parts = path.split(/([\\/])/);
  const segments: string[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    const segment = parts[index] + (parts[index + 1] ?? '');
    if (segment) segments.push(segment);
  }
  return <>{segments.map((segment, index) =>
    <Fragment key={index}>{index > 0 && <wbr />}{segment}</Fragment>,
  )}</>;
}
