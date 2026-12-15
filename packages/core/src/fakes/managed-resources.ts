/** The fake adapters of ../managed-resources.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import { describePlanCosts } from '../cost-estimate';
import type { OpenTofuEnvironment, OpenTofuExecutionPort, OpenTofuPlan, PlannedResource, StructuralRecoveryCommand, StructuralRecoveryResult, WorkloadEnvVar } from '../managed-resources';
import { StructuralRecoveryConflictError, serviceInvokers } from '../managed-resources';

/** "adds A; changes B; removes C" by name. Values are left out of a plan. */
function describeEnvChange(before: unknown, after: unknown): string {
  const map = (list: unknown) => new Map((Array.isArray(list) ? list as WorkloadEnvVar[] : []).map(item => [item.name, item.value]));
  const was = map(before);
  const now = map(after);
  const parts = [
    ['adds', [...now.keys()].filter(name => !was.has(name))],
    ['changes', [...now.keys()].filter(name => was.has(name) && was.get(name) !== now.get(name))],
    ['removes', [...was.keys()].filter(name => !now.has(name))],
  ].filter(([, names]) => names.length).map(([verb, names]) => `${verb} ${(names as string[]).join(', ')}`);
  return parts.join('; ') || 'reordered';
}

export class FakeOpenTofuExecutionAdapter implements OpenTofuExecutionPort {
  readonly plans: string[] = [];
  readonly applies: string[] = [];
  readonly recoveries: Array<{ changeId: string; planRef: string; command: StructuralRecoveryCommand }> = [];
  private readonly saved = new Map<string, { environment: OpenTofuEnvironment; resources: readonly PlannedResource[] }>();
  private readonly deployed = new Map<string, Map<string, PlannedResource>>();
  private readonly results = new Map<string, { nativeName: string }>();
  private readonly abandoned = new Set<string>();
  private readonly recoveryFixtures = new Map<string, StructuralRecoveryResult | Error>();

  invalidatePlanBundle(planRef: string) {
    this.saved.delete(planRef);
  }

  setRecoveryOutcome(planRef: string, outcome: StructuralRecoveryResult | Error) {
    this.recoveryFixtures.set(planRef, outcome);
  }

  async verifyPlanBundle(environment: OpenTofuEnvironment, planRef: string): Promise<void> {
    if (this.abandoned.has(planRef)) {
      throw new Error('Saved OpenTofu plan bundle was abandoned and cannot be reused.');
    }
    const plan = this.saved.get(planRef);
    if (
      !plan ||
      plan.environment.changeId !== environment.changeId ||
      plan.environment.projectId !== environment.projectId ||
      this.key(plan.environment) !== this.key(environment)
    ) {
      throw new Error('Saved OpenTofu plan bundle is unavailable or does not match this scope.');
    }
  }

  async reconcileEnvironment(
    environment: OpenTofuEnvironment,
    planRef: string,
    command: StructuralRecoveryCommand,
  ): Promise<StructuralRecoveryResult> {
    if (command.request.action === 'reverify_and_resume') await this.verifyPlanBundle(environment, planRef);
    this.recoveries.push({ changeId: environment.changeId, planRef, command: structuredClone(command) });
    const fixture = this.recoveryFixtures.get(planRef);
    if (!fixture) {
      throw new StructuralRecoveryConflictError('No verified recovery state recorded for this saved plan.');
    }
    if (fixture instanceof Error) throw fixture;
    if (fixture.outcome === 'abandoned') {
      if (command.request.action !== 'abandon_for_replan') {
        throw new StructuralRecoveryConflictError('Recorded recovery fixture does not match requested action.');
      }
      this.abandoned.add(planRef);
      return structuredClone(fixture);
    }
    if (command.request.action !== 'reverify_and_resume') {
      throw new StructuralRecoveryConflictError('Recorded recovery fixture does not match requested action.');
    }
    // Part of the change is proven not done: nothing is deployed.
    if (fixture.outcome === 'unfinished') return structuredClone(fixture);
    const plan = this.saved.get(planRef)!;
    this.deployed.set(this.key(environment), new Map(plan.resources.map(resource => [resource.id, resource])));
    this.results.set(planRef, { nativeName: fixture.nativeName });
    return structuredClone(fixture);
  }

