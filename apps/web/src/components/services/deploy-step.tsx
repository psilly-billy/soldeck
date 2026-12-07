import type { ReactNode } from 'react';

/** A numbered step of the Deploy flow: 1. Source, 2. Repository or Image, 3. Service, 4. Review. */
export function DeployStep({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <section className="grid min-w-0 gap-3" aria-label={title}>
      <h2 className="text-sm font-semibold">{number}. {title}</h2>
      {children}
    </section>
  );
}
