import { describe, expect, it } from 'vitest';
import {
  explainGoogleRefusal, explainProviderRefusal, googleErrorReason, googleRefusalMessage, isTermsOfServiceRefusal, isUserProjectDenied,
  serviceTermsRefusal,
} from '../packages/gcp/src/gcp-denied';
import { GOOGLE_CLOUD_TERMS_URL, TERMS_NOT_ACCEPTED_MESSAGE } from '../packages/core/src/project-creation';
// What Google answered a real brand-new account (no billing) for services/billingbudgets.googleapis.com:enable.
import realTermsRefusal from './fixtures/google-terms-not-accepted.json';

// Payloads as Google returned them (read-only calls against a project the account cannot use; email redacted).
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

  it('the Google Cloud Terms of Service not accepted yet: read by its words and exact codes', () => {
    expect(TERMS_NOT_ACCEPTED_MESSAGE).toContain(GOOGLE_CLOUD_TERMS_URL);
    expect(isTermsOfServiceRefusal(TERMS_NOT_ACCEPTED_MESSAGE)).toBe(true);
    for (const message of [
      'Callers must accept Terms of Service',
      'You must accept the Terms of Service.',
      'The caller has not accepted the Terms of Service for Google Cloud Platform.',
      'Terms of Service have not been accepted.',
      // Wider than 40 characters between the verb and the terms.
      'You must accept the latest version of the Google Cloud Platform Terms of Service before continuing.',
      'Please agree to the Google Cloud terms to continue.',
      'The Terms of Service must be agreed to before a project can be created.',
      "You haven't accepted Google Cloud's Terms of Service yet.",
    ]) expect(isTermsOfServiceRefusal(message), message).toBe(true);
    expect(isTermsOfServiceRefusal('Read our Terms of Service at https://cloud.google.com/terms.')).toBe(false);
    expect(isTermsOfServiceRefusal('Precondition check failed.', [{ violations: [{ type: 'TOS' }] }])).toBe(true);
    expect(isTermsOfServiceRefusal(undefined, [{ reason: 'TOS_NOT_ACCEPTED' }])).toBe(true);
    expect(isTermsOfServiceRefusal('Precondition check failed.', [{ '@type': 'type.googleapis.com/google.rpc.Help',
      links: [{ description: 'Accept the terms', url: 'https://console.cloud.google.com/termsOfService' }] }])).toBe(true);
    expect(isTermsOfServiceRefusal('Precondition check failed.', [{ violations: [{ type: 'constraints/gcp.resourceLocations' }] }])).toBe(false);
  });

  it('the real refusal to turn an API on before the terms are accepted: recognised, with Google\'s own link', () => {
    const message = "Google Cloud needs you to accept its terms once before APIs can be turned on. Open Google's terms page (https://console.developers.google.com/terms/cloud), accept them, then try again.";
    expect(serviceTermsRefusal(realTermsRefusal)).toEqual({
      tosId: 'cloud', services: ['billingbudgets.googleapis.com'], url: 'https://console.developers.google.com/terms/cloud',
    });
    expect(explainGoogleRefusal(400, realTermsRefusal)).toEqual({
      kind: 'terms_not_accepted', reason: 'UREQ_TOS_NOT_ACCEPTED', service: 'billingbudgets.googleapis.com',
      termsUrl: 'https://console.developers.google.com/terms/cloud', tosId: 'cloud', message,
    });
    expect(googleRefusalMessage(400, realTermsRefusal)).toBe(message);
    // The creation and listing paths read it too, and Soldeck's sentence reads back as the terms.
    expect(isTermsOfServiceRefusal(realTermsRefusal.error.message, realTermsRefusal.error.details)).toBe(true);
    expect(isTermsOfServiceRefusal(message)).toBe(true);
    // A failed operation carries the same google.rpc.Status (numeric code, no HTTP status).
    const operation = { error: { code: 9, message: realTermsRefusal.error.message, details: realTermsRefusal.error.details } };
    expect(explainGoogleRefusal(400, operation)?.kind).toBe('terms_not_accepted');
  });

  it('another product\'s terms (tos_id maps) are not Google Cloud\'s: never read as TERMS_NOT_ACCEPTED, keep their own page', () => {
    const maps = { error: { code: 400, status: 'FAILED_PRECONDITION',
      message: "The terms of service 'maps' for service(s) 'places.googleapis.com' must be accepted. Please visit the Developers Console to accept the terms of service (https://console.developers.google.com/terms/maps).",
      details: [
        { '@type': 'type.googleapis.com/google.rpc.PreconditionFailure', violations: [{ type: 'googleapis.com', subject: '?error_code=390003&tos_id=maps&services=places.googleapis.com' }] },
        { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'UREQ_TOS_NOT_ACCEPTED', domain: 'serviceusage.googleapis.com', metadata: { tos_id: 'maps', services: 'places.googleapis.com' } },
      ] } };
    expect(isTermsOfServiceRefusal(maps.error.message, maps.error.details)).toBe(false);
    expect(isTermsOfServiceRefusal(undefined, maps.error.details)).toBe(false);
    const explained = explainGoogleRefusal(400, maps);
    expect(explained).toMatchObject({ kind: 'terms_not_accepted', tosId: 'maps', termsUrl: 'https://console.developers.google.com/terms/maps' });
    expect(explained?.message).toBe('Google needs you to accept its "maps" terms once before APIs can be turned on. Open Google\'s terms page (https://console.developers.google.com/terms/maps), accept them, then try again.');
    // Soldeck's own sentence for those reads back as not Google Cloud's either.
    expect(isTermsOfServiceRefusal(explained!.message)).toBe(false);
    // No tos_id named, or 'cloud': Google Cloud's.
    expect(isTermsOfServiceRefusal("The terms of service 'cloud' for service(s) 'run.googleapis.com' must be accepted.")).toBe(true);
    expect(isTermsOfServiceRefusal('Precondition check failed.', [{ reason: 'UREQ_TOS_NOT_ACCEPTED' }])).toBe(true);
  });

  it('the likely real billing sentence reads as billing without any ErrorInfo (assumed form, not captured)', () => {
    const payload = { error: { code: 400, status: 'FAILED_PRECONDITION',
      message: "Billing account for project '123456789' is not found. Billing must be enabled for activation of service(s) 'run.googleapis.com' to proceed." } };
    expect(explainGoogleRefusal(400, payload)?.kind).toBe('billing_disabled');
  });

  it('each sign of that refusal is enough on its own; the link falls back to the terms page of tos_id', () => {
    const info = { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'UREQ_TOS_NOT_ACCEPTED', domain: 'serviceusage.googleapis.com',
      metadata: { tos_id: 'cloud', services: 'run.googleapis.com' } };
    // ErrorInfo alone (the message has no link): Google Cloud's terms page.
    expect(serviceTermsRefusal({ error: { code: 400, message: 'Precondition check failed.', details: [info] } }))
      .toEqual({ tosId: 'cloud', services: ['run.googleapis.com'], url: GOOGLE_CLOUD_TERMS_URL });
    // The PreconditionFailure subject alone.
    expect(serviceTermsRefusal({ error: { message: 'Precondition check failed.', details: [{ '@type': 'type.googleapis.com/google.rpc.PreconditionFailure',
      violations: [{ type: 'googleapis.com', subject: '?error_code=390003&tos_id=cloud&services=secretmanager.googleapis.com' }] }] } }))
      .toEqual({ tosId: 'cloud', services: ['secretmanager.googleapis.com'], url: GOOGLE_CLOUD_TERMS_URL });
    // Google's sentence alone (read before quoted text is taken out), as an OpenTofu provider error carries it.
    expect(serviceTermsRefusal({ error: { message: "The terms of service 'cloud' for service(s) 'run.googleapis.com,sqladmin.googleapis.com' must be accepted." } }))
      .toEqual({ tosId: 'cloud', services: ['run.googleapis.com', 'sqladmin.googleapis.com'], url: GOOGLE_CLOUD_TERMS_URL });
    expect(explainProviderRefusal("googleapi: Error 400: The terms of service 'cloud' for service(s) 'run.googleapis.com' must be accepted. Please visit the Developers Console to accept the terms of service (https://console.developers.google.com/terms/cloud)., failedPrecondition"))
      .toBe("Google Cloud needs you to accept its terms once before APIs can be turned on. Open Google's terms page (https://console.developers.google.com/terms/cloud), accept them, then try again.");
    // Other terms: their own page, and the sentence names them.
    const other = { error: { message: 'Precondition check failed.', details: [{ ...info, metadata: { tos_id: 'maps', services: 'maps-backend.googleapis.com' } }] } };
    expect(explainGoogleRefusal(400, other)).toMatchObject({ termsUrl: 'https://console.developers.google.com/terms/maps' });
    expect(explainGoogleRefusal(400, other)?.message).toMatch(/^Google needs you to accept its "maps" terms once before APIs can be turned on\./);
    // A link to anything but Google's terms page is never taken from the message.
    expect(serviceTermsRefusal({ error: { message: 'Visit https://example.com/terms/cloud to accept.', details: [info] } })?.url).toBe(GOOGLE_CLOUD_TERMS_URL);
  });

  it('not that refusal: permission, organisation policy, suspension, and terms merely named', () => {
    const info = { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'UREQ_TOS_NOT_ACCEPTED', metadata: { tos_id: 'cloud' } };
    expect(serviceTermsRefusal({ error: { message: 'Denied.', details: [info, { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED' }] } })).toBeNull();
    expect(serviceTermsRefusal({ error: { message: 'Blocked.', details: [{ '@type': 'type.googleapis.com/google.rpc.PreconditionFailure',
      violations: [{ type: 'constraints/serviceuser.services', subject: '?tos_id=cloud' }] }] } })).toBeNull();
    expect(serviceTermsRefusal({ error: { message: 'Suspended.', details: [{ reason: 'TOS_VIOLATION' }] } })).toBeNull();
    expect(serviceTermsRefusal({ error: { message: "Permission denied on resource 'projects/p/secrets/tos_id=cloud'." } })).toBeNull();
    expect(serviceTermsRefusal({ error: { message: 'Read the terms of service at https://console.developers.google.com/terms/cloud.' } })).toBeNull();
    expect(serviceTermsRefusal(undefined)).toBeNull();
    expect(serviceTermsRefusal({ error: 'text' })).toBeNull();
  });

  it('turning on an API in a project without billing reads as billing', () => {
    const payload = { error: { code: 400, status: 'FAILED_PRECONDITION', message: "Billing must be enabled for activation of service(s) 'run.googleapis.com' to proceed.",
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'UREQ_PROJECT_BILLING_NOT_FOUND', domain: 'serviceusage.googleapis.com',
        metadata: { services: 'run.googleapis.com', consumer: 'projects/soldeck-project-836733' } }] } };
    expect(explainGoogleRefusal(400, payload)).toMatchObject({ kind: 'billing_disabled', project: 'soldeck-project-836733' });
    // The reason alone is enough.
    expect(explainGoogleRefusal(400, { error: { message: 'Precondition check failed.', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'UREQ_PROJECT_BILLING_NOT_FOUND' }] } })?.kind)
      .toBe('billing_disabled');
  });

  it('not the terms: names, permissions, policies, suspensions and other products\' terms', () => {
    // A resource path that happens to name the terms, in an IAM refusal.
    expect(isTermsOfServiceRefusal("Permission 'secretmanager.versions.access' denied on resource 'projects/p/secrets/TERMS_OF_SERVICE_URL'.", [
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED',
        metadata: { permission: 'secretmanager.versions.access', resource: 'projects/p/secrets/TERMS_OF_SERVICE_URL' } },
    ])).toBe(false);
    expect(isTermsOfServiceRefusal('Permission denied.', [
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED', metadata: { resource: 'projects/p/termsOfService' } },
    ])).toBe(false);
    // A service named accept-tos.
    expect(isTermsOfServiceRefusal('The caller does not have permission on service accept-tos.')).toBe(false);
    expect(isTermsOfServiceRefusal("Permission denied on service 'accept-tos'.")).toBe(false);
    // An organisation policy constraint that names the terms.
    expect(isTermsOfServiceRefusal('Constraint constraints/custom.terms_of_service violated.', [
      { '@type': 'type.googleapis.com/google.rpc.PreconditionFailure', violations: [{ type: 'constraints/custom.terms_of_service', description: 'Accept the terms of service of the org.' }] },
    ])).toBe(false);
    // A suspension for breaking the terms: accepting them would not help.
    expect(isTermsOfServiceRefusal('Project suspended.', [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TOS_VIOLATION' }])).toBe(false);
    expect(isTermsOfServiceRefusal('This project was suspended for a Terms of Service violation; you accepted the Terms of Service.')).toBe(false);
    // Another product's terms.
    expect(isTermsOfServiceRefusal('You must accept the Terms of Service for Firebase.')).toBe(false);
    // A Help link to another site's terms.
    expect(isTermsOfServiceRefusal('Precondition check failed.', [{ '@type': 'type.googleapis.com/google.rpc.Help',
      links: [{ url: 'https://firebase.google.com/terms' }] }])).toBe(false);
  });

  it('the shared explanation never rewords a refusal as the terms (only creation and account listing read them)', () => {
    const payload = { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Callers must accept Terms of Service' } };
    expect(explainGoogleRefusal(400, payload)).toBeNull();
    expect(googleRefusalMessage(400, payload)).toBe('Callers must accept Terms of Service');
    expect(explainGoogleRefusal(403, { error: { code: 403, message: 'You must accept the Terms of Service.' } })?.kind).toBe('permission');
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

  it('reads a project without an open billing account as billing, ahead of permission and not found', () => {
    const errorInfo = explainGoogleRefusal(403, { error: { code: 403, status: 'PERMISSION_DENIED',
      message: 'This API method requires billing to be enabled. Please enable billing on project #123 by visiting https://console.developers.google.com/billing/enable?project=123 then retry.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'BILLING_DISABLED', domain: 'googleapis.com',
        metadata: { consumer: 'projects/alpha-prod', service: 'run.googleapis.com' } }] } });
    expect(errorInfo).toMatchObject({ kind: 'billing_disabled', reason: 'BILLING_DISABLED', project: 'alpha-prod' });
    expect(errorInfo?.message).toMatch(/^Billing is turned off for alpha-prod, or it has no billing account\. Link an open billing account/);
    // A 403 that only says so in words, with no ErrorInfo, is still billing and not a missing permission.
    expect(explainGoogleRefusal(403, { error: { code: 403, message: 'The billing account for the owning project is disabled in state closed' } }))
      .toMatchObject({ kind: 'billing_disabled' });
    // A 400 "not found" about the billing account is billing too.
    expect(explainGoogleRefusal(400, { error: { code: 400, status: 'FAILED_PRECONDITION',
      message: "Billing account for project '123456789' is not found. Billing must be enabled for activation of service(s) 'run.googleapis.com' to proceed." } }))
      .toMatchObject({ kind: 'billing_disabled' });
    // A missing permission on a billing account is a permission.
    expect(explainGoogleRefusal(403, { error: { code: 403, message: "Permission 'billing.resourceAssociate' denied on resource 'billingAccounts/0X0X0X' (or resource may not exist)." } }))
      .toMatchObject({ kind: 'permission', permission: 'billing.resourceAssociate' });
    expect(explainProviderRefusal("Error: Error creating Service: googleapi: Error 400: Billing account for project '123456789' is not found. Billing must be enabled for activation of service(s) 'run.googleapis.com' to proceed., failedPrecondition"))
      .toMatch(/^Billing is turned off for this project, or it has no billing account\./);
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
