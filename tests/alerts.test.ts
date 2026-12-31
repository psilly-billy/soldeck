import { describe, expect, it, test } from 'vitest';
import {
  ALERT_CONDITIONS, ALERT_COST_NOTE, alertConditionsFor, alertEmails, alertsWatching, alertSummary, alertThreshold, alertWatchSummary,
  MAX_ALERT_EMAILS, parseAlertSpec, UPTIME_INTERNAL_SERVICE, UPTIME_SIGNED_IN_DOMAINS_ONLY, uptimeCheckProblem, uptimeCheckTarget,
} from '../packages/core/src/alerts';
import { InvalidManagedResource, parseServiceSpec, type OpenTofuEnvironment, type PlannedResource } from '../packages/core/src/managed-resources';
import { parseJobSpec } from '../packages/core/src/managed-extras';
import { describePlanCosts, estimateResourceCost } from '../packages/core/src/cost-estimate';
import { environmentRecordsFieldPaths } from '../packages/core/src/project-records';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { requiredApisForResources } from '../apps/worker/src/opentofu-google-apis';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { planNameMap, planResourceName } from '../apps/worker/src/plan-names';

// An alert: one Cloud Monitoring alert policy that watches one service, job or database of the same
// environment and emails 1 to 5 people. An uptime alert also makes an uptime check of the service.

const service = { port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, computeDriver: 'cloud_run', ingress: 'public' } as const;
const job = { command: ['node'], args: ['run.js'], cpuPreset: '1', memoryPreset: '512Mi' } as const;

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'web-down', environmentLabel: { environment: 'Production', application: 'Shop' },
};
const web: PlannedResource = { id: 'web', resourceType: 'service', spec: parseServiceSpec({ ...service, name: 'web', allowUnauthenticated: true }) };
const nightly: PlannedResource = { id: 'nightly', resourceType: 'job', spec: parseJobSpec({ ...job, name: 'nightly' }) };
const alert = (id: string, spec: Record<string, unknown>): PlannedResource =>
  ({ id, resourceType: 'alert', spec: parseAlertSpec({ name: id, emails: ['ann@example.com'], ...spec }) });

