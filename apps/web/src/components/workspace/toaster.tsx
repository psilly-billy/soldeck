'use client';

import { useEffect } from 'react';
import { CircleCheck, Info, TriangleAlert, X } from 'lucide-react';
import { cn } from 'cn';
import { useWorkspace, type Toast } from './workspace-context';

const TONE = {
  success: { icon: CircleCheck, className: 'text-success' },
  danger: { icon: TriangleAlert, className: 'text-destructive' },
  info: { icon: Info, className: 'text-primary' },
} as const;

function ToastCard({ toast, dismiss }: { toast: Toast; dismiss: (id: number) => void }) {
  const { icon: Icon, className } = TONE[toast.tone];
  const onDismiss = () => dismiss(toast.id);

  // `dismiss` is stable, so the timer survives workspace re-renders.
  useEffect(() => {
    const timer = setTimeout(() => dismiss(toast.id), toast.tone === 'danger' ? 12000 : 6000);
    return () => clearTimeout(timer);
  }, [dismiss, toast.id, toast.tone]);

  return (
    <div
      role={toast.tone === 'danger' ? 'alert' : 'status'}
      className="pointer-events-auto flex w-full items-start gap-2.5 rounded-2xl border border-border bg-popover p-3.5 text-popover-foreground shadow-lg animate-in fade-in slide-in-from-bottom-2 duration-200"
    >
      <Icon size={16} className={cn('mt-0.5 shrink-0', className)} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="break-words text-[13px] font-medium leading-snug">{toast.title}</p>
        {toast.description && (
          <p className="mt-0.5 line-clamp-4 whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
            {toast.description}
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="-m-1 grid size-6 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
        aria-label="Dismiss notification"
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

/** Bottom-right stack of transient confirmations and failures for the workspace. */
export function Toaster() {
  const { toasts, dismissToast } = useWorkspace();
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-4 bottom-4 z-[60] flex flex-col items-end gap-2 sm:left-auto sm:w-[22rem]"
    >
      {toasts.map(toast => (
        <ToastCard key={toast.id} toast={toast} dismiss={dismissToast} />
      ))}
    </div>
  );
}
