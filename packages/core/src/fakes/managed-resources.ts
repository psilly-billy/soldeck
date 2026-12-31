/** The fake adapters of ../managed-resources.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import { describePlanCosts } from '../cost-estimate';
import type { OpenTofuEnvironment, OpenTofuExecutionPort, OpenTofuPlan, PlannedResource, StructuralRecoveryCommand, StructuralRecoveryResult } from '../managed-resources';
import { fakeCreateLines, fakeKindLabel, fakeSettingLines } from './plan-setting-lines';
import { StructuralRecoveryConflictError, serviceInvokers, serviceOwnUrlEnv } from '../managed-resources';
import { TOPIC_PLAN_LABELS, topicEnvFor, topicPublishers, topicPullers, topicPushTargets, topicVariableWords } from '../topics';
import { environmentHasPrivateServiceCalls, PRIVATE_CALLS_PLAN_LABELS } from '../private-service-calls';
import { ALERT_PLAN_LABELS, uptimeCheckTarget } from '../alerts';
import { FIREWALL_PLAN_LABEL, firewallWords, serviceFirewall } from '../service-firewall';
import { createSummaryLine, settingChangeLine } from '../setting-change-words';
import { cdnSummary, serviceCdn } from '../service-cdn';

/**
 * The resources the real module makes something for: an alert only while its target is a resource of
 * the environment of that kind (monitoring.tf), and an uptime alert only for a service it can check.
 */
function madeByModule(list: Iterable<PlannedResource>): PlannedResource[] {
  const all = [...list];
  return all.filter(resource => {
    if (resource.resourceType !== 'alert') return true;
    const target = all.find(other => other.resourceType === resource.spec.target.type && other.spec.name === resource.spec.target.name);
    return !!target && (resource.spec.condition !== 'uptime' || uptimeCheckTarget(target.spec) !== null);
  });
}

/** An environment's alert email addresses and uptime checks, named as the real preview names them. */
function alertItems(list: readonly PlannedResource[]): Set<string> {
  const items = new Set<string>();
  for (const resource of list) {
    if (resource.resourceType !== 'alert') continue;
    for (const email of resource.spec.emails) items.add(`${ALERT_PLAN_LABELS.channel} ${email}`);
    if (resource.spec.condition === 'uptime') items.add(`${ALERT_PLAN_LABELS.uptimeCheck} ${resource.spec.name}`);
  }
  return items;
}

/** The firewall of each service with domains, in the words of the real preview, by service name (firewall.tf). */
function firewallsOf(list: Iterable<PlannedResource>): Map<string, string> {
  return new Map([...list].flatMap(resource => {
    if (resource.resourceType !== 'service' || !resource.spec.domains?.length) return [];
    const firewall = serviceFirewall(resource.spec);
    return firewall ? [[resource.spec.name, firewallWords(firewall)] as const] : [];
  }));
}

/** The lines of each firewall policy made, changed or deleted, as the real preview has them. */
function firewallLines(before: Map<string, string>, after: Map<string, string>, diff: { toAdd: number; toChange: number; toDestroy: number }): string[] {
  const lines: string[] = [];
  for (const [service, words] of after) {
    const was = before.get(service);
    if (was === undefined) {
      diff.toAdd++;
      lines.push(`+ Create ${FIREWALL_PLAN_LABEL} ${service}`, createSummaryLine([['firewallRules', words]]));
    } else if (was !== words) {
      diff.toChange++;
      lines.push(`~ Update ${FIREWALL_PLAN_LABEL} ${service}`, settingChangeLine('firewallRules', was, words));
    }
  }
  for (const service of before.keys()) {
    if (!after.has(service)) { diff.toDestroy++; lines.push(`- Delete ${FIREWALL_PLAN_LABEL} ${service}`); }
  }
  return lines;
}

/**
 * The caching line of each load balancer backend kept by the change, as the real preview has it
 * (`cdn` of the backend, plan-setting-changes.ts). A backend made or deleted with its first or last
 * domain is not named here, as the fake names no other part of the load balancer.
 */
