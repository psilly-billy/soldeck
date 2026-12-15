import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { describeUnfinishedChanges, UNFINISHED_CHANGES_UNKNOWN, type PlanViewWithDrift } from '../apps/worker/src/outside-changes';
import { planNameMap } from '../apps/worker/src/plan-names';

/**
 * A real plan of OpenTofu 1.11 with provider google 7.21, trimmed to what the preview reads (project,
 * email and ids replaced). Before it:
 * - Job "report" was created with a schedule Cloud Scheduler refused (HTTP 400). The apply made its
 *   two service accounts, the job and the invocation grant, then failed; the change was abandoned.
 *   The job has no successful apply (no applied settings), so the next plan does not configure it.
 * - Bucket "uploads" had its label team changed from green to blue by an apply that wrote the label
 *   and then failed; its last successful settings still say green.
 * The plan deletes the four pieces of "report" and sets the label of "uploads" back to green, and the
 * preview said only "- Delete …" and "~ Update Bucket uploads".
 */
const plan = JSON.parse(readFileSync(new URL('./fixtures/unfinished-change-plan.json', import.meta.url), 'utf8')) as PlanViewWithDrift;
const JOB = '00000000-0000-4000-8000-0000000000b2';
const BUCKET = '00000000-0000-4000-8000-0000000000b1';
const OTHER = '00000000-0000-4000-8000-0000000000c3';
const job = { id: JOB, resourceType: 'job' as const, spec: { name: 'report' } };
const bucket = { id: BUCKET, resourceType: 'bucket' as const, spec: { name: 'uploads', labels: { team: 'blue' } } };
const names = planNameMap([bucket, job] as never, plan);
/**
 * The same plan with the settings the unfinished changes tried (outside-changes.ts, attemptedPlan):
 * the bucket with the label team blue, so that plan leaves the bucket as Google Cloud has it. Made
 * from the real plan above; the runner makes it with -refresh=false, so its `before` is the records.
 */
const attemptedPlan = structuredClone(plan);
for (const change of attemptedPlan.resource_changes ?? []) {
  if (change.type !== 'google_storage_bucket') continue;
  const after = change.change.after as Record<string, Record<string, string>>;
  for (const key of ['labels', 'effective_labels', 'terraform_labels']) after[key] = { ...after[key], team: 'blue' };
  change.change.actions = ['no-op'];
}

describe('what an earlier change that did not finish left in Google Cloud', () => {
  it('names each piece of a never-finished resource that an unrelated change deletes, and why', () => {
    const sentences = describeUnfinishedChanges(plan, names, {
      planned: new Set([BUCKET, OTHER]), applied: new Set([BUCKET, OTHER]),
      attempted: new Map([[JOB, 'job'], [BUCKET, 'bucket']]), target: { id: OTHER, destroy: false },
    });
    expect(sentences).toContain('This change deletes Job report, Scheduler invocation grant report, Service Account for Job report '
      + 'and Service Account report from Google Cloud. An earlier change that did not finish made them for Job report, '
      + 'which Soldeck never finished making, so nothing of it is kept. To keep them, discard this change and save Job report again in Soldeck.');
  });

  it('names a setting an unfinished apply wrote that the plan sets back to the last successful change', () => {
    const sentences = describeUnfinishedChanges(plan, names, {
      planned: new Set([BUCKET, OTHER]), applied: new Set([BUCKET, OTHER]),
      attempted: new Map([[JOB, 'job'], [BUCKET, 'bucket']]), target: { id: OTHER, destroy: false }, attemptedPlan,
    });
    expect(sentences).toContain('Bucket uploads: the label team is blue in Google Cloud, set by an earlier change that did not finish. '
      + "This change sets it back to green, the value of Soldeck's last successful change. "
      + 'To keep what the earlier change set, discard this change and save Bucket uploads again in Soldeck.');
    // The provider's copies of the labels are not named again.
    expect(sentences.filter(sentence => sentence.startsWith('Bucket uploads'))).toHaveLength(1);
  });

  it('says nothing about deleting what the change itself deletes', () => {
    const sentences = describeUnfinishedChanges(plan, names, {
      planned: new Set([BUCKET]), applied: new Set([BUCKET]),
      attempted: new Map([[JOB, 'job'], [BUCKET, 'bucket']]), target: { id: JOB, destroy: true },
    });
    expect(sentences.some(sentence => sentence.startsWith('This change deletes'))).toBe(false);
  });

  it('says nothing when the earlier apply finished: the bucket is not among the unfinished ones', () => {
    const sentences = describeUnfinishedChanges(plan, names, {
      planned: new Set([BUCKET, OTHER, JOB]), applied: new Set([BUCKET, OTHER, JOB]),
      attempted: new Map(), target: { id: OTHER, destroy: false },
    });
    expect(sentences).toEqual([]);
  });

  it('does not name the bucket it is for: that edit is the person\'s own', () => {
    const sentences = describeUnfinishedChanges(plan, names, {
      planned: new Set([BUCKET, JOB]), applied: new Set([BUCKET, JOB]),
      attempted: new Map([[BUCKET, 'bucket']]), target: { id: BUCKET, destroy: false },
    });
    expect(sentences).toEqual([]);
  });
});