describe('the Alert spec', () => {
  it('offers each condition for one kind of resource only', () => {
    expect(alertConditionsFor('service')).toEqual(['uptime', 'error_rate', 'latency']);
    expect(alertConditionsFor('job')).toEqual(['failed_run']);
    expect(alertConditionsFor('database')).toEqual(['cpu', 'memory', 'disk']);
    expect(Object.fromEntries(Object.entries(ALERT_CONDITIONS).map(([id, info]) => [id, info.threshold ?? null]))).toEqual({
      uptime: null, failed_run: null,
      error_rate: { unit: '%', defaultValue: 5, min: 1, max: 100 },
      latency: { unit: 'ms', defaultValue: 2000, min: 100, max: 60000 },
      cpu: { unit: '%', defaultValue: 80, min: 1, max: 100 },
      memory: { unit: '%', defaultValue: 90, min: 1, max: 100 },
      disk: { unit: '%', defaultValue: 85, min: 1, max: 100 },
    });
    expect(MAX_ALERT_EMAILS).toBe(5);
  });

  it('accepts every condition, and leaves out a default threshold and the path /', () => {
    const base = { name: 'a', emails: ['ann@example.com'] };
    expect(parseAlertSpec({ ...base, target: { type: 'service', name: 'web' }, condition: 'uptime', path: '/' }))
      .toEqual({ ...base, target: { type: 'service', name: 'web' }, condition: 'uptime' });
    expect(parseAlertSpec({ ...base, target: { type: 'service', name: 'web' }, condition: 'uptime', path: '' })).not.toHaveProperty('path');
    expect(parseAlertSpec({ ...base, target: { type: 'service', name: 'web' }, condition: 'uptime', path: '/healthz' }).path).toBe('/healthz');
    expect(parseAlertSpec({ ...base, target: { type: 'service', name: 'web' }, condition: 'error_rate', threshold: 5 })).not.toHaveProperty('threshold');
    expect(parseAlertSpec({ ...base, target: { type: 'service', name: 'web' }, condition: 'error_rate', threshold: 10 }).threshold).toBe(10);
    expect(parseAlertSpec({ ...base, target: { type: 'service', name: 'web' }, condition: 'latency', threshold: null })).not.toHaveProperty('threshold');
    expect(parseAlertSpec({ ...base, target: { type: 'service', name: 'web' }, condition: 'latency', threshold: 60000 }).threshold).toBe(60000);
    expect(parseAlertSpec({ ...base, target: { type: 'job', name: 'nightly' }, condition: 'failed_run' }))
      .toEqual({ ...base, target: { type: 'job', name: 'nightly' }, condition: 'failed_run' });
    for (const [condition, value] of [['cpu', 80], ['memory', 90], ['disk', 85]] as const) {
      expect(parseAlertSpec({ ...base, target: { type: 'database', name: 'db' }, condition, threshold: value })).not.toHaveProperty('threshold');
      expect(parseAlertSpec({ ...base, target: { type: 'database', name: 'db' }, condition, threshold: 1 }).threshold).toBe(1);
    }
  });

  it('refuses thresholds out of range, not whole, or on a condition without one', () => {
    const at = (condition: string, type: string, threshold: unknown) =>
      () => parseAlertSpec({ name: 'a', target: { type, name: 'x' }, condition, threshold, emails: ['ann@example.com'] });
    expect(at('error_rate', 'service', 0)).toThrow('Enter a whole number from 1 to 100 percent for the threshold.');
    expect(at('error_rate', 'service', 101)).toThrow('Enter a whole number from 1 to 100 percent for the threshold.');
    expect(at('error_rate', 'service', 2.5)).toThrow('Enter a whole number from 1 to 100 percent for the threshold.');
    expect(at('cpu', 'database', '50')).toThrow('Enter a whole number from 1 to 100 percent for the threshold.');
    expect(at('latency', 'service', 99)).toThrow('Enter a whole number from 100 to 60000 milliseconds for the threshold.');
    expect(at('latency', 'service', 60001)).toThrow('Enter a whole number from 100 to 60000 milliseconds for the threshold.');
    expect(at('uptime', 'service', 5)).toThrow('Not answering has no threshold. Leave it out.');
    expect(at('failed_run', 'job', 1)).toThrow('Failed run has no threshold. Leave it out.');
  });

  it('refuses a path except on an uptime alert, and a bad path', () => {
    const at = (condition: string, path: unknown) =>
      () => parseAlertSpec({ name: 'a', target: { type: 'service', name: 'web' }, condition, path, emails: ['ann@example.com'] });
    expect(at('error_rate', '/x')).toThrow('Only an uptime alert checks a path. Leave the path out.');
    for (const path of ['healthz', '/a?b', '/a#b', '/a b', '/a"b', '/' + 'a'.repeat(200), '/a\u0001', 7]) {
      expect(at('uptime', path)).toThrow('Enter a path that starts with / and has at most 200 characters, without ? or # or spaces.');
    }
  });

  it('keeps each address once, trimmed, lowercase and sorted, and refuses none, more than 5, or a bad one', () => {
    const emails = (list: unknown) => parseAlertSpec({ name: 'a', target: { type: 'job', name: 'nightly' }, condition: 'failed_run', emails: list }).emails;
    expect(emails([' Bob@Example.com', 'ann@example.com', 'bob@example.com'])).toEqual(['ann@example.com', 'bob@example.com']);
    expect(() => emails([])).toThrow('Enter 1 to 5 email addresses to send the alert to.');
    expect(() => emails('ann@example.com')).toThrow('Enter 1 to 5 email addresses to send the alert to.');
    expect(() => emails([1])).toThrow('Enter 1 to 5 email addresses to send the alert to.');
    expect(() => emails(Array.from({ length: 6 }, (_, index) => `p${index}@example.com`))).toThrow('Enter 1 to 5 email addresses to send the alert to.');
    // Six entries that are five addresses are fine.
    expect(emails([...Array.from({ length: 5 }, (_, index) => `p${index}@example.com`), 'P0@example.com'])).toHaveLength(5);
    expect(() => emails(['not-an-address'])).toThrow('not-an-address is not an email address. Enter addresses like name@example.com.');
    expect(() => emails(['  '])).toThrow('An empty value is not an email address. Enter addresses like name@example.com.');
    expect(() => emails(['ann@localhost'])).toThrow(InvalidManagedResource);
    expect(() => emails([`${'a'.repeat(250)}@example.com`])).toThrow(InvalidManagedResource);
  });

  it('refuses a bad name, an unknown field, a bad target, and a condition of another kind', () => {
    const base = { name: 'a', target: { type: 'service', name: 'web' }, condition: 'uptime', emails: ['ann@example.com'] };
    expect(() => parseAlertSpec(null)).toThrow('Provide an alert configuration.');
    expect(() => parseAlertSpec([])).toThrow('Provide an alert configuration.');
    expect(() => parseAlertSpec({ ...base, severity: 'high' })).toThrow('Alert settings contain an unknown field.');
    expect(() => parseAlertSpec({ ...base, name: 'Web-Down' })).toThrow(/lowercase letters, numbers or hyphens/);
    expect(() => parseAlertSpec({ ...base, name: 'a'.repeat(49) })).toThrow(/up to 48/);
    for (const target of [undefined, 'web', { type: 'bucket', name: 'web' }, { type: 'service', name: 'Web' }, { type: 'service', name: 'web', id: 'x' }]) {
      expect(() => parseAlertSpec({ ...base, target })).toThrow('Choose the service, job or database the alert watches.');
    }
    expect(() => parseAlertSpec({ ...base, condition: 'down' })).toThrow('Choose what the alert watches for.');
    expect(() => parseAlertSpec({ ...base, condition: 'failed_run' })).toThrow('Failed run can only watch a job. Choose a job, or another condition.');
    expect(() => parseAlertSpec({ ...base, target: { type: 'database', name: 'db' } }))
      .toThrow('Not answering can only watch a service. Choose a service, or another condition.');
  });

  it('says in one line what an alert watches and whom it emails', () => {
    const spec = (fields: Record<string, unknown>) => parseAlertSpec({ name: 'a', emails: ['ann@example.com'], ...fields });
    expect(alertSummary(spec({ target: { type: 'service', name: 'web' }, condition: 'uptime' })))
      .toBe('Service web: Not answering at /. Emails ann@example.com.');
    expect(alertSummary(spec({ target: { type: 'service', name: 'web' }, condition: 'uptime', path: '/healthz', emails: ['b@example.com', 'a@example.com'] })))
      .toBe('Service web: Not answering at /healthz. Emails a@example.com and 1 more.');
    expect(alertSummary(spec({ target: { type: 'service', name: 'web' }, condition: 'error_rate' })))
      .toBe('Service web: Server errors above 5%. Emails ann@example.com.');
    expect(alertWatchSummary(spec({ target: { type: 'service', name: 'web' }, condition: 'latency', threshold: 2500 })))
      .toBe('Service web: Slow responses above 2,500 ms');
    expect(alertWatchSummary(spec({ target: { type: 'job', name: 'nightly' }, condition: 'failed_run' }))).toBe('Job nightly: Failed run');
    expect(alertWatchSummary(spec({ target: { type: 'database', name: 'db' }, condition: 'disk' }))).toBe('Database db: Disk filling up above 85%');
    expect(alertThreshold({ condition: 'memory' })).toBe(90);
    expect(alertThreshold({ condition: 'memory', threshold: 70 })).toBe(70);
    expect(alertThreshold({ condition: 'uptime' })).toBeNull();
  });

  it('finds the alerts that watch a resource, and every address once', () => {
    const resources = [
      alert('web-down', { target: { type: 'service', name: 'web' }, condition: 'uptime', emails: ['b@example.com'] }),
      alert('web-errors', { target: { type: 'service', name: 'web' }, condition: 'error_rate', emails: ['a@example.com', 'b@example.com'] }),
      alert('nightly-failed', { target: { type: 'job', name: 'web' }, condition: 'failed_run' }),
      web,
    ];
    expect(alertsWatching(resources, 'service', 'web').map(spec => spec.name)).toEqual(['web-down', 'web-errors']);
    expect(alertsWatching(resources, 'job', 'web').map(spec => spec.name)).toEqual(['nightly-failed']);
    expect(alertsWatching(resources, 'database', 'web')).toEqual([]);
    expect(alertEmails(resources.filter(resource => resource.resourceType === 'alert').map(resource => resource.spec as { emails: string[] })))
      .toEqual(['a@example.com', 'ann@example.com', 'b@example.com']);
  });

  it('checks a Public or signed-in service on run.app, a Public domains-only one on its domain, and refuses the rest', () => {
    const spec = (fields: Record<string, unknown>) => parseServiceSpec({ ...service, name: 'web', ...fields });
    expect(uptimeCheckProblem(spec({ allowUnauthenticated: true }))).toBeNull();
    expect(uptimeCheckTarget(spec({ allowUnauthenticated: true }))).toEqual({ kind: 'run_app', signIn: false });
    expect(uptimeCheckTarget(spec({}))).toEqual({ kind: 'run_app', signIn: true });
    expect(uptimeCheckProblem(spec({ ingress: 'private' }))).toBe(UPTIME_INTERNAL_SERVICE);
    expect(uptimeCheckTarget(spec({ ingress: 'private' }))).toBeNull();
    const domains = { domains: ['www.example.com', 'example.com'], domainsOnly: true };
    expect(uptimeCheckTarget(spec({ ...domains, allowUnauthenticated: true }))).toEqual({ kind: 'domain', host: 'example.com' });
    expect(uptimeCheckProblem(spec(domains))).toBe(UPTIME_SIGNED_IN_DOMAINS_ONLY);
    // A stored spec need not be in order; the module checks the alphabetically first domain.
    expect(uptimeCheckTarget({ ...service, name: 'web', ...domains, domains: ['www.example.com', 'b.example.com'], allowUnauthenticated: true }))
      .toEqual({ kind: 'domain', host: 'b.example.com' });
    expect(uptimeCheckProblem(null)).toBeNull();
  });

  it('keeps every alert field in the records copy', () => {
    expect(environmentRecordsFieldPaths().filter(path => path.startsWith('alert.'))).toEqual([
      'alert.spec', 'alert.spec.condition', 'alert.spec.emails', 'alert.spec.name', 'alert.spec.path',
      'alert.spec.target', 'alert.spec.target.name', 'alert.spec.target.type', 'alert.spec.threshold',
    ]);
  });
});

