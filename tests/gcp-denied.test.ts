import { describe, expect, it } from 'vitest';
import {
  explainGoogleRefusal, explainProviderRefusal, googleErrorReason, googleRefusalMessage, isUserProjectDenied,
} from '../apps/worker/src/gcp-denied';

// Payloads as Google returned them in round 17 (read-only calls against a project the account cannot use; email redacted).
const live = {
  quotaDenied: { error: { code: 403, status: 'PERMISSION_DENIED',
    message: 'Caller does not have required permission to use project bigquery-public-data. Grant the caller the roles/serviceusage.serviceUsageConsumer role, or a custom role with the serviceusage.services.use permission, by visiting https://console.developers.google.com/iam-admin/iam?project=bigquery-public-data and then retry. Propagation of the new permission may take a few minutes.',
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'USER_PROJECT_DENIED', domain: 'googleapis.com',
      metadata: { service: 'cloudresourcemanager.googleapis.com', consumer: 'projects/bigquery-public-data', containerInfo: 'bigquery-public-data' } }] } },
  runDenied: { error: { code: 403, status: 'PERMISSION_DENIED',
    message: "Permission 'run.services.list' denied on resource 'projects/bigquery-public-data/locations/us-central1/services' (or resource may not exist)." } },
  sqlDenied: { error: { code: 403, message: 'The client is not authorized to make this request.',
    errors: [{ message: 'The client is not authorized to make this request.', domain: 'global', reason: 'notAuthorized' }] } },
  storageDenied: { error: { code: 403,
    message: "<email> does not have storage.buckets.list access to the Google Cloud project. Permission 'storage.buckets.list' denied on resource (or it may not exist).",
    errors: [{ message: '<email> does not have storage.buckets.list access to the Google Cloud project.', domain: 'global', reason: 'forbidden' }] } },
};

