// A chosen variable name for each Secret binding: the spec field, the clash rules, what the OpenTofu
// module is given, which live variables count as Soldeck's, and the preview of a rename.
import { describe, expect, it } from 'vitest';
import {
  parseSecretInput, parseSecretMetadata, parseSecretSpec, secretVariableName, storedSecretVariables, workloadEnvClash,
} from '../packages/core/src/managed-extras';
import type { OpenTofuEnvironment, PlannedResource, ServiceSpec } from '../packages/core/src/managed-resources';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { keepOutsideServiceEnv, secretEnvNamesFor } from '../apps/worker/src/service-env';
import { describePlannedSettings } from '../apps/worker/src/plan-setting-changes';
import { fakeSettingLines } from '../packages/core/src/fakes/plan-setting-lines';
import { env, secretEnv, service as planService, serviceChange } from './plan-json-fixtures';

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'svc',
};
const api: PlannedResource = {
  id: 'svc', resourceType: 'service',
  spec: { name: 'api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 5, ingress: 'private', computeDriver: 'cloud_run' } as ServiceSpec,
};
const secret = (spec: Record<string, unknown>): PlannedResource => ({
  id: 'sec', resourceType: 'secret', spec: { name: 'db-password', hasValue: true, version: '3', boundWorkloads: ['api'], ...spec } as never,
});

describe('the variables field of a Secret', () => {
  it('stores a chosen name per bound workload and leaves the default out', () => {
    expect(parseSecretSpec({ name: 'db-password', boundWorkloads: ['api', 'worker'], variables: { api: 'DB_PASS', worker: 'DB_PASSWORD' } }))
      .toEqual({ name: 'db-password', boundWorkloads: ['api', 'worker'], variables: { api: 'DB_PASS' } });
    // An empty field is the default too.
    expect(parseSecretSpec({ name: 'db-password', boundWorkloads: ['api'], variables: { api: '  ' } }).variables).toEqual({});
    // Names are stored in workload order, so two requests with the same names compare equal.
    expect(Object.keys(parseSecretSpec({ name: 'k', boundWorkloads: ['b', 'a'], variables: { b: 'B_KEY', a: 'A_KEY' } }).variables!))
      .toEqual(['a', 'b']);
  });

  it('is absent when the request leaves it out, so a stored Secret keeps what it has', () => {
    expect(parseSecretSpec({ name: 'db-password', boundWorkloads: ['api'] })).toEqual({ name: 'db-password', boundWorkloads: ['api'] });
    expect(parseSecretInput({ name: 'db-password', boundWorkloads: ['api'], value: 'x' })).not.toHaveProperty('variables');
    // Stored metadata never carries an empty object.
    expect(parseSecretMetadata({ name: 'db-password', boundWorkloads: ['api'], variables: {}, hasValue: false }))
      .toEqual({ name: 'db-password', boundWorkloads: ['api'], hasValue: false });
  });

  it('refuses a name for a workload the Secret is not bound to', () => {
    expect(() => parseSecretSpec({ name: 'db-password', boundWorkloads: ['api'], variables: { web: 'DB_PASS' } }))
      .toThrow('A variable name is set for web, but the Secret is not bound to it. Bind it, or remove the name.');
  });

  it('refuses a name the plain-variable rule refuses, with the same words', () => {
    expect(() => parseSecretSpec({ name: 'k', boundWorkloads: ['api'], variables: { api: '1KEY' } }))
      .toThrow('Use environment variable names of letters, numbers and underscores, not starting with a number.');
    for (const name of ['PORT', 'K_SERVICE', 'CLOUD_RUN_JOB', 'SOLDECK_SERVICE_URL_API', 'SOLDECK_EXTERNAL_DATABASES', 'X_GOOGLE_A']) {
      expect(() => parseSecretSpec({ name: 'k', boundWorkloads: ['api'], variables: { api: name } }))
        .toThrow(`${name} is set by Cloud Run or Soldeck. Choose another name.`);
    }
    expect(() => parseSecretSpec({ name: 'k', boundWorkloads: ['api'], variables: ['API'] })).toThrow('Variable names must be pairs');
    expect(() => parseSecretSpec({ name: 'k', boundWorkloads: ['api'], variables: { api: 3 } })).toThrow('as text');
  });

  it('gives every workload without a chosen name the default, as before', () => {
    expect(secretVariableName({ name: 'db-password' }, 'api')).toBe('DB_PASSWORD');
    expect(secretVariableName({ name: 'port' }, 'api')).toBe('SOLDECK_SECRET_PORT');
    expect(secretVariableName({ name: 'db-password', variables: { api: 'DB_PASS' } }, 'api')).toBe('DB_PASS');
    expect(secretVariableName({ name: 'db-password', variables: { api: 'DB_PASS' } }, 'worker')).toBe('DB_PASSWORD');
    // Names kept for workloads no longer bound are dropped.
    expect(storedSecretVariables('db-password', ['worker'], { api: 'DB_PASS' })).toBeUndefined();
  });
});

describe('the clash rules on a workload', () => {
  const web = { kind: 'Service' as const, name: 'web', env: [{ name: 'DATABASE_URL' }] };

  it('refuses a plain variable named like a chosen Secret variable, from either side', () => {
    const url = { name: 'shop-database-url', boundWorkloads: ['web'], variables: { web: 'DATABASE_URL' } };
    expect(workloadEnvClash(web, [url]))
      .toBe('DATABASE_URL is already set from the bound Secret shop-database-url. Rename the variable or unbind the Secret.');
    expect(workloadEnvClash(web, [url], 'secret'))
      .toBe('DATABASE_URL is already a plain variable of the Service web. Rename the variable or unbind the Secret.');
    // The default name of the same Secret does not clash.
    expect(workloadEnvClash(web, [{ name: 'shop-database-url', boundWorkloads: ['web'] }])).toBeNull();
  });

  it('refuses two Secrets under one variable name on the same workload, and only there', () => {
    const one = { name: 'old-url', boundWorkloads: ['web', 'job'], variables: {} };
    const two = { name: 'new-url', boundWorkloads: ['web', 'job'], variables: { web: 'OLD_URL' } };
    expect(workloadEnvClash({ kind: 'Service', name: 'web' }, [one, two]))
      .toBe('The Service web already gets OLD_URL from the Secret old-url. Choose another variable name.');
    expect(workloadEnvClash({ kind: 'Job', name: 'job' }, [one, two])).toBeNull();
  });
});

describe('what the OpenTofu module is given', () => {
  it('passes chosen names for bound workloads, and nothing for a Secret that keeps the defaults', () => {
    // An existing binding, stored before the field existed: exactly the input it always had.
    expect(buildOpenTofuVariables(environment, [api, secret({})]).secrets.sec)
      .toEqual({ name: 'db-password', bound_workloads: ['api'], has_value: true, version: '3' });
    expect(buildOpenTofuVariables(environment, [api, secret({ variables: { api: 'DB_PASS', gone: 'X' } })]).secrets.sec)
      .toEqual({ name: 'db-password', bound_workloads: ['api'], has_value: true, version: '3', variables: { api: 'DB_PASS' } });
  });
});

describe('which live variables are Soldeck\'s', () => {
  it('counts a Secret under its chosen name, and under its old name while it is renamed', () => {
    const applied = [api, secret({})];
    const planned = [api, secret({ variables: { api: 'DB_PASS' } })];
    expect([...secretEnvNamesFor('api', planned).keys()]).toEqual(['DB_PASS']);
    expect([...secretEnvNamesFor('api', planned, applied)]).toEqual([['DB_PASS', 'db-password'], ['DB_PASSWORD', 'db-password']]);
    // The live variable under the old name is not kept as one set outside Soldeck: the rename removes it.
    const [service] = keepOutsideServiceEnv(planned, applied, new Map([['svc', [{ name: 'DB_PASSWORD', secret: 'db-password', version: '3' }]]]));
    expect(service!.spec).not.toHaveProperty('keptEnv');
  });
});

describe('the preview of a rename', () => {
  it('shows the variable before and after on the Service, never a value', () => {
    expect(describePlannedSettings(serviceChange(
      planService({ env: [env('API_URL', 'a'), secretEnv('DB_PASSWORD', 'db-password')] }),
      planService({ env: [env('API_URL', 'a'), secretEnv('DB_PASS', 'db-password')] }),
    ))).toEqual(['  Environment variables: changes DB_PASSWORD → DB_PASS (from the Secret db-password)']);
  });

  it('says so when the rename also moves to another version of the Secret', () => {
    const pinned = (name: string, version: string) => ({ name, value: '', value_source: [{ secret_key_ref: [{ secret: 'db-password', version }] }] });
    expect(describePlannedSettings(serviceChange(
      planService({ env: [env('API_URL', 'a'), pinned('DB_PASSWORD', '3')] }),
      planService({ env: [env('API_URL', 'a'), pinned('DB_PASS', '4')] }),
    ))).toEqual(['  Environment variables: changes DB_PASSWORD → DB_PASS (from the Secret db-password, version 3 → 4)']);
  });

  it('shows the variable before and after in fake cloud mode, on the Secret', () => {
    expect(fakeSettingLines('secret',
      { name: 'db-password', boundWorkloads: ['api', 'worker'], hasValue: true },
      { name: 'db-password', boundWorkloads: ['api', 'worker'], variables: { worker: 'DB_PASS' }, hasValue: true },
    )).toEqual(['  Variable name on worker: DB_PASSWORD → DB_PASS']);
  });
});