describe('the runner', () => {
  it('passes alerts to OpenTofu only when there are any, with the threshold each uses and the names of the environment', () => {
    expect(buildOpenTofuVariables(environment, [web])).not.toHaveProperty('alerts');
    expect(buildOpenTofuVariables(environment, [web])).not.toHaveProperty('environment_label');
    const variables = buildOpenTofuVariables(environment, [
      web, nightly,
      alert('web-down', { target: { type: 'service', name: 'web' }, condition: 'uptime', path: '/healthz' }),
      alert('web-errors', { target: { type: 'service', name: 'web' }, condition: 'error_rate' }),
      alert('nightly-failed', { target: { type: 'job', name: 'nightly' }, condition: 'failed_run', emails: ['b@example.com', 'a@example.com'] }),
    ]);
    expect(variables.alerts).toEqual({
      'web-down': { name: 'web-down', target_type: 'service', target_name: 'web', condition: 'uptime', path: '/healthz', emails: ['ann@example.com'] },
      'web-errors': { name: 'web-errors', target_type: 'service', target_name: 'web', condition: 'error_rate', threshold: 5, emails: ['ann@example.com'] },
      'nightly-failed': { name: 'nightly-failed', target_type: 'job', target_name: 'nightly', condition: 'failed_run', emails: ['a@example.com', 'b@example.com'] },
    });
    expect(variables.environment_label).toEqual({ environment: 'Production', application: 'Shop' });
  });

  it('turns on Cloud Monitoring for alerts', () => {
    expect(requiredApisForResources([alert('web-down', { target: { type: 'service', name: 'web' }, condition: 'uptime' })]))
      .toEqual(['monitoring.googleapis.com']);
  });

  it('shows an alert as having no fixed charge, and says how uptime checks are charged', () => {
    expect(ALERT_COST_NOTE).toBe('Alerts are free today. An uptime check runs about 130,000 times a month. A project gets 1 million runs a month free, '
      + 'about 7 checks, then $0.30 per 1,000 runs. From September 2027 at the earliest, Google plans to charge $0.35 a month for each alert that is not an uptime alert.');
    const spec = parseAlertSpec({ name: 'web-down', target: { type: 'service', name: 'web' }, condition: 'uptime', emails: ['ann@example.com'] });
    expect(estimateResourceCost({ resourceType: 'alert', spec }, 'us-central1')).toMatchObject({ monthlyUsd: 0, byUse: ALERT_COST_NOTE });
    const lines = describePlanCosts([], [alert('web-down', { target: { type: 'service', name: 'web' }, condition: 'uptime' })], 'us-central1').join('\n');
    expect(lines).toContain('web-down');
    expect(lines).toContain(ALERT_COST_NOTE);
  });
});

