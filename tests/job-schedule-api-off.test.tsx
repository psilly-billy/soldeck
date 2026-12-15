import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { JobDetail, JobScheduleDiscovery } from '../packages/core/src/jobs';
import { JobSchedulePanel } from '../apps/web/src/components/jobs/job-schedule';

// The job's Schedule panel when the Cloud Scheduler API is off: a plain sentence and a way to the
// APIs tab, not the internal code "(api_disabled)".

const TARGET = '11111111-1111-4111-8111-111111111111';
const ENV = '22222222-2222-4222-8222-222222222222';
const detail = {
  projectId: 'sandbox-a', region: 'us-central1', jobName: 'nightly',
  origin: 'managed', resourceId: 'job-1',
  target: { id: TARGET, projectId: 'sandbox-a', displayName: 'Sandbox A' },
  provisioned: true, disconnected: false, lastKnownStatus: 'ready',
  environment: { id: ENV, name: 'dev', protectionTier: 'standard' },
  protectedEnvironments: [],
  capability: { canRun: true, canCancel: true },
  consoleUrls: {},
} as unknown as JobDetail;

const render = (discovery: JobScheduleDiscovery) => renderToStaticMarkup(
  <JobSchedulePanel detail={detail} discovery={discovery} onScheduleUpdated={() => {}} onUnknownSubmission={() => {}} />,
);

describe('Cloud Scheduler triggers when the lookup is unavailable', () => {
  it('says the Cloud Scheduler API is turned off and links to APIs', () => {
    const html = render({ status: 'unavailable', schedules: [], errorCode: 'api_disabled' });
    expect(html).toContain('The Cloud Scheduler API is turned off in sandbox-a');
    expect(html).toContain(`href="/projects/${TARGET}?tab=apis&amp;env=${ENV}"`);
    expect(html).toContain('Turn it on in APIs');
    expect(html).not.toContain('api_disabled');
  });

  it('keeps the general line for other reasons', () => {
    const html = render({ status: 'unavailable', schedules: [], errorCode: 'provider_unavailable' });
    expect(html).toContain('Could not inspect Cloud Scheduler triggers (provider_unavailable).');
    expect(html).not.toContain('is turned off');
  });
});
