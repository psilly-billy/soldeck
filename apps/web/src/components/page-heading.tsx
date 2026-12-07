import type { ReactNode } from 'react';

export function PageHeading({ title, description, eyebrow, children }: {
  title: string; description: ReactNode; eyebrow?: string; children?: ReactNode;
}) {
  return <header className="page-heading flex flex-wrap items-start justify-between gap-4">
    <div className="min-w-0">{eyebrow && <p className="eyebrow">{eyebrow}</p>}<h1>{title}</h1><p className="page-description">{description}</p></div>
    {children}
  </header>;
}
