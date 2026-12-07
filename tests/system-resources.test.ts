import { describe, expect, it } from 'vitest';
import {
  classifySystemResource, serviceAccountIdOf, soldeckArtifactRepository, systemResourceConfigFromEnv,
  systemResourceWarning, SOLDECK_SYSTEM_RESOURCE_CODE, webhookServiceNameReservation,
} from '../packages/core/src/system-resources';

const config = systemResourceConfigFromEnv({
  SOLDECK_STATE_BUCKET: 'acme-soldeck-state',
} as unknown as NodeJS.ProcessEnv);

describe('Soldeck system resources', () => {
  it('reads the configuration from the environment, always including the operator account', () => {
    expect(config.stateBucket).toBe('acme-soldeck-state');
    expect(config.artifactRepository).toBe('soldeck');
    expect(config.serviceAccountIds).toEqual(expect.arrayContaining([
      'soldeck-operator', 'soldeck-github-webhook', 'soldeck-github-app-receiver',
    ]));
    const custom = systemResourceConfigFromEnv({
      SOLDECK_ARTIFACT_REPOSITORY: 'images',
      SOLDECK_GITHUB_WEBHOOK_SERVICE_ACCOUNTS: 'hook-receiver-sa',
      SOLDECK_SYSTEM_SERVICE_ACCOUNTS: 'extra-system-sa',
    } as unknown as NodeJS.ProcessEnv);
    expect(custom.artifactRepository).toBe('images');
    expect(custom.serviceAccountIds).toEqual(expect.arrayContaining(['soldeck-operator', 'hook-receiver-sa', 'extra-system-sa']));
    expect(custom.serviceAccountIds).not.toContain('soldeck-github-webhook');
    expect(soldeckArtifactRepository({} as unknown as NodeJS.ProcessEnv)).toBe('soldeck');
  });

  it('matches the state bucket by its exact name in any project', () => {
    expect(classifySystemResource({ projectId: 'p-one', kind: 'bucket', name: 'acme-soldeck-state' }, config)?.role).toBe('state_bucket');
    expect(classifySystemResource({ projectId: 'p-two', kind: 'bucket', name: 'acme-soldeck-state' }, config)?.role).toBe('state_bucket');
    expect(classifySystemResource({ projectId: 'p-one', kind: 'bucket', name: 'acme-soldeck-state-old' }, config)).toBeNull();
  });

  it('recognises the GitHub source bucket by its project-derived name or its purpose label', () => {
    expect(classifySystemResource({ projectId: 'p-one', kind: 'bucket', name: 'p-one-github-app-source' }, config)?.role)
      .toBe('github_source_bucket');
    // The derived name belongs to its own project only.
    expect(classifySystemResource({ projectId: 'p-two', kind: 'bucket', name: 'p-one-github-app-source' }, config)).toBeNull();
    expect(classifySystemResource({
      projectId: 'p-two', kind: 'bucket', name: 'anything', labels: { 'soldeck-purpose': 'soldeck-github-app-source' },
    }, config)?.role).toBe('github_source_bucket');
  });

  it('marks anything labelled soldeck-system and leaves ordinary resources alone', () => {
    expect(classifySystemResource({ projectId: 'p', kind: 'bucket', name: 'uploads', labels: { 'soldeck-system': 'true' } }, config)?.role)
      .toBe('labelled');
    expect(classifySystemResource({ projectId: 'p', kind: 'service', name: 'api', labels: { 'soldeck-system': '' } }, config)?.role)
      .toBe('labelled');
    expect(classifySystemResource({ projectId: 'p', kind: 'bucket', name: 'uploads', labels: { team: 'web' } }, config)).toBeNull();
    expect(classifySystemResource({ projectId: 'p', kind: 'service', name: 'soldeck-operator' }, config)).toBeNull();
  });

  it('recognises the artifact repository and system service accounts by id', () => {
    expect(classifySystemResource({
      projectId: 'p', kind: 'artifact_repository', name: 'projects/p/locations/eu/repositories/soldeck',
    }, config)?.role).toBe('artifact_repository');
    expect(classifySystemResource({ projectId: 'p', kind: 'artifact_repository', name: 'web-images' }, config)).toBeNull();
    for (const member of [
      'serviceAccount:soldeck-operator@my-project.iam.gserviceaccount.com',
      'soldeck-github-webhook@other-project.iam.gserviceaccount.com',
      'projects/p/serviceAccounts/soldeck-github-app-receiver@my-project.iam.gserviceaccount.com',
    ]) {
      expect(classifySystemResource({ projectId: 'p', kind: 'service_account', name: member }, config)?.role).toBe('service_account');
    }
    expect(classifySystemResource({
      projectId: 'p', kind: 'service_account', name: 'serviceAccount:web-runtime@my-project.iam.gserviceaccount.com',
    }, config)).toBeNull();
    // A user that merely shares the name is not a service account.
    expect(serviceAccountIdOf('user:soldeck-operator@example.com')).toBeNull();
  });

  it('recognises the GitHub webhook Cloud Run service by its exact configured name', () => {
    expect(config.githubWebhookServices).toEqual(['soldeck-github-webhook']);
    const webhook = classifySystemResource({ projectId: 'p', kind: 'service', name: 'soldeck-github-webhook' }, config);
    expect(webhook?.role).toBe('webhook_service');
    expect(webhook?.label).toBe('Soldeck system');
    expect(webhook?.reason).toMatch(/receives GitHub pushes/);
    // A full resource path is reduced to the service name.
    expect(classifySystemResource({
      projectId: 'p', kind: 'service', name: 'projects/p/locations/europe-west1/services/soldeck-github-webhook',
    }, config)?.role).toBe('webhook_service');
    // Exact match only.
    for (const name of ['soldeck-github-webhook-2', 'my-soldeck-github-webhook', 'soldeck-github']) {
      expect(classifySystemResource({ projectId: 'p', kind: 'service', name }, config)).toBeNull();
    }
    // Only Cloud Run services: a job, bucket or secret with that name is not the webhook.
    for (const kind of ['job', 'bucket', 'secret', 'database']) {
      expect(classifySystemResource({ projectId: 'p', kind, name: 'soldeck-github-webhook' }, config)).toBeNull();
    }
    // The label rule still applies to other services.
    expect(classifySystemResource({ projectId: 'p', kind: 'service', name: 'api', labels: { 'soldeck-purpose': 'x' } }, config)?.role)
      .toBe('labelled');
  });

  it('reads the webhook service names from SOLDECK_GITHUB_WEBHOOK_SERVICE, replacing the default', () => {
    const custom = systemResourceConfigFromEnv({
      SOLDECK_GITHUB_WEBHOOK_SERVICE: ' hooks-in , github-receiver ,',
    } as unknown as NodeJS.ProcessEnv);
    expect(custom.githubWebhookServices).toEqual(['hooks-in', 'github-receiver']);
    expect(classifySystemResource({ projectId: 'p', kind: 'service', name: 'github-receiver' }, custom)?.role).toBe('webhook_service');
    expect(classifySystemResource({ projectId: 'p', kind: 'service', name: 'soldeck-github-webhook' }, custom)).toBeNull();
    // Blank means the default.
    expect(systemResourceConfigFromEnv({ SOLDECK_GITHUB_WEBHOOK_SERVICE: ' ' } as unknown as NodeJS.ProcessEnv).githubWebhookServices)
      .toEqual(['soldeck-github-webhook']);
  });

  it('finds the projects hosting the webhook receiver from SOLDECK_GITHUB_WEBHOOK_PROJECT or the receiver settings', () => {
    expect(config.githubWebhookProjects).toEqual([]);
    const detected = systemResourceConfigFromEnv({
      SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION: 'projects/hook-host-1/subscriptions/soldeck-github-webhook-local',
      SOLDECK_GITHUB_APP_WEBHOOK_SECRET_VERSION: 'projects/hook-host-2/secrets/soldeck-github-app-hook/versions/3',
      SOLDECK_GITHUB_WEBHOOK_SECRET_VERSION: 'not-a-resource-name',
    } as unknown as NodeJS.ProcessEnv);
    expect(detected.githubWebhookProjects).toEqual(['hook-host-1', 'hook-host-2']);
    // The explicit setting wins over the detected projects.
    expect(systemResourceConfigFromEnv({
      SOLDECK_GITHUB_WEBHOOK_PROJECT: ' Hook-Main ,',
      SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION: 'projects/hook-host-1/subscriptions/x',
    } as unknown as NodeJS.ProcessEnv).githubWebhookProjects).toEqual(['hook-main']);
  });

  it('recognises the webhook service only in the receiver project once that project is known', () => {
    const hosted = systemResourceConfigFromEnv({ SOLDECK_GITHUB_WEBHOOK_PROJECT: 'hook-host' } as unknown as NodeJS.ProcessEnv);
    expect(classifySystemResource({ projectId: 'hook-host', kind: 'service', name: 'soldeck-github-webhook' }, hosted)?.role)
      .toBe('webhook_service');
    expect(classifySystemResource({ projectId: 'other-project', kind: 'service', name: 'soldeck-github-webhook' }, hosted)).toBeNull();
  });

  it('reserves the webhook service name only in the project that hosts the receiver', () => {
    const hosted = systemResourceConfigFromEnv({ SOLDECK_GITHUB_WEBHOOK_PROJECT: 'hook-host' } as unknown as NodeJS.ProcessEnv);
    // Configured host project: refused.
    expect(webhookServiceNameReservation('hook-host', 'soldeck-github-webhook', hosted, false)?.role).toBe('webhook_service');
    // Any other project may use the name, unless the receiver was found there.
    expect(webhookServiceNameReservation('other-project', 'soldeck-github-webhook', hosted, false)).toBeNull();
    expect(webhookServiceNameReservation('other-project', 'soldeck-github-webhook', hosted, true)?.role).toBe('webhook_service');
    // Receiver project unknown: refused only where the receiver was found.
    expect(webhookServiceNameReservation('p', 'soldeck-github-webhook', config, false)).toBeNull();
    expect(webhookServiceNameReservation('p', 'soldeck-github-webhook', config, true)?.role).toBe('webhook_service');
    // Never for another name.
    expect(webhookServiceNameReservation('hook-host', 'api', hosted, true)).toBeNull();
  });

  it('explains in plain words with a stable code', () => {
    const bucket = classifySystemResource({ projectId: 'p', kind: 'bucket', name: 'acme-soldeck-state' }, config)!;
    expect(bucket.reason).toMatch(/^This bucket holds Soldeck's records of every resource/);
    expect(SOLDECK_SYSTEM_RESOURCE_CODE).toBe('soldeck_system_resource');
    expect(bucket.reason).not.toMatch(/—|OpenTofu/);
  });

  it('turns each system resource into an overridable warning (round 17)', () => {
    const bucket = classifySystemResource({ projectId: 'p', kind: 'bucket', name: 'acme-soldeck-state' }, config)!;
    expect(systemResourceWarning(bucket, 'delete or empty this bucket', 'my-project')).toEqual({
      code: 'state_bucket',
      message: 'Soldeck keeps its record of what it created in my-project here. Without it Soldeck no longer knows what it manages there.',
    });
    const holding = classifySystemResource({ projectId: 'p', kind: 'bucket', name: 'other', holdsSoldeckState: true }, config)!;
    expect(systemResourceWarning(holding, 'delete this bucket').code).toBe('state_bucket');
    const repository = classifySystemResource({ projectId: 'p', kind: 'artifact_repository', name: 'soldeck' }, config)!;
    expect(systemResourceWarning(repository, 'delete this repository')).toEqual({
      code: 'system_resource', message: expect.stringMatching(/^This is part of Soldeck\. .* Are you sure you want to delete this repository\?$/),
    });
    for (const warning of [systemResourceWarning(bucket, 'x', 'p'), systemResourceWarning(repository, 'x')]) {
      expect(warning.message).not.toMatch(/—|can't|refuse/i);
    }
  });

  it('describes soldeck-operator as the account older versions used, no longer used', () => {
    const operator = classifySystemResource({
      projectId: 'p', kind: 'service_account', name: 'serviceAccount:soldeck-operator@my-project.iam.gserviceaccount.com',
    }, config)!;
    expect(operator.reason).toBe('Older versions of Soldeck used this service account to work in this project. '
      + 'Soldeck no longer uses it. Remove it once nothing else needs it.');
    expect(systemResourceWarning(operator, 'remove its access')).toEqual({ code: 'system_resource', message: operator.reason });
  });
});