test('fake cloud: the preview names an alert, its email addresses and uptime check, and deletes them with the target', async () => {
  const tofu = new FakeOpenTofuExecutionAdapter();
  const down = alert('web-down', { target: { type: 'service', name: 'web' }, condition: 'uptime', emails: ['ann@example.com', 'bob@example.com'] });
  const failed = alert('nightly-failed', { target: { type: 'job', name: 'nightly' }, condition: 'failed_run' });
  const first = await tofu.planEnvironment(environment, [web, nightly, down, failed]);
  const lines = first.planOutput.split('\n');
  expect(lines).toEqual(expect.arrayContaining([
    '+ Create Alert web-down',
    '+ Create Alert nightly-failed',
    '+ Create Uptime check of Alert web-down',
    '+ Create Email address for alerts ann@example.com',
    '+ Create Email address for alerts bob@example.com',
  ]));
  // One channel per address, shared by the environment's alerts.
  expect(lines.filter(line => line === '+ Create Email address for alerts ann@example.com')).toHaveLength(1);
  await tofu.applyEnvironment(environment, first.planRef);

  // The job is deleted: its alert goes in the same change, and an address only it used goes too.
  const secondEnvironment = { ...environment, changeId: 'change-2' };
  const second = await tofu.planEnvironment(secondEnvironment, [web, down, failed]);
  expect(second.planOutput.split('\n')).toEqual(expect.arrayContaining(['- Delete Job nightly', '- Delete Alert nightly-failed']));
  expect(second.planOutput).not.toContain('- Delete Email address for alerts ann@example.com');
  await tofu.applyEnvironment(secondEnvironment, second.planRef);

  // The service becomes Internal: an uptime check cannot reach it, so nothing is made for the alert.
  const internal: PlannedResource = { ...web, spec: parseServiceSpec({ ...service, name: 'web', ingress: 'private' }) };
  const third = await tofu.planEnvironment({ ...environment, changeId: 'change-3' }, [internal, down]);
  expect(third.planOutput.split('\n')).toEqual(expect.arrayContaining([
    '- Delete Alert web-down', '- Delete Uptime check of Alert web-down',
    '- Delete Email address for alerts ann@example.com', '- Delete Email address for alerts bob@example.com',
  ]));

  // An alert whose target is not in the environment makes nothing.
  const orphan = await new FakeOpenTofuExecutionAdapter().planEnvironment(environment, [down]);
  expect(orphan.planOutput).toContain('Plan: 0 to add, 0 to change, 0 to destroy.');
  expect(orphan.planOutput).not.toContain('+ Create');
});

// A change that failed while it was applied is described from the plan alone, without the saved
// resources: the alert's name then comes from the display names the module writes.
test('an alert is named from its display names when only the plan is at hand', () => {
  const change = (type: string, displayName: string) => ({
    address: `${type}.alerts["id-1"]`, mode: 'managed', type, name: 'alerts', index: 'id-1',
    change: { actions: ['create'], before: null, after: { display_name: displayName } },
  });
  for (const one of [
    change('google_monitoring_alert_policy', 'Soldeck alert web-down: Service web is not answering (this environment)'),
    change('google_monitoring_uptime_check_config', 'Soldeck uptime check web-down of Service web'),
  ]) {
    const names = planNameMap([], { resource_changes: [one] } as never);
    expect(planResourceName(names, 'id-1', 'alerts')).toBe('web-down');
  }
});
