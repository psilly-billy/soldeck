/**
 * The pure rules of "Copy to another environment" (packages/core/src/service-copy.ts): which
 * settings are portable, how two services differ, the target's own settings that a copy leaves
 * alone, the name a copy gets, and which environments can take one.
 */
import { describe, expect, it } from 'vitest';
import { parseServiceSpec } from '../packages/core/src/managed-resources';
import {
  COPY_SERVICE_LABEL, copiedServiceName, copyTargetRefusal, newServiceCopySpec, plainVariablesOf, portableServiceSettings,
  portableSettingRows, sameRunningImage, serviceCopyDifferences, settingsNotCopied, withPortableSettings,
} from '../packages/core/src/service-copy';

const SOURCE = {
  name: 'api-dev', port: 3000, cpuPreset: '2', memoryPreset: '1Gi', maxConcurrency: 40, requestTimeoutSeconds: 120,
  cpuAlwaysAllocated: true, minInstances: 1, maxInstances: 5, ingress: 'public', allowUnauthenticated: true, computeDriver: 'cloud_run',
  env: [{ name: 'LOG_LEVEL', value: 'debug' }], invokers: ['worker-dev'], domains: ['dev.example.com'],
};
const TARGET = {
  name: 'api-prod', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'public',
  computeDriver: 'cloud_run', env: [{ name: 'LOG_LEVEL', value: 'warn' }], invokers: ['worker-prod'], domains: ['example.com'],
  dnsZone: 'example-zone', externalDatabaseIds: ['11111111-1111-4111-8111-111111111111'],
};

