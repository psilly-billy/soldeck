// The Service page says which revision serves and whether it has the latest settings: a settings change
// gives a service a new revision, and its settings reach users only once that revision gets traffic.
import { describe, expect, it } from 'vitest';
import { servingSettingsNote } from '../apps/web/src/components/services/service-detail';

const path = (revision: string) => `projects/example-project/locations/europe-west1/services/api/revisions/${revision}`;
const overview = (traffic: { revision?: string; percent: number; type?: 'latest' | 'revision'; tag?: string }[], latestReady: string, latestCreated: string) => ({
  effectiveTraffic: traffic.map(entry => ({ type: entry.type ?? 'revision', percent: entry.percent, ...(entry.revision ? { revision: entry.revision } : {}), ...(entry.tag ? { tag: entry.tag } : {}) })),
  latestReadyRevision: path(latestReady), latestCreatedRevision: path(latestCreated),
});

describe('which revision serves, and whether it has the latest settings', () => {
  it('the newest revision serves everything', () => {
    expect(servingSettingsNote(overview([{ revision: 'api-00002', percent: 100 }], 'api-00002', 'api-00002')))
      .toEqual({ current: true, text: 'Revision api-00002 serves all traffic and has the latest settings.' });
    // Traffic that follows the latest revision resolves to the latest ready one.
    expect(servingSettingsNote(overview([{ type: 'latest', percent: 100 }], 'api-00002', 'api-00002'))?.current).toBe(true);
  });

  it('a ready newest revision with no traffic (staged, kept or paused): ready, no traffic yet, and how to send it traffic', () => {
    const ready = { type: 'Ready', state: 'CONDITION_SUCCEEDED' };
    const text = 'Serving: api-00001 (100%). The newest revision, api-00002, is ready with the latest settings and gets no traffic yet. '
      + 'The serving revisions may have earlier settings. Send it traffic in Traffic controls when you are ready, or deploy again.';
    expect(servingSettingsNote(overview([{ revision: 'api-00001', percent: 100 }], 'api-00002', 'api-00002'))).toEqual({ current: false, text });
    // On a pinned service Cloud Run does not move latestReadyRevision to a staged 0% revision: still "ready".
    expect(servingSettingsNote({ ...overview([{ revision: 'api-00001', percent: 100 }], 'api-00001', 'api-00002'), conditions: [ready] }))
      .toEqual({ current: false, text });
  });

  it('a newest revision that failed: the reason Cloud Run gives and how to recover, never "not ready"', () => {
    const failed = { type: 'ConfigurationsReady', state: 'CONDITION_FAILED', message: 'Revision api-00002 failed: Secret Version is in DISABLED state.' };
    expect(servingSettingsNote({ ...overview([{ revision: 'api-00001', percent: 100 }], 'api-00001', 'api-00002'), conditions: [failed] })).toEqual({
      current: false, text: 'Serving: api-00001 (100%). The newest revision, api-00002, has the latest settings but Cloud Run reports a failure, so it gets no traffic: '
        + 'Revision api-00002 failed: Secret Version is in DISABLED state. The serving revisions may have earlier settings. Correct the settings and apply again, or deploy again.',
    });
    expect(servingSettingsNote({ ...overview([{ revision: 'api-00001', percent: 100 }], 'api-00001', 'api-00002'), reconciling: true })?.text)
      .toContain('Cloud Run is still preparing it, so it gets no traffic yet.');
  });

  it('split traffic with the newest revision among the serving ones', () => {
    expect(servingSettingsNote(overview([{ revision: 'api-00001', percent: 90 }, { revision: 'api-00003', percent: 10 }], 'api-00003', 'api-00003')))
      .toEqual({ current: true, text: 'Serving: api-00001 (90%), api-00003 (10%). Revision api-00003 has the latest settings; the others may have earlier ones.' });
  });

  it('never says an older revision has earlier settings: a deploy of a new image keeps the same settings', () => {
    for (const note of [
      servingSettingsNote(overview([{ revision: 'api-00001', percent: 100 }], 'api-00002', 'api-00002')),
      servingSettingsNote(overview([{ revision: 'api-00001', percent: 100 }], 'api-00001', 'api-00002')),
      servingSettingsNote(overview([{ revision: 'api-00001', percent: 50 }, { revision: 'api-00002', percent: 50 }], 'api-00002', 'api-00002')),
    ]) expect(note?.text).toMatch(/may have earlier/);
  });

  it('says nothing without a live read', () => {
    expect(servingSettingsNote(undefined)).toBeNull();
  });
});

describe('Activity shows where the traffic of a service with new settings went', async () => {
  const { activityEventFromEntries } = await import('../apps/web/src/lib/activity');
  const { activityView } = await import('../apps/web/src/lib/inspector-model');
  const { auditActionLabel, auditOutcomeLabel } = await import('../apps/web/src/lib/audit-labels');
  it('names the action and outcome, and shows the sentence as the summary', () => {
    const summary = 'Service api: Soldeck sent the new revision api-00002 the 100% that api-00001 served.';
    const entry = {
      id: '41', organizationId: 'org-1', applicationId: null, applicationName: null, environmentId: null, environmentName: null,
      cloudTargetId: null, cloudTargetName: null, cloudTargetProjectId: null, actor: 'structural worker',
      action: 'structural_service_traffic', outcome: 'moved', occurredAt: '2026-12-10T09:00:00.000Z',
      details: { changeId: 'change-1', serviceName: 'api', revision: 'api-00002', percent: 100, summary },
    };
    expect(auditActionLabel(entry.action)).toBe('Send traffic to new settings');
    expect(auditOutcomeLabel('moved')).toBe('Traffic moved');
    expect(auditOutcomeLabel('not_ready')).toBe('Revision not ready');
    expect(activityView(activityEventFromEntries([entry as never]), entry as never).summary).toBe(summary);
  });
});