describe('Google refusals in plain words', () => {
  it('IAM_PERMISSION_DENIED with ErrorInfo names the permission and resource', () => {
    const payload = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Permission denied.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED',
        metadata: { permission: 'run.services.create', resource: 'projects/p/locations/europe-west1/services/web' } }] } };
    expect(explainGoogleRefusal(403, payload)).toEqual({
      kind: 'permission', reason: 'IAM_PERMISSION_DENIED', permission: 'run.services.create',
      resource: 'projects/p/locations/europe-west1/services/web',
      message: "Your Google account doesn't have run.services.create on projects/p/locations/europe-west1/services/web.",
    });
    expect(googleErrorReason(payload)).toBe('IAM_PERMISSION_DENIED');
  });

  it('reads the permission from the text when Google sends no ErrorInfo (Cloud Run, Cloud Storage)', () => {
    expect(explainGoogleRefusal(403, live.runDenied)?.message)
      .toBe("Your Google account doesn't have run.services.list on projects/bigquery-public-data/locations/us-central1/services.");
    expect(explainGoogleRefusal(403, live.storageDenied)).toMatchObject({ kind: 'permission', permission: 'storage.buckets.list' });
  });

  it('a refusal that names no permission says so and keeps Google words (Cloud SQL)', () => {
    expect(explainGoogleRefusal(403, live.sqlDenied)?.message)
      .toBe('Google Cloud refused this for your Google account. Google said: The client is not authorized to make this request.');
  });

  it('USER_PROJECT_DENIED is recognised for the quota retry', () => {
    expect(isUserProjectDenied(live.quotaDenied)).toBe(true);
    expect(isUserProjectDenied(live.runDenied)).toBe(false);
    expect(explainGoogleRefusal(403, live.quotaDenied)).toMatchObject({
      kind: 'user_project_denied', project: 'bigquery-public-data', permission: 'serviceusage.services.use',
    });
  });

  it('SERVICE_DISABLED names the API and the project', () => {
    const payload = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Cloud Run Admin API has not been used in project 123 before or it is disabled.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED',
        metadata: { service: 'run.googleapis.com', serviceTitle: 'Cloud Run Admin API', consumer: 'projects/my-proj' } }] } };
    expect(explainGoogleRefusal(403, payload)?.message).toBe('The Cloud Run Admin API (run.googleapis.com) is turned off in my-proj. Turn it on in APIs, then try again.');
  });

  it('organization policy, deny policy and IAM condition each say what blocked it', () => {
    const orgPolicy = { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Constraint violated.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.PreconditionFailure',
        violations: [{ type: 'constraints/gcp.resourceLocations', subject: 'orgpolicy:projects/p', description: 'Location us-east1 is not allowed' }] }] } };
    expect(explainGoogleRefusal(400, orgPolicy)).toMatchObject({
      kind: 'org_policy', constraint: 'constraints/gcp.resourceLocations',
      message: 'An organization policy (constraints/gcp.resourceLocations) does not allow this. Location us-east1 is not allowed.',
    });
    expect(explainGoogleRefusal(403, { error: { code: 403, message: "Permission 'iam.serviceAccounts.create' denied on resource 'projects/p' by a deny policy." } }))
      .toMatchObject({ kind: 'deny_policy', permission: 'iam.serviceAccounts.create' });
    expect(explainGoogleRefusal(403, { error: { code: 403, message: 'Access denied: the IAM condition was not met for this request.' } })?.kind)
      .toBe('iam_condition');
  });

  it('not a refusal: null, and the message falls back to Google words', () => {
    expect(explainGoogleRefusal(404, { error: { code: 404, message: 'Not found.' } })).toBeNull();
    expect(googleRefusalMessage(404, { error: { code: 404, message: 'Not found.' } })).toBe('Not found.');
    expect(googleRefusalMessage(500, undefined)).toBe('Google Cloud answered HTTP 500.');
  });

  it('explains OpenTofu provider errors the same way', () => {
    expect(explainProviderRefusal(
      "Error: Error creating Service: googleapi: Error 403: Permission 'run.services.create' denied on resource 'projects/p/locations/europe-west1/services/web' (or resource may not exist)., forbidden",
    )).toBe("Your Google account doesn't have run.services.create on projects/p/locations/europe-west1/services/web.");
    expect(explainProviderRefusal('googleapi: Error 403: Cloud SQL Admin API has not been used in project my-proj before or it is disabled. sqladmin.googleapis.com, accessNotConfigured'))
      .toBe('The sqladmin.googleapis.com API is turned off in my-proj. Turn it on in APIs, then try again.');
    expect(explainProviderRefusal('googleapi: Error 409: Resource already exists, alreadyExists')).toBeNull();
    expect(explainProviderRefusal('Error: some local failure')).toBeNull();
  });

  it('names the quota project of the sign-in file when Google refuses it for the records', () => {
    // What OpenTofu prints when the backend sends an unusable `quota_project_id` (measured shape).
    const project = 'example-unusable-quota';
    const said = `Caller does not have required permission to use project ${project}. Grant the caller the roles/serviceusage.serviceUsageConsumer role, `
      + `or a custom role with the serviceusage.services.use permission, by visiting https://console.developers.google.com/iam-admin/iam/project?project=${project} and then retry.`;
    const expected = `Your Google account can't use ${project} for API quota (it doesn't have serviceusage.services.use there). `
      + 'OpenTofu sends the quota project named in your sign-in file (quota_project_id, which gcloud writes) with every request for its records. '
      + `Choose a project you can use with "gcloud auth application-default set-quota-project PROJECT_ID", or ask for serviceusage.services.use on ${project}.`;
    expect(explainProviderRefusal(`Error: Failed to get existing workspaces: querying Cloud Storage failed: googleapi: Error 403: ${said}, forbidden`))
      .toBe(expected);
    // With Google's details instead of the sentence.
    expect(explainProviderRefusal(`Error: googleapi: Error 403: Request refused. Details: [ { "@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "USER_PROJECT_DENIED", "metadata": { "consumer": "projects/${project}" } } ]`))
      .toBe(expected);
    // An ordinary missing permission is not mistaken for it.
    expect(explainProviderRefusal("googleapi: Error 403: Permission 'storage.objects.get' denied on resource 'b/o'., forbidden"))
      .not.toContain('quota');
  });
});
