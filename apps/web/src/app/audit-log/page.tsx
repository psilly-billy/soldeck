import { redirect } from 'next/navigation';
import { auditLogRedirectHref, type PageSearchParams } from '@/lib/workspace-urls';

export const dynamic = 'force-dynamic';

/** Legacy URL. Redirects to `/activity`, keeping the query string intact. */
export default async function AuditLogPage({
  searchParams,
}: {
  searchParams?: Promise<PageSearchParams>;
}) {
  redirect(auditLogRedirectHref(await searchParams));
}