describe('the preview of the plan above', () => {
  const attemptRuns: { args: readonly string[]; vars: { buckets?: Record<string, { labels?: Record<string, string> }> } }[] = [];
  async function planWithRunner(overrides: Partial<OpenTofuEnvironment>, { attemptFails = false } = {}) {
    attemptRuns.length = 0;
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), '');
      if (args[0] === 'plan') {
        const varFile = args.find(arg => arg.startsWith('-var-file='));
        if (varFile) {
          attemptRuns.push({ args, vars: JSON.parse(await readFile(join(cwd, varFile.slice(10)), 'utf8')) });
          if (attemptFails) throw new Error('OpenTofu plan failed: Invalid value for variable');
        }
        await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), '');
        return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 1, remove: 4 } });
      }
      if (args[0] !== 'show') return '';
      return JSON.stringify({ ...args[2] === 'unfinished.tfplan' ? attemptedPlan : plan, format_version: '1.2', planned_values: { root_module: {} } });
    });
    const other = { id: OTHER, resourceType: 'secret', spec: { name: 'other' } } as PlannedResource;
    const applied = { ...bucket, spec: { name: 'uploads', storageClass: 'STANDARD', boundWorkloads: [], labels: { team: 'green' } } } as PlannedResource;
    try {
      const adapter = new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: root,
        planDirectory: join(root, 'plans'), accessToken: async () => 'token', execute,
      });
      return await adapter.planEnvironment({
        organizationId: 'org-1', environmentId: '00000000-0000-4000-8000-0000000000e1', projectId: 'example-project',
        region: 'us-central1', changeId: 'change-1', resourceId: OTHER,
        appliedDatabaseWorkloads: [applied, other],
        attemptedSpecs: [{ id: JOB, resourceType: 'job', spec: { name: 'report', cpuPreset: '1', memoryPreset: '512Mi' } } as PlannedResource,
          { ...applied, spec: { ...applied.spec, labels: { team: 'blue' } } } as PlannedResource],
        ...overrides,
      }, [applied, other]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it('names what it deletes and sets back, and returns it so the change waits for approval', async () => {
    const result = await planWithRunner({});
    expect(result.unfinishedChanges).toHaveLength(2);
    expect(result.unfinishedChanges![0]).toMatch(/^Bucket uploads: the label team is blue in Google Cloud/);
    expect(result.unfinishedChanges![1]).toMatch(/^This change deletes Job report, .* from Google Cloud\./);
    for (const sentence of result.unfinishedChanges!) expect(result.planOutput).toContain(sentence);
    expect(result.outsideChanges).toBeUndefined();
    // The plan of what the unfinished changes tried: the bucket's attempted label, read from nothing live.
    expect(attemptRuns).toHaveLength(1);
    expect(attemptRuns[0].args).toEqual(expect.arrayContaining(['-refresh=false', '-var-file=unfinished.tfvars.json', '-out=unfinished.tfplan']));
    expect(attemptRuns[0].vars.buckets?.[BUCKET]?.labels).toEqual({ team: 'blue' });
  });

  it('waits with a plain sentence when the plan of what the unfinished changes tried cannot be made', async () => {
    const result = await planWithRunner({}, { attemptFails: true });
    expect(result.unfinishedChanges).toBeDefined();
    expect(result.unfinishedChanges).toContain(UNFINISHED_CHANGES_UNKNOWN);
  });

  it('returns nothing to wait for when the change deletes the job itself and the earlier apply finished', async () => {
    const result = await planWithRunner({ resourceId: JOB, action: 'destroy', attemptedSpecs: [] });
    expect(result.unfinishedChanges).toBeUndefined();
  });
});

