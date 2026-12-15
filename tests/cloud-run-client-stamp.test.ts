import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

/**
 * After a change made with gcloud, Cloud Run records the tool on the job or service (`client`
 * "gcloud", `client_version` "565.0.0"). On a real project, with provider google 7.21, the next plan
 * then wanted only:
 *   - client         = "gcloud" -> null
 *   - client_version = "565.0.0" -> null
 * and Soldeck's preview showed a bare "~ Update Job …". With both in `ignore_changes` the same plan
 * said "No changes." These name a tool, not a setting, so the module must never set them back.
 */
describe('the module leaves the tool stamp of the last change alone', () => {
  it('both Cloud Run resources ignore client and client_version', async () => {
    const main = await readFile(new URL('../infra/opentofu/serverless-core/main.tf', import.meta.url), 'utf8');
    for (const resource of ['google_cloud_run_v2_service" "services', 'google_cloud_run_v2_job" "jobs']) {
      const start = main.indexOf(`resource "${resource}"`);
      expect(start, resource).toBeGreaterThanOrEqual(0);
      const next = main.indexOf('\nresource "', start + 1);
      const block = main.slice(start, next < 0 ? undefined : next);
      const ignored = /^\s*ignore_changes\s*=\s*\[(.*)\]\s*$/m.exec(block)?.[1]?.split(',').map(item => item.trim()) ?? [];
      expect(ignored, resource).toEqual(expect.arrayContaining(['client', 'client_version']));
    }
  });
});
