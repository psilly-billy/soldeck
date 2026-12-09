import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  getAuditLogEntry,
  queryAuditLog,
  rejectAuditLogMutation,
} from '../apps/web/src/audit-log-api';
import * as auditLogRoute from '../apps/web/src/app/api/audit-log/route';
import * as auditLogEntryRoute from '../apps/web/src/app/api/audit-log/[id]/route';
import {
  REDACTED_VALUE,
  sanitizeAuditDetails,
  type AuditLogEntry,
  type AuditLogPage,
} from '../packages/core/src/audit-log';
import { applications } from '../packages/db/src/applications';
import { auditLogExplorer } from '../packages/db/src/audit-log';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { linkedRequest } from './access-cookie';
import { createHarness } from './harness';

function getRequest(query = '') {
  return new Request(`http://localhost/api/audit-log${query ? `?${query}` : ''}`, {
    method: 'GET',
  });
}

describe('Audit Log Explorer (Ticket 09)', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const otherOrganizationId = randomUUID();

  const getExplorer = async () => auditLogExplorer(harness.pool, DEFAULT_ORGANIZATION_ID);
  const getOtherExplorer = async () => auditLogExplorer(harness.pool, otherOrganizationId);

  let appAlphaId: string;
  let appBetaId: string;
  let envDevId: string;
  let envProdId: string;
  let targetSharedId: string;
  let targetProdId: string;
  let otherOrgEntryId: string;
  let sensitiveEntryId: string;
  let failedEntryId: string;

  beforeAll(async () => {
    harness = await createHarness();
    await harness.pool.query(
      'INSERT INTO organizations (id, name) VALUES ($1, $2)',
      [otherOrganizationId, 'Other Organization'],
    );

    const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const otherApps = applications(harness.pool, otherOrganizationId);

    // Seed Default Organization Cloud Targets, Applications, Environments, and mutations
    const sharedTarget = await harness.targets.register({
      projectId: 'audit-shared-proj',
      displayName: 'Audit Shared Target',
      defaultRegion: 'us-central1',
    });
    targetSharedId = sharedTarget.id;

    const prodTarget = await harness.targets.register({
      projectId: 'audit-prod-proj',
      displayName: 'Audit Prod Target',
      defaultRegion: 'europe-west1',
    });
    targetProdId = prodTarget.id;

    const appAlpha = await apps.createApplication({ name: 'Alpha API' });
    appAlphaId = appAlpha.id;
    await apps.renameApplication(appAlpha.id, { name: 'Alpha Core' });

    const appBeta = await apps.createApplication({ name: 'Beta Worker' });
    appBetaId = appBeta.id;

    const envDev = await apps.createEnvironment(appAlpha.id, {
      name: 'dev',
      cloudTargetId: sharedTarget.id,
      protectionTier: 'standard',
    });
    envDevId = envDev.id;

    const envProd = await apps.createEnvironment(appBeta.id, {
      name: 'prod',
      cloudTargetId: prodTarget.id,
      protectionTier: 'standard',
    });
    envProdId = envProd.id;
    await apps.setProtectionTier(envProd.id, 'protected');

    // Insert an entry with sensitive keys in details to verify redaction
    const { rows: [sensitiveRow] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO audit_log
         (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id::text AS id`,
      [
        DEFAULT_ORGANIZATION_ID,
        appBetaId,
        envProdId,
        targetProdId,
        'deployment worker',
        'secret_updated',
        'succeeded',
        {
          secretName: 'DATABASE_URL',
          value: 'postgres://super:secret@db/prod',
          token: 'ghp_1234567890',
          private_key: '-----BEGIN PRIVATE KEY-----',
          nested: {
            password: 'my-db-password',
            safeField: 'visible-value',
          },
          items: [{ apiKey: 'sk-live-999', label: 'ok' }],
        },
      ],
    );
    sensitiveEntryId = sensitiveRow.id;

    // Insert a failed entry with a distinct timestamp for outcome + date-range filtering
    const { rows: [failedRow] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO audit_log
         (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
       RETURNING id::text AS id`,
      [
        DEFAULT_ORGANIZATION_ID,
        appAlphaId,
        envDevId,
        targetSharedId,
        'migration worker',
        'deployment_failed',
        'failed',
        { deploymentId: 'dep-001', reason: 'schema migration exited 1' },
        '2025-06-15T12:00:00.000Z',
      ],
    );
    failedEntryId = failedRow.id;

    // Seed Other Organization data to verify strict tenant isolation
    const otherTarget = await harness.forOrganization(otherOrganizationId).register({
      projectId: 'other-org-proj',
      displayName: 'Other Org Target',
      defaultRegion: 'us-east1',
    });
    const otherApp = await otherApps.createApplication({ name: 'Other Org App' });
    await otherApps.createEnvironment(otherApp.id, {
      name: 'other-prod',
      cloudTargetId: otherTarget.id,
      protectionTier: 'protected',
    });

    const otherPage = await (await getOtherExplorer()).query({ limit: 1 });
    otherOrgEntryId = otherPage.entries[0].id;
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('returns paginated reverse-chronological Audit Log strictly scoped to Organization', async () => {
    const allIds: string[] = [];
    let cursor: string | undefined;
    let pages = 0;

    do {
      const params = new URLSearchParams({ limit: '3' });
      if (cursor) params.set('cursor', cursor);
      const response = await queryAuditLog(getRequest(params.toString()), getExplorer);
      expect(response.status).toBe(200);
      const body = (await response.json()) as AuditLogPage;
      expect(body.entries.length).toBeGreaterThan(0);
      expect(body.entries.length).toBeLessThanOrEqual(3);

      for (const entry of body.entries) {
        expect(entry.organizationId).toBe(DEFAULT_ORGANIZATION_ID);
        allIds.push(entry.id);
      }

      cursor = body.nextCursor ?? undefined;
      pages += 1;
    } while (cursor);

    expect(pages).toBeGreaterThanOrEqual(3);
    expect(allIds.length).toBeGreaterThanOrEqual(9);

    // Verify strictly descending numeric ID order (reverse-chronological) with no duplicates
    for (let i = 1; i < allIds.length; i++) {
      expect(BigInt(allIds[i - 1]) > BigInt(allIds[i])).toBe(true);
    }

    // Other Organization entries must never appear
    expect(allIds).not.toContain(otherOrgEntryId);

    // Filter options are strictly scoped to Organization
    const options = await (await getExplorer()).listFilterOptions();
    expect(options.applications.map(a => a.name)).not.toContain('Other Org App');
    expect(options.environments.map(e => e.name)).not.toContain('other-prod');
    expect(options.cloudTargets.map(t => t.projectId)).not.toContain('other-org-proj');
    expect(options.actions).toContain('environment_protection_changed');
    expect(options.outcomes).toEqual(expect.arrayContaining(['succeeded', 'failed']));
  });

  it('filters by Application, Environment, Cloud Target, action, outcome, and date range', async () => {
    // Filter by Application
    const byAppRes = await queryAuditLog(getRequest(`applicationId=${appAlphaId}`), getExplorer);
    expect(byAppRes.status).toBe(200);
    const byApp = (await byAppRes.json()) as AuditLogPage;
    expect(byApp.entries.length).toBeGreaterThanOrEqual(4);
    expect(byApp.entries.every(e => e.applicationId === appAlphaId)).toBe(true);

    // Filter by Environment
    const byEnvRes = await queryAuditLog(getRequest(`environmentId=${envProdId}`), getExplorer);
    expect(byEnvRes.status).toBe(200);
    const byEnv = (await byEnvRes.json()) as AuditLogPage;
    expect(byEnv.entries.length).toBeGreaterThanOrEqual(3);
    expect(byEnv.entries.every(e => e.environmentId === envProdId)).toBe(true);

    // Filter by Cloud Target
    const byTargetRes = await queryAuditLog(getRequest(`cloudTargetId=${targetProdId}`), getExplorer);
    expect(byTargetRes.status).toBe(200);
    const byTarget = (await byTargetRes.json()) as AuditLogPage;
    expect(byTarget.entries.length).toBeGreaterThanOrEqual(4);
    expect(byTarget.entries.every(e => e.cloudTargetId === targetProdId)).toBe(true);

    // Filter by Action
    const byActionRes = await queryAuditLog(
      getRequest('action=environment_protection_changed'),
      getExplorer,
    );
    expect(byActionRes.status).toBe(200);
    const byAction = (await byActionRes.json()) as AuditLogPage;
    expect(byAction.entries).toHaveLength(1);
    expect(byAction.entries[0]).toMatchObject({
      applicationId: appBetaId,
      applicationName: 'Beta Worker',
      environmentId: envProdId,
      environmentName: 'prod',
      cloudTargetId: targetProdId,
      cloudTargetName: 'Audit Prod Target',
      details: { previousTier: 'standard', protectionTier: 'protected' },
    });

    // Filter by Outcome
    const byOutcomeRes = await queryAuditLog(getRequest('outcome=failed'), getExplorer);
    expect(byOutcomeRes.status).toBe(200);
    const byOutcome = (await byOutcomeRes.json()) as AuditLogPage;
    expect(byOutcome.entries).toHaveLength(1);
    expect(byOutcome.entries[0].id).toBe(failedEntryId);

    // Filter by Date Range
    const byDateRes = await queryAuditLog(
      getRequest('from=2025-06-15T00:00:00.000Z&to=2025-06-15T23:59:59.000Z'),
      getExplorer,
    );
    expect(byDateRes.status).toBe(200);
    const byDate = (await byDateRes.json()) as AuditLogPage;
    expect(byDate.entries).toHaveLength(1);
    expect(byDate.entries[0].id).toBe(failedEntryId);

    // Rejects invalid filters with 400
    expect((await queryAuditLog(getRequest('applicationId=not-a-uuid'), getExplorer)).status).toBe(400);
    expect((await queryAuditLog(getRequest('limit=500'), getExplorer)).status).toBe(400);
    expect((await queryAuditLog(getRequest('from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z'), getExplorer)).status).toBe(400);
    expect((await queryAuditLog(getRequest('cursor=abc'), getExplorer)).status).toBe(400);
  });

  it('inspects single Audit Log entry with enriched names and sanitized parameters/diff', async () => {
    // Direct helper check
    expect(
      sanitizeAuditDetails({
        password: 'p',
        secret: 's',
        token: 't',
        private_key: 'k',
        value: 'v',
        safe: 'keep',
      }),
    ).toEqual({
      password: REDACTED_VALUE,
      secret: REDACTED_VALUE,
      token: REDACTED_VALUE,
      private_key: REDACTED_VALUE,
      value: REDACTED_VALUE,
      safe: 'keep',
    });

    const response = await getAuditLogEntry(sensitiveEntryId, getExplorer);
    expect(response.status).toBe(200);
    const entry = (await response.json()) as AuditLogEntry;
    expect(entry).toMatchObject({
      id: sensitiveEntryId,
      organizationId: DEFAULT_ORGANIZATION_ID,
      applicationId: appBetaId,
      applicationName: 'Beta Worker',
      environmentId: envProdId,
      environmentName: 'prod',
      cloudTargetId: targetProdId,
      cloudTargetName: 'Audit Prod Target',
      cloudTargetProjectId: 'audit-prod-proj',
      actor: 'deployment worker',
      action: 'secret_updated',
      outcome: 'succeeded',
    });
    expect(entry.details).toEqual({
      secretName: REDACTED_VALUE,
      value: REDACTED_VALUE,
      token: REDACTED_VALUE,
      private_key: REDACTED_VALUE,
      nested: {
        password: REDACTED_VALUE,
        safeField: 'visible-value',
      },
      items: [{ apiKey: REDACTED_VALUE, label: 'ok' }],
    });

    // Cross-organization and invalid IDs return 404
    expect((await getAuditLogEntry(otherOrgEntryId, getExplorer)).status).toBe(404);
    expect((await getAuditLogEntry('not-a-number', getExplorer)).status).toBe(404);
  });

  it('enforces immutability via HTTP 405, read-only query service, and PostgreSQL trigger', async () => {
    // Route handlers reject all mutation HTTP verbs with 405 Method Not Allowed
    const collectionResponses = [
      auditLogRoute.POST(linkedRequest('http://127.0.0.1:3000/api/audit-log', { method: 'POST' })),
      auditLogRoute.PUT(linkedRequest('http://127.0.0.1:3000/api/audit-log', { method: 'PUT' })),
      auditLogRoute.PATCH(linkedRequest('http://127.0.0.1:3000/api/audit-log', { method: 'PATCH' })),
      auditLogRoute.DELETE(linkedRequest('http://127.0.0.1:3000/api/audit-log', { method: 'DELETE' })),
    ];
    for (const res of await Promise.all(collectionResponses)) {
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toBe('GET');
    }

    const itemResponses = [
      auditLogEntryRoute.PUT(linkedRequest('http://127.0.0.1:3000/api/audit-log/1', { method: 'PUT' })),
      auditLogEntryRoute.PATCH(linkedRequest('http://127.0.0.1:3000/api/audit-log/1', { method: 'PATCH' })),
      auditLogEntryRoute.DELETE(linkedRequest('http://127.0.0.1:3000/api/audit-log/1', { method: 'DELETE' })),
      rejectAuditLogMutation(),
    ];
    for (const res of await Promise.all(itemResponses)) {
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toBe('GET');
    }

    // Explorer service exposes only read-only methods
    const explorer = await getExplorer();
    expect(Object.keys(explorer).sort()).toEqual(['findMissingLinkTargets', 'getAuditEntry', 'listFilterOptions', 'query', 'visibleEntryIds']);

    // Database trigger rejects UPDATE and DELETE on audit_log
    await expect(
      harness.pool.query('UPDATE audit_log SET outcome = $1 WHERE id = $2::bigint', ['tampered', failedEntryId]),
    ).rejects.toThrow(/Audit Log is append-only/i);

    await expect(
      harness.pool.query('DELETE FROM audit_log WHERE id = $1::bigint', [failedEntryId]),
    ).rejects.toThrow(/Audit Log is append-only/i);
  });
});

describe('Audit Log detail text redaction', () => {
  const clean = (text: string) => sanitizeAuditDetails({ note: text }).note as string;

  it('removes secrets and keeps the words around them', () => {
    expect(clean('password: must be at least 12 characters')).toBe('password: must be at least 12 characters');
    expect(clean('private_key: is not valid PEM')).toBe('private_key: is not valid PEM');
    expect(clean('password=hunter2; next')).toBe(`password=${REDACTED_VALUE}; next`);
    expect(clean('password: "two words"')).toBe(`password: ${REDACTED_VALUE}`);
    expect(clean(String.raw`{\"password\":\"first second\",\"user\":\"app\"}`)).toBe(String.raw`{\"password\":${REDACTED_VALUE},\"user\":\"app\"}`);
    expect(clean('{"password":"first second"}')).toBe(`{"password":${REDACTED_VALUE}}`);
    expect(clean('token: abc123 and api_key=def456')).toBe(`token: ${REDACTED_VALUE} and api_key=${REDACTED_VALUE}`);
    expect(clean('client_secret=abc access_token: def DB_PASSWORD=ghi')).toBe(`client_secret=${REDACTED_VALUE} access_token: ${REDACTED_VALUE} DB_PASSWORD=${REDACTED_VALUE}`);
    expect(clean('Secret Manager secret_name: app-key, tokens: 5')).toBe('Secret Manager secret_name: app-key, tokens: 5');
    expect(clean('Authorization: Bearer ya29.abc')).toBe(`Authorization: Bearer ${REDACTED_VALUE}`);
    expect(clean('postgres://app:s3cret@db/prod')).toBe(`postgres://app:${REDACTED_VALUE}@db/prod`);
    expect(clean('key -----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY----- done')).toBe(`key ${REDACTED_VALUE} done`);
    // A key without its last line is removed to the end rather than kept.
    expect(clean('key -----BEGIN PRIVATE KEY-----\nMIIE cut here')).toBe(`key ${REDACTED_VALUE}`);
  });

  it('is fast on hostile text', () => {
    const size = 200_000;
    const fill = (unit: string) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    const hostile = [
      fill('-----BEGIN PRIVATE KEY-----'),
      fill('-----BEGIN RSA PRIVATE KEY-----x'),
      `-----BEGIN ${'A'.repeat(size)}`,
      fill('-----BEGIN A'),
      fill('postgres://a:b'),
      fill('postgresql://u:'),
      fill('password="'),
      fill("password='x"),
      fill(String.raw`password\"`),
      fill('token: '),
      fill('Bearer '),
      'password=' + 'a'.repeat(size),
    ];
    for (const text of hostile) {
      const started = performance.now();
      clean(text);
      expect(performance.now() - started, text.slice(0, 40)).toBeLessThan(250);
    }
  });
});
