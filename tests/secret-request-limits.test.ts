// The largest value Secret Manager takes (64 KiB), and the environment variables Cloud Run takes,
// fit through the API routes that carry them, also once JSON-encoded. A request over the route's
// limit is told the real limit.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { POST as postSecret } from '../apps/web/src/app/api/environments/[id]/secrets/route';
import { POST as postService } from '../apps/web/src/app/api/environments/[id]/services/route';
import { POST as postJob } from '../apps/web/src/app/api/environments/[id]/jobs/route';
import { POST as postGitHubDeploy } from '../apps/web/src/app/api/environments/[id]/github-deploy/route';
import { serviceEnvProblem } from '../apps/web/src/components/workspace/service-env-fields';
import {
  SECRET_BODY_LIMIT_BYTES, WORKLOAD_BODY_LIMIT_BYTES,
} from '../apps/web/src/json-body';
import { parseServiceSpec, parseWorkloadEnv, WORKLOAD_ENV_LIMITS, workloadEnvBytes } from '../packages/core/src/managed-resources';
import { parseJobSpec } from '../packages/core/src/managed-extras';
import { linkedRequest } from './access-cookie';

const context = () => ({ params: Promise.resolve({ id: randomUUID() }) });

/**
 * The route reads the body first (its limit), then answers 415 for a body that is not
 * `application/json` before it looks at anything else. So 415 shows the body was taken, 413 that
 * it was refused for its size, and no test reaches a database or Google.
 */
function post(body: string, contentType = 'text/plain') {
  return linkedRequest('http://127.0.0.1:3000/api', { method: 'POST', headers: { 'Content-Type': contentType }, body });
}

/** The largest Secret value, as the browser sends it: 64 KiB of bytes that JSON writes as `\u0001` each. */
const largestSecretRequest = JSON.stringify({ name: 'api-token', boundWorkloads: ['checkout', 'migrate'], value: '\u0001'.repeat(65536) });

