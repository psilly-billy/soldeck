import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { DeploymentConflict, DeploymentNotFound, InvalidDeploymentConfig, type ActorContext } from '../packages/core/src';
import { applications, DEFAULT_ORGANIZATION_ID, deployments, githubAppInstallations } from '../packages/db/src';
import { createHarness } from './harness';

it('enforces installation ownership and protected source approval in Postgres', async () => {
  const harness = await createHarness();
  try {
    const organizationId = DEFAULT_ORGANIZATION_ID;
    const otherOrganizationId = randomUUID();
    const admin: ActorContext = { organizationId, actor: 'admin@example.com', googleEmail: 'admin@example.com' };
    const operator: ActorContext = { ...admin };
    const other: ActorContext = { ...admin, organizationId: otherOrganizationId };
    const installation = { id: '419', accountId: '509', accountLogin: 'octocat', installer: 'octocat' };

    await harness.pool.query("INSERT INTO organizations (id, name) VALUES ($1, 'Other')", [otherOrganizationId]);
    // Any signed-in account may bind an installation to its organization.
    await githubAppInstallations(harness.pool, operator).bind(installation);
    await expect(githubAppInstallations(harness.pool, other).bind(installation)).rejects.toBeInstanceOf(DeploymentConflict);
    await expect(githubAppInstallations(harness.pool, other).list()).resolves.toEqual([]);
    // One installation belongs to one GitHub account id: the same id arriving for another GitHub
    // account is refused, also for another Google account of this organization, and gives no connection.
    const second: ActorContext = { organizationId, actor: 'second@example.com', googleEmail: 'second@example.com' };
    await expect(githubAppInstallations(harness.pool, second).bind({ ...installation, accountId: '510', accountLogin: 'impostor' }))
      .rejects.toBeInstanceOf(DeploymentConflict);
    await expect(githubAppInstallations(harness.pool, second).list()).resolves.toEqual([]);
    const { rows: stored } = await harness.pool.query(
      `SELECT account_id AS "accountId", account_login AS "accountLogin" FROM github_app_installations WHERE id = '419'`);
    expect(stored).toEqual([{ accountId: '509', accountLogin: 'octocat' }]);
    expect((await harness.pool.query(`SELECT google_account FROM github_app_connections WHERE installation_id = '419'`)).rows)
      .toEqual([{ google_account: 'admin@example.com' }]);
    await expect(githubAppInstallations(harness.pool, other).requireInstallation(installation.id)).rejects.toBeInstanceOf(DeploymentNotFound);

    const target = await harness.targets.register({ projectId: 'github-app-test', displayName: 'App target', defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, organizationId);
    const app = await workspace.createApplication({ name: 'GitHub App example' });
    const environment = await workspace.createEnvironment(app.id, { name: 'Pay production', protectionTier: 'protected', cloudTargetId: target.id });
    const { rows: [service] } = await harness.pool.query<{ id: string }>(
      "INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status) VALUES ($1, $2, 'service', 'payments', '{}', '{}', 'healthy') RETURNING id",
      [organizationId, environment.id],
    );
    const legacy = { sourceType: 'git_cloud_build', repo: 'octocat/pay', branch: 'stable', buildStrategy: 'dockerfile', automaticDeploy: false };
    const source = { ...legacy, githubInstallationId: installation.id, githubRepositoryId: '611' };
    const verify = vi.fn(async () => {});
    const adminStore = deployments(harness.pool, harness.boss, admin);
    const operatorStore = deployments(harness.pool, harness.boss, operator);
    await expect(adminStore.configureGitSource(service.id, source, environment.id, environment.name)).rejects.toBeInstanceOf(InvalidDeploymentConfig);
    await expect(adminStore.configureGitSource(service.id, source, environment.id, 'wrong', verify)).rejects.toBeInstanceOf(InvalidDeploymentConfig);
    await expect(operatorStore.configureGitSource(service.id, source, environment.id, environment.name, verify)).resolves.toMatchObject(source);
    await expect(adminStore.listSources(environment.id, service.id)).resolves.toMatchObject([{ authorized: true, config: source }]);
    await expect(adminStore.configureGitSource(service.id, legacy, environment.id, environment.name, verify)).rejects.toBeInstanceOf(InvalidDeploymentConfig);
    await expect(harness.pool.query('UPDATE deployment_sources SET github_repository_id = $1 WHERE managed_resource_id = $2', ['612', service.id]))
      .rejects.toMatchObject({ constraint: 'deployment_source_github_identity' });
  } finally {
    await harness.close();
  }
});
