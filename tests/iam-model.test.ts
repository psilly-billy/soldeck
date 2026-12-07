import { describe, expect, it } from 'vitest';
import { ApiError } from '../apps/web/src/lib/api';
import {
  CREATE_SERVICE_ACCOUNT_PERMISSION,
  GOOGLE_AGENT_CAUTION,
  SET_IAM_POLICY_PERMISSION,
  filterBindings,
  iamErrorDetails,
  isBroadProjectRole,
  isGoogleServiceAgent,
  memberCaution,
  systemServiceAccount,
} from '../apps/web/src/components/workspace/iam-model';
import { ALL_CHECKED_PERMISSIONS } from '../packages/core/src/gcp-permissions';

describe('iam-model helpers', () => {
  it('filters bindings by role, principal, and condition expression/title', () => {
    const bindings = [
      { role: 'roles/viewer', members: ['user:alice@example.com'] },
      {
        role: 'roles/run.developer',
        members: ['serviceAccount:ci@proj.iam.gserviceaccount.com'],
        condition: { title: 'Staging only', expression: 'resource.name.startsWith("staging")' },
      },
    ];
    expect(filterBindings(bindings, 'alice')).toHaveLength(1);
    expect(filterBindings(bindings, 'staging')).toHaveLength(1);
    expect(filterBindings(bindings, 'run.developer')).toHaveLength(1);
    expect(filterBindings(bindings, 'missing')).toHaveLength(0);
    expect(isBroadProjectRole('roles/owner')).toBe(true);
    expect(isBroadProjectRole('roles/viewer')).toBe(false);
  });

  it('identifies Google-managed service agents without matching user or default service accounts', () => {
    expect(isGoogleServiceAgent('serviceAccount:service-123456789012@gcp-sa-cloudsql.iam.gserviceaccount.com')).toBe(true);
    expect(isGoogleServiceAgent('serviceAccount:service-123456789012@serverless-robot-prod.iam.gserviceaccount.com')).toBe(true);
    expect(isGoogleServiceAgent('serviceAccount:service-123456789012@gs-project-accounts.iam.gserviceaccount.com')).toBe(true);
    expect(isGoogleServiceAgent('serviceAccount:123456789012@cloudservices.gserviceaccount.com')).toBe(true);
    expect(isGoogleServiceAgent('serviceAccount:123456789012@cloudbuild.gserviceaccount.com')).toBe(true);
    expect(isGoogleServiceAgent('service-99@gcp-sa-run.iam.gserviceaccount.com')).toBe(true);

    // Must NOT match user-created service accounts, default compute/App Engine SAs, or human principals
    expect(isGoogleServiceAgent('serviceAccount:soldeck-operator@my-project.iam.gserviceaccount.com')).toBe(false);
    expect(isGoogleServiceAgent('serviceAccount:my-worker@my-project.iam.gserviceaccount.com')).toBe(false);
    expect(isGoogleServiceAgent('serviceAccount:service-worker@my-project.iam.gserviceaccount.com')).toBe(false);
    expect(isGoogleServiceAgent('serviceAccount:123456789012-compute@developer.gserviceaccount.com')).toBe(false);
    expect(isGoogleServiceAgent('serviceAccount:my-project@appspot.gserviceaccount.com')).toBe(false);
    expect(isGoogleServiceAgent('user:service-12345@gcp-sa-run.iam.gserviceaccount.com')).toBe(false);
    expect(isGoogleServiceAgent('user:alice@example.com')).toBe(false);
  });

  it('cautions before changing a Google agent or a Soldeck service account, and locks nothing', () => {
    const system = [{ email: 'soldeck-runtime@proj.iam.gserviceaccount.com', reason: 'Soldeck runs your services as this account.' }];
    expect(systemServiceAccount('serviceAccount:Soldeck-Runtime@proj.iam.gserviceaccount.com', system)?.reason)
      .toBe('Soldeck runs your services as this account.');
    expect(systemServiceAccount('soldeck-runtime@proj.iam.gserviceaccount.com', system)).not.toBeNull();
    expect(systemServiceAccount('serviceAccount:app@proj.iam.gserviceaccount.com', system)).toBeNull();
    expect(memberCaution('serviceAccount:soldeck-runtime@proj.iam.gserviceaccount.com', system)).toBe('Soldeck runs your services as this account.');
    expect(memberCaution('serviceAccount:service-1@gcp-sa-run.iam.gserviceaccount.com', system)).toBe(GOOGLE_AGENT_CAUTION);
    expect(memberCaution('user:you@example.com', system)).toBeNull();
    expect(memberCaution('user:you@example.com', null)).toBeNull();
  });

  it('gates on permissions Soldeck checks, and reads the error details of either error kind', () => {
    expect(ALL_CHECKED_PERMISSIONS).toContain(SET_IAM_POLICY_PERMISSION);
    expect(ALL_CHECKED_PERMISSIONS).toContain(CREATE_SERVICE_ACCOUNT_PERMISSION);
    expect(iamErrorDetails(new ApiError('Stale.', 409, { code: 'stale_etag', correlationId: 'corr-1' })))
      .toEqual({ code: 'stale_etag', status: 409, correlationId: 'corr-1' });
    expect(iamErrorDetails(new Error('x'))).toEqual({ code: null, status: null, correlationId: null });
  });
});