describe('request size limits for secrets, services and jobs', () => {
  it('takes the largest Secret value with its JSON encoding', async () => {
    expect(largestSecretRequest.length).toBeGreaterThan(6 * 65536);
    expect(largestSecretRequest.length).toBeLessThanOrEqual(SECRET_BODY_LIMIT_BYTES);
    expect((await postSecret(post(largestSecretRequest), context())).status).toBe(415);
  });

  it('refuses a larger body and names the 64 KiB value limit', async () => {
    const response = await postSecret(post('a'.repeat(SECRET_BODY_LIMIT_BYTES + 1)), context());
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'A Secret value can be at most 64 KiB.' });
  });

  it('takes the largest set of environment variables Soldeck allows through every route that carries them', async () => {
    expect(WORKLOAD_BODY_LIMIT_BYTES).toBe(1024 * 1024);
    // The worst case for the request size: values of control characters, which JSON writes six bytes each.
    const perValue = Math.floor(WORKLOAD_ENV_LIMITS.maxEnvValueBytes / 6);
    const env: { name: string; value: string }[] = [];
    while (workloadEnvBytes([...env, { name: `V${env.length}`, value: '\u0001'.repeat(perValue) }]) <= WORKLOAD_ENV_LIMITS.maxEnvTotalBytes) {
      env.push({ name: `V${env.length}`, value: '\u0001'.repeat(perValue) });
    }
    const last = WORKLOAD_ENV_LIMITS.maxEnvTotalBytes - workloadEnvBytes(env) - `V${env.length}`.length;
    env.push({ name: `V${env.length}`, value: 'v'.repeat(last) });
    expect(workloadEnvBytes(env)).toBe(WORKLOAD_ENV_LIMITS.maxEnvTotalBytes);
    expect(parseWorkloadEnv(env)).toHaveLength(env.length);
    const service = { name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'public', env,
      firstImage: { image: 'us-docker.pkg.dev/project/repo/image:tag', confirmationText: 'production', promote: true } };
    const job = { name: 'migrate', command: ['node'], args: ['migrate.js'], cpuPreset: '1', memoryPreset: '512Mi', env };
    expect(() => parseServiceSpec(service)).not.toThrow();
    expect(() => parseJobSpec(job)).not.toThrow();
    for (const [route, body] of [[postService, service], [postJob, job], [postGitHubDeploy, { ...service, requestId: randomUUID(),
      repository: 'owner/repository', branch: 'main', installationId: '12345678', repositoryId: '87654321', buildStrategy: 'auto',
      automaticDeploy: true, exposure: 'authenticated' }]] as const) {
      const text = JSON.stringify(body);
      expect(text.length).toBeGreaterThan(WORKLOAD_ENV_LIMITS.maxEnvTotalBytes);
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(WORKLOAD_BODY_LIMIT_BYTES);
      expect((await route(post(text), context())).status).toBe(415);
    }
  });

  it('refuses more than 512 KiB of environment variables together, in the server and in the forms, with the same sentence', () => {
    const sentence = 'All environment variables together can be at most 512 KiB. Make some values shorter, or keep a large value in a Secret.';
    // 16 values of 32 KiB each are allowed one by one, but not together.
    const env = Array.from({ length: 16 }, (_, index) => ({ name: `VALUE_${index}`, value: 'v'.repeat(WORKLOAD_ENV_LIMITS.maxEnvValueBytes) }));
    expect(() => parseWorkloadEnv(env)).toThrow(sentence);
    expect(serviceEnvProblem(env.map(variable => ({ key: variable.name, value: variable.value })))).toBe(sentence);
    // Line breaks count twice, as the request writes them: 16 values of 16 KiB of line breaks are too much together.
    const lines = Array.from({ length: 16 }, (_, index) => ({ name: `LINES_${index}`, value: '\n'.repeat(16 * 1024) }));
    expect(() => parseWorkloadEnv(lines)).toThrow(sentence);
    expect(() => parseWorkloadEnv(lines.slice(0, 15))).not.toThrow();
  });

  it('refuses larger Service and Job settings and says what to do', async () => {
    for (const route of [postService, postJob, postGitHubDeploy]) {
      const response = await route(post('a'.repeat(WORKLOAD_BODY_LIMIT_BYTES + 1)), context());
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({
        error: 'These settings are larger than 1 MiB, the most Soldeck takes in one request. '
          + 'Make the environment variables shorter, or keep a large value in a Secret.',
      });
    }
  });
});

describe('SECURITY.md states the request limits the routes set', () => {
  it('names every route limit above the default', async () => {
    const { readFile } = await import('node:fs/promises');
    const { OPERATION_BODY_LIMIT_BYTES } = await import('../apps/web/src/operations-api');
    const { DEFAULT_BODY_LIMIT_BYTES, MAX_BODY_LIMIT_BYTES } = await import('../apps/web/src/json-body');
    const line = (await readFile(new URL('../SECURITY.md', import.meta.url), 'utf8'))
      .split('\n').find(text => text.startsWith('- **Request size.**'))!;
    const size = (bytes: number) => bytes >= 1024 * 1024 ? `${bytes / (1024 * 1024)} MiB` : `${bytes / 1024} KiB`;
    expect(line).toContain(`${size(DEFAULT_BODY_LIMIT_BYTES)} unless the route sets its own`);
    expect(line).toContain(`${size(OPERATION_BODY_LIMIT_BYTES)} for starting an operation and for a Secret`);
    expect(SECRET_BODY_LIMIT_BYTES).toBe(OPERATION_BODY_LIMIT_BYTES);
    expect(line).toContain(`${size(WORKLOAD_BODY_LIMIT_BYTES)} for a Service, a Job or a GitHub deploy`);
    expect(line).toContain(`No route may set more than ${size(MAX_BODY_LIMIT_BYTES)}`);
  });
});