describe('copying a service to another environment', () => {
  it('is never called a promotion: that word already means moving traffic', () => {
    expect(COPY_SERVICE_LABEL).toBe('Copy to another environment');
  });

  it('reads the portable settings of a stored spec and nothing that belongs to its environment', () => {
    expect(portableServiceSettings(SOURCE)).toEqual({
      port: 3000, cpuPreset: '2', memoryPreset: '1Gi', maxConcurrency: 40, requestTimeoutSeconds: 120, cpuAlwaysAllocated: true,
      minInstances: 1, maxInstances: 5, exposure: 'public',
    });
    expect(portableServiceSettings(TARGET)).toEqual({
      port: 8080, cpuPreset: '1', memoryPreset: '512Mi', cpuAlwaysAllocated: false, minInstances: 0, maxInstances: 3, exposure: 'authenticated',
    });
    // Not a complete service: nothing to copy.
    expect(portableServiceSettings({})).toBeNull();
    expect(portableServiceSettings(null)).toBeNull();
  });

  it('lists only the settings that differ, with the value there now and the value after', () => {
    const source = portableServiceSettings(SOURCE)!;
    const target = portableServiceSettings(TARGET)!;
    expect(serviceCopyDifferences(source, target)).toEqual([
      { setting: 'port', label: 'Port', current: '8080', next: '3000' },
      { setting: 'cpuPreset', label: 'CPU', current: '1', next: '2' },
      { setting: 'memoryPreset', label: 'Memory', current: '512Mi', next: '1Gi' },
      { setting: 'maxConcurrency', label: 'Maximum concurrency', current: 'Cloud Run default', next: '40' },
      { setting: 'requestTimeoutSeconds', label: 'Request timeout', current: 'Cloud Run default', next: '120 seconds' },
      { setting: 'cpuAlwaysAllocated', label: 'CPU always allocated', current: 'Off', next: 'On' },
      { setting: 'minInstances', label: 'Minimum instances', current: '0', next: '1' },
      { setting: 'maxInstances', label: 'Maximum instances', current: '3', next: '5' },
      { setting: 'exposure', label: 'Who can reach it', current: 'Authenticated', next: 'Public' },
    ]);
    expect(serviceCopyDifferences(source, source)).toEqual([]);
    expect(portableSettingRows(source).map(row => row.label)).toEqual([
      'Port', 'CPU', 'Memory', 'Maximum concurrency', 'Request timeout', 'CPU always allocated', 'Minimum instances', 'Maximum instances', 'Who can reach it',
    ]);
  });

  it("replaces only the portable settings in the target's own spec", () => {
    const merged = withPortableSettings(TARGET, portableServiceSettings(SOURCE)!);
    expect(merged).toEqual({
      // The target's own: name, variables, callers, domains and zone, databases.
      name: 'api-prod', computeDriver: 'cloud_run', env: [{ name: 'LOG_LEVEL', value: 'warn' }], invokers: ['worker-prod'],
      domains: ['example.com'], dnsZone: 'example-zone', externalDatabaseIds: ['11111111-1111-4111-8111-111111111111'],
      // The source's.
      port: 3000, cpuPreset: '2', memoryPreset: '1Gi', maxConcurrency: 40, requestTimeoutSeconds: 120, cpuAlwaysAllocated: true,
      minInstances: 1, maxInstances: 5, ingress: 'public', allowUnauthenticated: true,
    });
    // What comes out is a spec the service form's own rules accept.
    expect(parseServiceSpec(merged)).toMatchObject({ name: 'api-prod', domains: ['example.com'], allowUnauthenticated: true });
    // A setting the source leaves to Cloud Run is taken out of the target too, and Public is not kept by accident.
    const back = withPortableSettings(merged, portableServiceSettings(TARGET)!);
    expect(back).not.toHaveProperty('maxConcurrency');
    expect(back).not.toHaveProperty('requestTimeoutSeconds');
    expect(back).not.toHaveProperty('cpuAlwaysAllocated');
    expect(back).not.toHaveProperty('allowUnauthenticated');
    expect(portableServiceSettings(back)).toEqual(portableServiceSettings(TARGET));
  });

  it('starts a new service from the portable settings and the plain variables, and nothing else', () => {
    const spec = newServiceCopySpec('api-prod', portableServiceSettings(SOURCE)!, plainVariablesOf(SOURCE));
    expect(spec).toEqual({
      name: 'api-prod', computeDriver: 'cloud_run', port: 3000, cpuPreset: '2', memoryPreset: '1Gi', maxConcurrency: 40,
      requestTimeoutSeconds: 120, cpuAlwaysAllocated: true, minInstances: 1, maxInstances: 5, ingress: 'public', allowUnauthenticated: true,
      env: [{ name: 'LOG_LEVEL', value: 'debug' }],
    });
    expect(spec).not.toHaveProperty('domains');
    expect(spec).not.toHaveProperty('invokers');
    expect(newServiceCopySpec('x', portableServiceSettings(TARGET)!, [])).not.toHaveProperty('env');
    expect(plainVariablesOf({ env: 'nope' })).toEqual([]);
  });

  it('proposes a name of its own in the same project and region, where a Cloud Run name is used once', () => {
    expect(copiedServiceName('api-dev', 'dev', 'prod', true)).toBe('api-prod');
    expect(copiedServiceName('dev-api', 'dev', 'prod', true)).toBe('prod-api');
    expect(copiedServiceName('api', 'dev', 'prod', true)).toBe('api-prod');
    expect(copiedServiceName('api-dev', 'Dev', 'Prod', true)).toBe('api-prod');
    // No valid name comes out: the person types one.
    expect(copiedServiceName('api', 'dev', 'Production EU', true)).toBeNull();
    expect(copiedServiceName(`a${'b'.repeat(45)}`, 'dev', 'prod', true)).toBeNull();
    // In another project or region the name is free.
    expect(copiedServiceName('api', 'dev', 'prod', false)).toBe('api');
  });

  it('refuses an environment of another project, and one that is being deleted, with the reason', () => {
    expect(copyTargetRefusal({ sameProject: true, tearingDown: false })).toBeNull();
    expect(copyTargetRefusal({ sameProject: false, tearingDown: false })).toBe('Copying between Google Cloud projects is not supported yet.');
    expect(copyTargetRefusal({ sameProject: true, tearingDown: true })).toBe('This environment is being deleted.');
  });

  it('says what is not copied, in plain words without engine terms', () => {
    const existing = settingsNotCopied(true);
    const fresh = settingsNotCopied(false);
    expect(existing[0]).toBe('Environment variables: the service there keeps its own.');
    expect(fresh[0]).toContain('copied with their values');
    for (const lines of [existing, fresh]) {
      expect(lines.at(-1)).toBe('Never copied: domains, firewall rules, caching, services that may call it, attached secrets, databases, buckets and topics, alerts, and the Git source. Set these up in the target environment.');
      for (const line of lines) expect(line).not.toMatch(/—|OpenTofu|\bstate\b|\bdrift\b|\bplan\b|promot/i);
    }
  });

  it('counts two services as running the same image only when both are pinned to the same digest', () => {
    const image = `europe-west1-docker.pkg.dev/acme/soldeck/api-dev@sha256:${'a'.repeat(64)}`;
    expect(sameRunningImage(image, image)).toBe(true);
    expect(sameRunningImage(image, image.replace(/a{64}/, 'b'.repeat(64)))).toBe(false);
    expect(sameRunningImage(image, null)).toBe(false);
    expect(sameRunningImage('docker.io/library/nginx:latest', 'docker.io/library/nginx:latest')).toBe(false);
  });
});