describe('what an unfinished change wrote, told apart from what this change asks', () => {
  // Plan shapes follow the real plan above and the module's for_each keys (infra/opentofu/serverless-core/main.tf).
  const SERVICE = '00000000-0000-4000-8000-0000000000a5';
  const DATABASE = '00000000-0000-4000-8000-0000000000d4';
  type Change = NonNullable<PlanViewWithDrift['resource_changes']>[number];
  const planOf = (changes: Change[]) => ({ resource_changes: changes, format_version: '1.2', planned_values: {} }) as unknown as PlanViewWithDrift;
  function change(type: string, name: string, index: string | number, actions: string[], before: unknown, after: unknown): Change {
    const key = typeof index === 'number' ? `[${index}]` : `["${index}"]`;
    return { address: `${type}.${name}${key}`, mode: 'managed', type, name, index,
      change: { actions, before, after, after_unknown: {} } } as unknown as Change;
  }
  /** The same piece as the plan of what the unfinished change tried has it (no change from the records). */
  const kept = (piece: Change, after: unknown = piece.change.before): Change =>
    ({ ...piece, change: { ...piece.change, actions: ['no-op'], before: after, after } }) as Change;
  const context = (id: string, kind: string, attemptedPlan: PlanViewWithDrift, target = OTHER) => ({
    planned: new Set([id, OTHER, target]), applied: new Set([id, OTHER, target]),
    attempted: new Map([[id, kind]]), target: { id: target, destroy: false }, attemptedPlan,
  });

  it('names the pieces an unfinished edit made for a resource that was applied before, and how to keep them', () => {
    // Job "report" was applied without a schedule. An edit added one; the apply made the scheduler
    // service account and the invocation grant, then Google refused the Scheduler job. The next
    // unrelated change plans the job from its last applied settings (no schedule) and deletes both.
    const account = change('google_service_account', 'scheduler', JOB, ['delete'], { account_id: 'sds-abc', display_name: '' }, null);
    const grant = change('google_cloud_run_v2_job_iam_member', 'scheduler', JOB, ['delete'], { role: 'roles/run.invoker', name: 'report' }, null);
    const view = planOf([account, grant]);
    const sentences = describeUnfinishedChanges(view, planNameMap([job] as never, view),
      context(JOB, 'job', planOf([kept(account), kept(grant)])));
    expect(sentences).toHaveLength(1);
    expect(sentences[0]).toMatch(/^This change deletes .+ and .+ from Google Cloud\. An earlier change that did not finish made them for Job report, /);
    expect(sentences[0]).toMatch(/and Soldeck's last successful change does not have them\. To keep them, discard this change and save Job report again in Soldeck\.$/);
  });

  it('names a read replica an unfinished database edit made', () => {
    const replica = change('google_sql_database_instance', 'read_replicas', `${DATABASE}/orders-replica`, ['delete'], { name: 'orders-replica' }, null);
    const view = planOf([replica]);
    const sentences = describeUnfinishedChanges(view, planNameMap([{ id: DATABASE, resourceType: 'database', spec: { name: 'orders' } }] as never, view),
      context(DATABASE, 'database', planOf([kept(replica)])));
    expect(sentences).toEqual([expect.stringMatching(/^This change deletes .*orders-replica from Google Cloud\. .* for Database orders, /)]);
  });

  it('names public access an unfinished edit removed and this change grants again', () => {
    // Service "api" was applied as Public. An edit made it Authenticated; the apply deleted the allUsers
    // grant and then failed elsewhere. The plan of that edit has no such grant.
    const grant = change('google_cloud_run_v2_service_iam_member', 'public_invoker', SERVICE, ['create'], null,
      { role: 'roles/run.invoker', member: 'allUsers', name: 'api' });
    const view = planOf([grant]);
    const sentences = describeUnfinishedChanges(view, planNameMap([{ id: SERVICE, resourceType: 'service', spec: { name: 'api' } }] as never, view),
      context(SERVICE, 'service', planOf([])));
    expect(sentences).toEqual([expect.stringMatching(/^This change makes .+ again in Google Cloud\. An earlier change that did not finish removed it for Service api, .* To keep it removed, discard this change and save Service api again in Soldeck\.$/)]);
  });

  it('names the private network a failed first database made, though its keys hold no id', () => {
    const network = [
      change('google_compute_network', 'private', 0, ['delete'], { name: 'soldeck-abc' }, null),
      change('google_compute_subnetwork', 'private', 0, ['delete'], { name: 'soldeck-abc' }, null),
      change('google_compute_global_address', 'private_services', 0, ['delete'], { name: 'soldeck-abc' }, null),
      change('google_service_networking_connection', 'private_services', 0, ['delete'], { network: 'x' }, null),
    ];
    const view = planOf(network);
    const sentences = describeUnfinishedChanges(view, planNameMap([{ id: DATABASE, resourceType: 'database', spec: { name: 'orders' } }] as never, view), {
      planned: new Set([OTHER]), applied: new Set([OTHER]), attempted: new Map([[DATABASE, 'database']]),
      target: { id: OTHER, destroy: false }, attemptedPlan: planOf(network.map(piece => kept(piece))),
    });
    expect(sentences).toHaveLength(1);
    expect(sentences[0]).toMatch(/^This change deletes .+, .+, .+ and .+ from Google Cloud\. .* for Database orders, /);
  });

  it('names a piece this change replaces to set back what an unfinished edit set', () => {
    const replaced = change('google_cloud_scheduler_job', 'jobs', JOB, ['delete', 'create'], { name: 'x', region: 'us-east1' }, { name: 'x', region: 'us-central1' });
    const view = planOf([replaced]);
    const sentences = describeUnfinishedChanges(view, new Map([[JOB, 'report']]), context(JOB, 'job', planOf([kept(replaced)])));
    expect(sentences).toEqual([expect.stringMatching(/^This change replaces .+ \(deletes it and makes it again\) to set back what an earlier change that did not finish set for Job report\. /)]);
  });

  it('does not blame an unfinished edit for a setting it did not write', () => {
    // Bucket "uploads": the unfinished edit tried only the label (team blue) and Google refused that
    // very request, so the label is still green. This plan changes the storage class, which that edit
    // left as it was: its plan changes the storage class the same way.
    const before = { name: 'uploads', storage_class: 'NEARLINE', labels: { team: 'green' } };
    const after = { name: 'uploads', storage_class: 'STANDARD', labels: { team: 'green' } };
    const view = planOf([change('google_storage_bucket', 'buckets', BUCKET, ['update'], before, after)]);
    const attempt = change('google_storage_bucket', 'buckets', BUCKET, ['update'], before, { ...after, labels: { team: 'blue' } });
    expect(describeUnfinishedChanges(view, planNameMap([bucket] as never, view), context(BUCKET, 'bucket', planOf([attempt])))).toEqual([]);
  });

  it("does not describe the person's own change to another resource as setting back an unfinished one", () => {
    // Job "report" has an unfinished edit on record. The person edits the database and binds it to the
    // job, so this plan adds the Cloud SQL volume to the job; the plan of the unfinished edit (with the
    // database's new settings, which are this change's) adds it too.
    const before = { name: 'report', template: [{ template: [{ volumes: [], containers: [{ volume_mounts: [] }] }] }] };
    const after = { name: 'report', template: [{ template: [{
      volumes: [{ name: 'cloudsql', cloud_sql_instance: [{ instances: ['p:r:orders'] }] }],
      containers: [{ volume_mounts: [{ name: 'cloudsql', mount_path: '/cloudsql' }] }] }] }] };
    const edit = change('google_cloud_run_v2_job', 'jobs', JOB, ['update'], before, after);
    const view = planOf([edit]);
    expect(describeUnfinishedChanges(view, planNameMap([job] as never, view),
      context(JOB, 'job', planOf([edit]), DATABASE))).toEqual([]);
  });
});
