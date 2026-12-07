import { redirect } from 'next/navigation';
import { operationsRedirectHref, type PageSearchParams } from '@/lib/workspace-urls';

export const dynamic = 'force-dynamic';

/** Legacy URL. Redirects to `/activity?category=operations`, mapping compatible query parameters. */
export default async function OperationsPage({
  searchParams,
}: {
  searchParams?: Promise<PageSearchParams>;
}) {
  redirect(operationsRedirectHref(await searchParams));
}