function cdnLines(before: Iterable<PlannedResource>, after: Iterable<PlannedResource>, diff: { toChange: number }): string[] {
  const backends = (list: Iterable<PlannedResource>) => new Map([...list].flatMap(resource =>
    resource.resourceType === 'service' && resource.spec.domains?.length
      ? [[resource.spec.name, serviceCdn(resource.spec)] as const] : []));
  const was = backends(before);
  const lines: string[] = [];
  for (const [service, cdn] of backends(after)) {
    if (!was.has(service)) continue;
    const line = settingChangeLine('cdn', was.get(service) ? cdnSummary(was.get(service)!) : null, cdn ? cdnSummary(cdn) : null);
    if (!line) continue;
    diff.toChange++;
    lines.push(`~ Update Load balancer backend for Service ${service}`, line);
  }
  return lines;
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
    const deployedBefore = this.deployed.get(this.key(environment));
    const previous = deployedBefore && new Map(madeByModule(deployedBefore.values()).map(resource => [resource.id, resource]));
    const made = madeByModule(resources);
    const diffSummary = { toAdd: 0, toChange: 0, toDestroy: 0 };
    // The same words as the real preview (plan-setting-lines.ts): a line per resource, the settings that change under it.
    const lines = made.flatMap(({ id, spec, resourceType }) => {
      const deployed = previous?.get(id)?.spec;
      const label = fakeKindLabel(resourceType);
      if (!deployed) {
        diffSummary.toAdd++;
        return [`+ Create ${label} ${spec.name}`, ...fakeCreateLines(resourceType, spec as unknown as Record<string, unknown>)];
      }
      const before = deployed as unknown as Record<string, unknown>;
      const after = spec as unknown as Record<string, unknown>;
      // Never a bare "~ Update" line: an update says what it changes, and a spec that differs only where a
      // real plan changes nothing (a list kept in any order) is no update.
      const settingLines = fakeSettingLines(resourceType, before, after);
      if (!settingLines.length) return [];
      diffSummary.toChange++;
      return [`~ Update ${label} ${spec.name}`, ...settingLines];
    });
    const desired = new Set(made.map(resource => resource.id));
    for (const resource of previous?.values() ?? []) {
      if (!desired.has(resource.id)) {
        diffSummary.toDestroy++;
        lines.push(`- Delete ${fakeKindLabel(resource.resourceType)} ${resource.spec.name}`);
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
      if (!grantsBefore.has(grant)) { diffSummary.toAdd++; lines.push(`+ Create Permission to call (Cloud Run invoker) Service ${grant}`); }
    }
    for (const grant of grantsBefore) {
      if (!grantsAfter.has(grant)) { diffSummary.toDestroy++; lines.push(`- Delete Permission to call (Cloud Run invoker) Service ${grant}`); }
    }
    // The private run.app zone and its records, as the real preview names them, while an Internal service has a caller.
    const zoneBefore = environmentHasPrivateServiceCalls([...previous?.values() ?? []]);
    const zoneAfter = environmentHasPrivateServiceCalls(resources);
    if (zoneBefore !== zoneAfter) {
      for (const item of Object.values(PRIVATE_CALLS_PLAN_LABELS)) {
        if (zoneAfter) { diffSummary.toAdd++; lines.push(`+ Create ${item}`); } else { diffSummary.toDestroy++; lines.push(`- Delete ${item}`); }
      }
    }
    // A topic's grants and subscriptions, named as the real preview names them: only for workloads that exist.
    const topicItems = (list: Iterable<PlannedResource>) => {
      const all = [...list];
      const kinds = new Map(all.flatMap(resource => resource.resourceType === 'service' || resource.resourceType === 'job'
        ? [[resource.spec.name, resource.resourceType === 'service' ? 'Service' : 'Job'] as const] : []));
      const items = new Set<string>();
      for (const resource of all) {
        if (resource.resourceType !== 'topic') continue;
        const topic = resource.spec.name;
        const named = (name: string) => `${topic} for ${kinds.get(name)} ${name}`;
        for (const name of topicPublishers(resource.spec)) if (kinds.has(name)) items.add(`${TOPIC_PLAN_LABELS.publisher} ${named(name)}`);
        for (const { service } of topicPushTargets(resource.spec)) {
          if (kinds.get(service) === 'Service') items.add(`${TOPIC_PLAN_LABELS.push} ${named(service)}`);
        }
        for (const name of topicPullers(resource.spec)) {
          if (!kinds.has(name)) continue;
          items.add(`${TOPIC_PLAN_LABELS.pull} ${named(name)}`);
          items.add(`${TOPIC_PLAN_LABELS.puller} ${named(name)}`);
        }
      }
      return items;
    };
    const topicItemsBefore = topicItems(previous?.values() ?? []);
    const topicItemsAfter = topicItems(resources);
    for (const item of topicItemsAfter) if (!topicItemsBefore.has(item)) { diffSummary.toAdd++; lines.push(`+ Create ${item}`); }
    for (const item of topicItemsBefore) if (!topicItemsAfter.has(item)) { diffSummary.toDestroy++; lines.push(`- Delete ${item}`); }
    const alertItemsBefore = alertItems([...previous?.values() ?? []]);
    const alertItemsAfter = alertItems(made);
    for (const item of alertItemsAfter) if (!alertItemsBefore.has(item)) { diffSummary.toAdd++; lines.push(`+ Create ${item}`); }
    for (const item of alertItemsBefore) if (!alertItemsAfter.has(item)) { diffSummary.toDestroy++; lines.push(`- Delete ${item}`); }
    lines.push(...firewallLines(firewallsOf(previous?.values() ?? []), firewallsOf(resources), diffSummary));
    lines.push(...cdnLines(previous?.values() ?? [], resources, diffSummary));
    this.saved.set(environment.changeId, structuredClone({ environment, resources }));
    lines.push(`Plan: ${diffSummary.toAdd} to add, ${diffSummary.toChange} to change, ${diffSummary.toDestroy} to destroy.`);
    // As the real preview (service-env.ts): a new Service's variables set to its own address.
    // And the variables a topic gives a workload, added or removed.
    const topicSpecs = (list: Iterable<PlannedResource>) => [...list].flatMap(resource => resource.resourceType === 'topic' ? [resource.spec] : []);
    for (const { id, spec, resourceType } of resources) {
      const own = resourceType === 'service' && !previous?.has(id) ? serviceOwnUrlEnv(spec) : [];
      if (resourceType !== 'service' && resourceType !== 'job') continue;
      const was = previous?.has(id) ? topicEnvFor(spec.name, topicSpecs(previous.values())) : new Map();
      const now = topicEnvFor(spec.name, topicSpecs(resources));
      const adds = [...own.map(name => `${name} (the address of this service)`),
        ...[...now].filter(([name]) => !was.has(name)).map(([name, topic]) => topicVariableWords(name, topic))];
      const removes = [...was].filter(([name]) => !now.has(name)).map(([name, topic]) => topicVariableWords(name, topic));
      const words = [adds.length ? `adds ${adds.join(', ')}` : '', removes.length ? `removes ${removes.join(', ')}` : ''].filter(Boolean);
      if (words.length) lines.push(`${resourceType === 'service' ? 'Service' : 'Job'} ${spec.name}, environment variables: ${words.join('; ')}.`);
    }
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
