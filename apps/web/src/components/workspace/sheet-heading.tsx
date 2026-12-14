'use client';

import { useState, type ReactNode } from 'react';
import { cn } from 'cn';
import { SheetDescription, SheetTitle } from '@/components/ui/sheet';

/* ------------------------------------------------------------------ */
/* Pieces shared with the Rotate sheet and the Remove dialog           */
/* ------------------------------------------------------------------ */

/**
 * Returns `value`, or the last non-null value once it becomes null, so a sheet
 * keeps its content on screen while it animates out.
 */
export function useLastPresent<T>(value: T | null): T | null {
  const [last, setLast] = useState(value);
  if (value !== null && value !== last) setLast(value);
  return value ?? last;
}

/** Icon tile, title, and one-sentence description. Leaves room for the sheet's close button. */
export function SheetHeading({ icon, title, description, className }: {
  icon: ReactNode; title: ReactNode; description: ReactNode; className?: string;
}) {
  return (
    <div className={cn('flex items-start gap-3 pr-10', className)}>
      <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-border bg-muted/60 text-primary">
        {icon}
      </span>
      <div className="min-w-0">
        <SheetTitle className="break-words text-base font-semibold leading-6 tracking-tight">{title}</SheetTitle>
        <SheetDescription className="mt-0.5 text-[13px] leading-relaxed">{description}</SheetDescription>
      </div>
    </div>
  );
}
