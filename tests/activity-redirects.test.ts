import { describe, expect, it } from 'vitest';
import { auditLogRedirectHref, operationsRedirectHref } from '../apps/web/src/lib/workspace-urls';
import AuditLogPage from '../apps/web/src/app/audit-log/page';
import OperationsPage from '../apps/web/src/app/operations/page';

const redirectTo = (url: string) => ({ digest: `NEXT_REDIRECT;replace;${url};307;` });

describe('Activity redirect mapping', () => {
  it('maps /audit-log to /activity while preserving query parameters unchanged', () => {
    expect(auditLogRedirectHref()).toBe('/activity');
    expect(auditLogRedirectHref({})).toBe('/activity');
    expect(
      auditLogRedirectHref({
        cloudTargetId: 'ct-1',
        environmentId: 'env-1',
        action: 'operation_completed',
        outcome: 'succeeded',
        from: '2026-11-01T00:00:00Z',
        to: '2026-11-30T23:59:59Z',
      }),
    ).toBe(
      '/activity?cloudTargetId=ct-1&environmentId=env-1&action=operation_completed&outcome=succeeded&from=2026-11-01T00%3A00%3A00Z&to=2026-11-30T23%3A59%3A59Z',
    );
  });

  it('maps /operations to /activity?category=operations, forwards environmentId, maps status -> outcome, and drops obsolete filters', () => {
    expect(operationsRedirectHref()).toBe('/activity?category=operations');
    expect(
      operationsRedirectHref({
        environmentId: 'env-2',
        status: 'awaiting_confirmation',
        operationType: 'db_restore',
        ownership: 'managed',
      }),
    ).toBe('/activity?category=operations&environmentId=env-2&outcome=awaiting_confirmation');

    // status=all is ignored; explicit outcome wins over status
    expect(operationsRedirectHref({ status: 'all', operationType: 'job_run', ownership: 'external' })).toBe(
      '/activity?category=operations',
    );
    expect(operationsRedirectHref({ outcome: 'failed', status: 'running' })).toBe(
      '/activity?category=operations&outcome=failed',
    );
    // Accepts both canonical projectId and legacy cloudTargetId, outputting projectId.
    expect(operationsRedirectHref({ cloudTargetId: 'ct-1', environmentId: 'env-1' })).toBe(
      '/activity?category=operations&projectId=ct-1&environmentId=env-1',
    );
    expect(operationsRedirectHref({ projectId: 'ct-2', environmentId: 'env-2' })).toBe(
      '/activity?category=operations&projectId=ct-2&environmentId=env-2',
    );
  });

  it('redirects /audit-log and /operations server pages via next/navigation redirect()', async () => {
    await expect(
      AuditLogPage({ searchParams: Promise.resolve({ cloudTargetId: 'ct-9', outcome: 'failed' }) }),
    ).rejects.toMatchObject(redirectTo('/activity?cloudTargetId=ct-9&outcome=failed'));

    await expect(
      OperationsPage({
        searchParams: Promise.resolve({
          environmentId: 'env-9',
          status: 'failed',
          operationType: 'db_backup',
          ownership: 'external',
        }),
      }),
    ).rejects.toMatchObject(redirectTo('/activity?category=operations&environmentId=env-9&outcome=failed'));
  });
});
