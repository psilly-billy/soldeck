import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';

export default function NotFound() {
  return (
    <main id="main-content" className="page-content">
      <div className="mx-auto grid max-w-xl gap-4 rounded-xl border border-border bg-card p-6">
        <h1 className="text-base font-semibold tracking-tight text-foreground">Page not found</h1>
        <p className="text-sm leading-relaxed text-muted-foreground">
          The requested resource or environment could not be found in your organization.
        </p>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Link href="/" className={buttonVariants({ size: 'sm' })}>
            Back to Projects
          </Link>
        </div>
      </div>
    </main>
  );
}
