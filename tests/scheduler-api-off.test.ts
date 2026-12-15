import { describe, expect, it, vi } from 'vitest';
import type { PlannedResource } from '../packages/core/src/managed-resources';
import { JobError } from '../packages/core/src/jobs';
import { explainProviderRefusal } from '../packages/gcp/src/gcp-denied';
import { GcpJobsAdapter } from '../packages/gcp/src/gcp-jobs';
import {
  apisOffForExistingResources, previewWithoutReadingNote, requiredApisForResources,
} from '../apps/worker/src/opentofu-google-apis';

/**
 * Changing a Cloud Scheduler job that already exists while the Cloud Scheduler API is off.
 *
 * The fake answers every Cloud Scheduler address the way Google does when the API is off in the
 * project: 403 PERMISSION_DENIED, the "has not been used in project ... or it is disabled" message
 * with the activation link, and an ErrorInfo with `reason: SERVICE_DISABLED` and the service in
 * `metadata` (copied from a real answer; project number replaced).
 */
const project = 'example-project';
const job = { projectId: project, region: 'us-central1', jobName: 'nightly' };
const schedulerName = `projects/${project}/locations/us-central1/jobs/nightly-trigger`;
const activation = 'https://console.developers.google.com/apis/api/cloudscheduler.googleapis.com/overview?project=123456789';
const schedulerOff = () => Response.json({ error: {
  code: 403,
  message: `Cloud Scheduler API has not been used in project 123456789 before or it is disabled. Enable it by visiting ${activation} then retry. `
    + 'If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.',
  status: 'PERMISSION_DENIED',
  details: [
    { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com',
      metadata: { service: 'cloudscheduler.googleapis.com', serviceTitle: 'Cloud Scheduler API', consumer: 'projects/123456789',
        activationUrl: activation, containerInfo: '123456789' } },
    { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'en-US',
      message: 'Cloud Scheduler API has not been used in project 123456789 before or it is disabled.' },
    { '@type': 'type.googleapis.com/google.rpc.Help', links: [{ description: 'Google developers console API activation', url: activation }] },
  ],
} }, { status: 403 });

function schedulerApiOff() {
  const fetchImpl = vi.fn<typeof fetch>(async input => {
    const url = String(input);
    if (url.startsWith('https://cloudscheduler.googleapis.com/')) return schedulerOff();
    return Response.json({ error: { code: 404, status: 'NOT_FOUND', message: 'not found' } }, { status: 404 });
  });
  return { port: new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl, readRetry: { sleep: async () => {} } }), fetchImpl };
}

describe('pausing or resuming an existing Scheduler job while the Cloud Scheduler API is off', () => {
  it('says the API is off and where to turn it on, and sends no change', async () => {
    const { port, fetchImpl } = schedulerApiOff();
    const error = await port.setScheduleState(job, schedulerName, 'pause').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JobError);
    expect(error).toMatchObject({
      code: 'api_disabled',
      message: 'The Cloud Scheduler API (cloudscheduler.googleapis.com) is turned off in 123456789. Turn it on in APIs, then try again.',
    });
    // Only the read before the change was sent, once (a 403 SERVICE_DISABLED is not retried); no :pause.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith(':pause'))).toBe(false);
  });

  it('the schedule lookup on the Job page reports the API as off, not as a refusal', async () => {
    const { port } = schedulerApiOff();
    await expect(port.discoverSchedules(job)).resolves.toMatchObject({ status: 'unavailable', errorCode: 'api_disabled', schedules: [] });
  });

  it('a missing permission is still a refusal, in Google\'s words', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: {
      code: 403, status: 'PERMISSION_DENIED',
      message: `Permission 'cloudscheduler.jobs.get' denied on resource '${schedulerName}' (or it may not exist).`,
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED', domain: 'cloudscheduler.googleapis.com',
        metadata: { permission: 'cloudscheduler.jobs.get', resource: schedulerName } }],
    } }, { status: 403 }));
    const port = new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl });
    await expect(port.setScheduleState(job, schedulerName, 'resume')).rejects.toMatchObject({
      code: 'provider_forbidden', message: `Your Google account doesn't have cloudscheduler.jobs.get on ${schedulerName}.`,
    });
  });
});

describe('a waiting preview that changes an existing Scheduler job while the Cloud Scheduler API is off', () => {
  const scheduled: PlannedResource = { id: 'nightly', resourceType: 'job', spec: {
    name: 'nightly', computeDriver: 'cloud_run', command: [], args: [], cpuPreset: '1', memoryPreset: '512Mi', schedule: '0 3 * * *',
  } };
  const unscheduled: PlannedResource = { ...scheduled, spec: { ...scheduled.spec, schedule: undefined } } as PlannedResource;

  it('knows which APIs that are off an existing resource needs (OpenTofu must read it), and that a new one needs none read', () => {
    expect(requiredApisForResources([scheduled])).toContain('cloudscheduler.googleapis.com');
    // The job and its schedule were applied before: OpenTofu reads the Scheduler job before it plans.
    expect(apisOffForExistingResources([scheduled], ['cloudscheduler.googleapis.com'])).toEqual(['cloudscheduler.googleapis.com']);
    // A schedule added now does not exist yet: nothing to read, the preview works as it does for creating one.
    expect(apisOffForExistingResources([unscheduled], ['cloudscheduler.googleapis.com'])).toEqual([]);
    expect(apisOffForExistingResources([], ['cloudscheduler.googleapis.com'])).toEqual([]);
    expect(apisOffForExistingResources([scheduled], [])).toEqual([]);
  });

  it('the preview line says what could not be read and what applying does', () => {
    expect(previewWithoutReadingNote(project, ['cloudscheduler.googleapis.com'])).toBe(
      `cloudscheduler.googleapis.com is off in ${project}, so Soldeck could not read the current settings of the resources that need it. `
      + 'This preview compares with what Soldeck last applied. When you apply it, Soldeck turns on cloudscheduler.googleapis.com first '
      + 'and reads the current settings again. If anything differs, nothing else is changed and you get a new preview to review.');
  });

  it("if OpenTofu still reports the provider's read refusal, the stored message leads with the plain sentence", () => {
    // The Google provider's error text for reading a Scheduler job with the API off (the JSON body above, as the provider prints it).
    const detail = `Error: Error when reading or editing CloudSchedulerJob "${schedulerName}": googleapi: Error 403: Cloud Scheduler API has not been used `
      + `in project 123456789 before or it is disabled. Enable it by visiting ${activation} then retry. Details: [ { "@type": `
      + '"type.googleapis.com/google.rpc.ErrorInfo", "domain": "googleapis.com", "metadata": { "consumer": "projects/123456789", '
      + '"service": "cloudscheduler.googleapis.com" }, "reason": "SERVICE_DISABLED" } ], accessNotConfigured';
    expect(explainProviderRefusal(detail)).toBe('The cloudscheduler.googleapis.com API is turned off in 123456789. Turn it on in APIs, then try again.');
  });
});
