import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { FakeServiceDomainsAdapter } from '../packages/gcp/src/fakes/gcp-service-domains';
import { normalizeServiceDomain, ServiceDomainError } from '../packages/core/src/service-domains';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { recordInstallConflict } from '../packages/db/src/install-identity';
import { serviceDomains } from '../packages/db/src/service-domains';
import { createHarness } from './harness';

test('normalizes ASCII names and rejects URL syntax, IP literals and invalid DNS labels', () => {
  expect(normalizeServiceDomain(' ExAmPle.COM ')).toBe('example.com');
  expect(normalizeServiceDomain(`${'a'.repeat(62)}.b`)).toHaveLength(64);
  for (const bad of ['K.test', 'https://a.test', 'a.test:80', 'a.test/x', '*.test', 'a..test',
    'a_.test', '-a.test', 'a-.test', '127.0.0.1', '0x7f.0x1', '::1', 'localhost',
    `${'a'.repeat(63)}.b`, 'a.test.']) {
    expect(() => normalizeServiceDomain(bad), bad).toThrow(ServiceDomainError);
  }
});

test('enforces canonical Protected authorization and records durable intent and unknown submissions', async () => {
  const { pool, close, targets, forOrganization } = await createHarness();
  try {
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const projectId = 'soldeck-domain-tests';
    const cloud = await targets.register({ projectId, displayName: 'Domains', defaultRegion: 'us-west1' });
    const applicationId = randomUUID();
    const environmentId = randomUUID();
    const managedId = randomUUID();
    const externalId = randomUUID();
    await pool.query('INSERT INTO applications (organization_id, id, name) VALUES ($1, $2, $3)', [organizationId, applicationId, 'Demo']);
    await pool.query(`INSERT INTO environments (organization_id, id, application_id, cloud_target_id, name, protection_tier)
      VALUES ($1, $2, $3, $4, 'Production', 'protected')`, [organizationId, environmentId, applicationId, cloud.id]);
    await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, compute_driver, spec, applied_spec, status, adoption)
      VALUES ($1, $2, $3, 'service', 'logical', 'cloud_run', '{}', '{}', 'healthy', $4)`,
    [organizationId, environmentId, managedId, { identity: { projectId, region: 'us-central1', nativeName: 'native' } }]);
    await pool.query(`INSERT INTO external_resources (organization_id, id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, $3, 'service', 'native', 'us-central1')`, [organizationId, externalId, cloud.id]);
    const fake = new FakeServiceDomainsAdapter(() => 0);
    const create = vi.spyOn(fake, 'create');
    const admin = serviceDomains(pool, { organizationId, actor: 'admin@example.test' }, fake);
    const request = { domain: ' Example.Test ', confirmed: true, confirmationText: 'Production' } as const;

    // Soldeck did not create this service: the control is available, and a bare request is asked.
    expect((await admin.list('external', externalId)).capability).toMatchObject({
      canMutate: true, reason: null, protectedEnvironmentName: 'Production',
    });
    await expect(admin.create('external', externalId, request)).rejects.toMatchObject({
      status: 409, code: 'confirmation_required',
      warnings: [{ code: 'not_created_by_soldeck', message: "Soldeck didn't create native. This changes its domains in Google Cloud." }],
    });
    expect((await pool.query("SELECT 1 FROM audit_log WHERE action = 'service_domain_create'")).rowCount).toBe(0);
    // The user chose not to be asked for this service: the rest of this test runs without the question.
    await pool.query(`INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name, external_writes_enabled)
      VALUES ($1, $2, 'us-central1', 'native', true)`, [organizationId, projectId]);
    const otherOrg = randomUUID();
    await pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Other organization')", [otherOrg]);
    const otherCloud = await forOrganization(otherOrg).register({
      projectId, displayName: 'Shared project', defaultRegion: 'us-central1',
    });
    const otherExternal = randomUUID();
    await pool.query(`INSERT INTO external_resources (organization_id, id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, $3, 'service', 'native', 'us-central1')`, [otherOrg, otherExternal, otherCloud.id]);
    await pool.query(`INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name, external_writes_enabled)
      VALUES ($1, $2, 'us-central1', 'native', true)`, [otherOrg, projectId]);
    const otherAdmin = serviceDomains(pool, { organizationId: otherOrg, actor: 'other' }, fake);
    await expect(otherAdmin.create('external', otherExternal, request))
      .rejects.toMatchObject({ status: 409, code: 'conflict' });
    expect((await otherAdmin.list('external', otherExternal)).capability)
      .toMatchObject({ canMutate: false, protectedEnvironmentName: null });
    expect(create).not.toHaveBeenCalled();
    await expect(admin.create('external', externalId, { ...request, confirmationText: 'Production ' }))
      .rejects.toMatchObject({ status: 400 });

    const auditRows = async () => (await pool.query(`SELECT outcome, details FROM audit_log
      WHERE action = 'service_domain_create' ORDER BY id`)).rows;
    create.mockImplementationOnce(async (target, domain) => {
      expect(target).toEqual({ organizationId, projectId, region: 'us-central1', serviceName: 'native' });
      expect(domain).toBe('example.test');
      expect(await auditRows()).toMatchObject([{
        outcome: 'requested', details: { serviceId: externalId, origin: 'external', correlationId: expect.any(String) },
      }]);
      await expect(admin.create('managed', managedId, request)).rejects.toMatchObject({ status: 409 });
      throw new ServiceDomainError('submission_unknown', 'Timed out');
    });
    await expect(admin.create('external', externalId, request))
      .rejects.toMatchObject({ status: 502, code: 'submission_unknown', correlationId: expect.any(String) });
    expect(create).toHaveBeenCalledTimes(1);
    const [requested, unknown] = await auditRows();
    expect(unknown).toMatchObject({ outcome: 'unknown', details: { correlationId: requested.details.correlationId } });

    const accepted = await admin.create('managed', managedId, request);
    expect(accepted).toMatchObject({ outcome: 'accepted', mapping: { state: 'pending', domain: 'example.test' } });
    if (!('mapping' in accepted) || !accepted.mapping.uid) throw new Error('Expected created mapping UID');
    const deletion = { expectedUid: accepted.mapping.uid, domainConfirmation: 'example.test', confirmationText: 'Production' };
    await expect(admin.delete('external', externalId, 'example.test', { ...deletion, expectedUid: 'stale' }))
      .rejects.toMatchObject({ status: 409 });
    await expect(admin.delete('external', externalId, 'example.test', deletion))
      .resolves.toMatchObject({ outcome: 'accepted', domain: 'example.test', uid: accepted.mapping.uid });
    const removed = await pool.query("SELECT outcome, details FROM audit_log WHERE action = 'service_domain_delete' ORDER BY id");
    expect(removed.rows.map(row => row.outcome)).toEqual(['requested', 'rejected', 'requested', 'accepted']);
    expect(removed.rows[3].details.uid).toBe(accepted.mapping.uid);
    const outsider = serviceDomains(pool, { organizationId: randomUUID(), actor: 'other' }, fake);
    await expect(outsider.list('managed', managedId)).rejects.toMatchObject({ status: 404 });

    await pool.query(`INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
      VALUES ($1, $2, $3, 'plan_apply', 'planning')`, [organizationId, environmentId, managedId]);
    await expect(admin.create('external', externalId, request)).rejects.toMatchObject({ status: 409 });
    expect(create).toHaveBeenCalledTimes(2);
  } finally {
    await close();
  }
}, 20_000);

test('a domain change on a service Soldeck did not create asks once for everything, then goes ahead and records the answers', async () => {
  const { pool, close, targets } = await createHarness();
  try {
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const projectId = 'soldeck-domain-ask';
    const cloud = await targets.register({ projectId, displayName: 'Ask', defaultRegion: 'us-central1' });
    const [applicationId, firstEnvironment, secondEnvironment, externalId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await pool.query('INSERT INTO applications (organization_id, id, name) VALUES ($1, $2, $3)', [organizationId, applicationId, 'Ask']);
    await pool.query(`INSERT INTO external_resources (organization_id, id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, $3, 'service', 'shared-api', 'us-central1')`, [organizationId, externalId, cloud.id]);
    const fake = new FakeServiceDomainsAdapter(() => 0);
    const create = vi.spyOn(fake, 'create');
    const domains = serviceDomains(pool, { organizationId, actor: 'someone@example.test' }, fake);
    const notCreated = { code: 'not_created_by_soldeck', message: "Soldeck didn't create shared-api. This changes its domains in Google Cloud." };

    await expect(domains.create('external', externalId, { domain: 'ask.test', confirmed: true })).rejects.toMatchObject({
      status: 409, code: 'confirmation_required', warnings: [notCreated] });
    expect(create).not.toHaveBeenCalled();
    await domains.create('external', externalId, { domain: 'ask.test', confirmed: true, confirmOverrides: new Set(['not_created_by_soldeck']) });
    expect(create).toHaveBeenCalledOnce();
    const audit = async () => (await pool.query(`SELECT outcome, details FROM audit_log WHERE action = 'service_domain_create' ORDER BY id`)).rows;
    expect((await audit()).map(row => [row.outcome, row.details.acceptedOverrides])).toEqual([
      ['requested', ['not_created_by_soldeck']], ['accepted', ['not_created_by_soldeck']],
    ]);

    // The same service listed in two Protected environments: the typed name confirms the first, the
    // warning confirms the rest. There is a way through, and it is asked together with the other warning.
    for (const [environmentId, name] of [[firstEnvironment, 'Blue'], [secondEnvironment, 'Green']]) {
      await pool.query(`INSERT INTO environments (organization_id, id, application_id, cloud_target_id, name, protection_tier)
        VALUES ($1, $2, $3, $4, $5, 'protected')`, [organizationId, environmentId, applicationId, cloud.id, name]);
      await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, compute_driver, spec, applied_spec, status)
        VALUES ($1, $2, 'service', 'shared-api', 'cloud_run', '{}', '{}', 'healthy')`, [organizationId, environmentId]);
    }
    const { capability } = await domains.list('external', externalId);
    expect(capability).toMatchObject({ canMutate: true, reason: null });
    const typed = capability.protectedEnvironmentName!;
    expect(['Blue', 'Green']).toContain(typed);
    const request = { domain: 'two.test', confirmed: true, confirmationText: typed } as const;
    await expect(domains.create('external', externalId, request)).rejects.toMatchObject({
      status: 409, code: 'confirmation_required',
      warnings: [notCreated, {
        code: 'protected_environment',
        message: expect.stringMatching(/^shared-api is part of 2 protected environments: (Blue, Green|Green, Blue)\. This domain change applies to all of them\.$/),
      }],
    });
    // The warnings do not replace the typed name.
    await expect(domains.create('external', externalId, {
      domain: 'two.test', confirmed: true, confirmOverrides: new Set(['not_created_by_soldeck', 'protected_environment']),
    })).rejects.toMatchObject({ status: 400 });
    expect(create).toHaveBeenCalledOnce();
    await domains.create('external', externalId, { ...request, confirmOverrides: new Set(['not_created_by_soldeck', 'protected_environment']) });
    expect(create).toHaveBeenCalledTimes(2);
    expect((await audit()).at(-1)).toMatchObject({
      outcome: 'accepted', details: { domain: 'two.test', acceptedOverrides: ['not_created_by_soldeck', 'protected_environment'] },
    });

    // "Change without asking" for this service leaves only the protected-environments question.
    await pool.query(`INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name, external_writes_enabled)
      VALUES ($1, $2, 'us-central1', 'shared-api', true)`, [organizationId, projectId]);
    await expect(domains.create('external', externalId, { ...request, domain: 'three.test' })).rejects.toMatchObject({
      status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'protected_environment' })] });
  } finally {
    await close();
  }
}, 30_000);