  async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]): Promise<OpenTofuPlan> {
    this.plans.push(environment.changeId);
    const previous = this.deployed.get(this.key(environment));
    const diffSummary = { toAdd: 0, toChange: 0, toDestroy: 0 };
    const lines = resources.flatMap(({ id, spec, resourceType }) => {
      const deployed = previous?.get(id)?.spec;
      const label = resourceType[0].toUpperCase() + resourceType.slice(1);
      if (!deployed) {
        diffSummary.toAdd++;
        // Plain variable values stay out of a plan, like the real runner's: names only.
        const shown = 'env' in spec && Array.isArray(spec.env) ? { ...spec, env: spec.env.map(item => item.name) } : spec;
        return [`+ ${label} ${spec.name}: ${JSON.stringify(shown)}`];
      }
      const before: Record<string, unknown> = { ...deployed };
      const after: Record<string, unknown> = { ...spec };
      const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
      const changed = [...fields].filter(field => JSON.stringify(before[field]) !== JSON.stringify(after[field]));
      if (!changed.length) return [];
      diffSummary.toChange++;
      return [`~ ${label} ${spec.name}`, ...changed.map(field => field === 'env'
        ? `  environment variables: ${describeEnvChange(before.env, after.env)}`
        : `  ${field}: ${before[field]} → ${after[field]}`)];
    });
    const desired = new Set(resources.map(resource => resource.id));
    for (const resource of previous?.values() ?? []) {
      if (!desired.has(resource.id)) {
        diffSummary.toDestroy++;
        lines.push(`- ${resource.resourceType} ${resource.spec.name}`);
      }
    }
    // Each permission to call a service, like the real runner's preview: granted only to services that exist.
    const grants = (list: Iterable<PlannedResource>) => {
      const all = [...list];
      const services = new Set(all.filter(resource => resource.resourceType === 'service').map(resource => resource.spec.name));
      return new Set(all.flatMap(resource => resource.resourceType !== 'service' ? []
        : serviceInvokers(resource.spec).filter(caller => services.has(caller)).map(caller => `${resource.spec.name} for Service ${caller}`)));
    };
    const grantsBefore = grants(previous?.values() ?? []);
    const grantsAfter = grants(resources);
    for (const grant of grantsAfter) {
      if (!grantsBefore.has(grant)) { diffSummary.toAdd++; lines.push(`+ Permission to call Service ${grant}`); }
    }
    for (const grant of grantsBefore) {
      if (!grantsAfter.has(grant)) { diffSummary.toDestroy++; lines.push(`- Permission to call Service ${grant}`); }
    }
    this.saved.set(environment.changeId, structuredClone({ environment, resources }));
    lines.push(`Plan: ${diffSummary.toAdd} to add, ${diffSummary.toChange} to change, ${diffSummary.toDestroy} to destroy.`);
    // The same cost lines as the real runner's preview.
    lines.push(...describePlanCosts(environment.appliedDatabaseWorkloads ?? [...previous?.values() ?? []], resources, environment.region));
    return { planRef: environment.changeId, planOutput: lines.join('\n'), diffSummary };
  }

  async applyEnvironment(environment: OpenTofuEnvironment, planRef: string) {
    if (this.abandoned.has(planRef)) {
      throw new Error('Saved OpenTofu plan was abandoned and cannot be applied.');
    }
    const plan = this.saved.get(planRef);
    if (!plan || plan.environment.changeId !== environment.changeId || this.key(plan.environment) !== this.key(environment)) {
      throw new Error('Saved OpenTofu plan is unavailable.');
    }
    const result = this.results.get(planRef);
    if (result) return result;
    const target = plan.resources.find(resource => resource.id === environment.resourceId);
    if (!target && plan.environment.action !== 'destroy') throw new Error('Resource is missing from the saved plan.');

    this.applies.push(environment.changeId);
    this.deployed.set(this.key(environment), new Map(plan.resources.map(resource => [resource.id, resource])));
    const applied = { nativeName: target?.spec.name ?? '' };
    this.results.set(planRef, applied);
    return applied;
  }

  private key(environment: OpenTofuEnvironment) {
    return environment.organizationId + '/' + environment.environmentId;
  }
}
