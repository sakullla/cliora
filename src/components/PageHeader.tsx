import type { ReactNode } from 'react';

export function PageHeader({ title, subtitle, actions, compact = false, variant }: { title: string; subtitle?: string; actions?: ReactNode; compact?: boolean; variant?: 'hero' }) {
  return <header className="page-head" data-compact={compact || undefined} data-variant={variant}><div><h1 tabIndex={-1}>{title}</h1>{subtitle && <p>{subtitle}</p>}</div>{actions && <div className="page-head-actions">{actions}</div>}</header>;
}