test('an environment in install conflict asks first; a confirmed domain change goes ahead and is audited with the answer', async () => {
  const { pool, close, targets } = await createHarness();
  try {
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const projectId = 'soldeck-domain-copied';
    const cloud = await targets.register({ projectId, displayName: 'Copied', defaultRegion: 'us-central1' });
    const [applicationId, environmentId, managedId] = [randomUUID(), randomUUID(), randomUUID()];
    await pool.query('INSERT INTO applications (organization_id, id, name) VALUES ($1, $2, $3)', [organizationId, applicationId, 'Copied']);
    await pool.query(`INSERT INTO environments (organization_id, id, application_id, cloud_target_id, name, protection_tier)
      VALUES ($1, $2, $3, $4, 'dev', 'standard')`, [organizationId, environmentId, applicationId, cloud.id]);
    await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, compute_driver, spec, applied_spec, status, adoption)
      VALUES ($1, $2, $3, 'service', 'logical', 'cloud_run', '{}', '{}', 'healthy', $4)`,
    [organizationId, environmentId, managedId, { identity: { projectId, region: 'us-central1', nativeName: 'native' } }]);
    await recordInstallConflict(pool, { organizationId, environmentId, kind: 'state_marker', otherInstallId: '0b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d' });
    const fake = new FakeServiceDomainsAdapter(() => 0);
    const create = vi.spyOn(fake, 'create');
    const domains = serviceDomains(pool, { organizationId, actor: 'someone@example.test' }, fake);
    await expect(domains.create('managed', managedId, { domain: 'copied.test', confirmed: true })).rejects.toMatchObject({
      status: 409, code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'copied_database' })] });
    expect(create).not.toHaveBeenCalled();
    await domains.create('managed', managedId, { domain: 'copied.test', confirmed: true, confirmOverrides: new Set(['copied_database']) });
    expect(create).toHaveBeenCalledOnce();
    const { rows } = await pool.query(`SELECT outcome, details FROM audit_log WHERE action = 'service_domain_create' ORDER BY id`);
    expect(rows.at(-1)).toMatchObject({ details: { acceptedOverrides: ['copied_database'] } });
  } finally {
    await close();
  }
}, 30_000);
