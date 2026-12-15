/**
 * Reads a bucket's lifecycle rules from the Cloud Storage JSON API before a plan writes them back.
 *
 * OpenTofu's state cannot tell a condition that is 0 from one that is not set: provider google 7.21
 * stores 0 for both. Cloud Storage's own answer can, as a real bucket showed: a rule added with
 * "prefix tmp/, days since noncurrent 0" reads back with `"daysSinceNoncurrentTime": 0`, while a rule
 * with only the prefix has no such field. Written back from the state alone, the first rule lost its
 * zero and reached Cloud Storage as "prefix tmp/": it then deleted live files too, not only old
 * versions. See `resolveKeptRuleZeros` (outside-settings.ts).
 */
import { googleFetch, isTransientAnswer, transientReadReason, type TransientReadOptions } from '@soldeck/gcp/transient-read';
import { explainGoogleRefusal } from '@soldeck/gcp/gcp-denied';
import { readGoogleError, readGoogleJson } from '@soldeck/gcp/google-json';
import type { LiveLifecycleRule } from './outside-settings';

export type ReadBucketLifecycle = (projectId: string, bucketName: string, accessToken: string) => Promise<LiveLifecycleRule[] | null>;

/** The bucket's lifecycle rules as Cloud Storage answers them, or null when the bucket does not exist. */
export async function readLiveBucketLifecycle(
  projectId: string, bucketName: string, accessToken: string, fetchImpl: typeof fetch = fetch, retry?: TransientReadOptions,
): Promise<LiveLifecycleRule[] | null> {
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucketName)}?fields=lifecycle`;
  // A quota answer (429) or a brief server error (5xx) is tried again before the plan is stopped.
  const response = await googleFetch(fetchImpl, url, { headers: { Authorization: `Bearer ${accessToken}` } }, { ...retry, timeoutMs: 15_000 });
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  const what = `Could not read the lifecycle rules of the bucket ${bucketName}`;
  const why = 'Soldeck reads them first so that it never writes back a rule set outside Soldeck wider than it is. Nothing was changed.';
  if (!response.ok) {
    const payload = await readGoogleError(response);
    const explained = explainGoogleRefusal(response.status, payload);
    const reason = isTransientAnswer(response.status, payload) ? ` ${transientReadReason(response.status)}` : explained ? ` ${explained.message}` : '';
    throw new Error(`${what} (HTTP ${response.status}).${reason} ${why}`);
  }
  const body = await readGoogleJson<{ lifecycle?: { rule?: unknown } }>(response).catch((error: unknown) => {
    throw new Error(`${what}. ${error instanceof Error ? error.message : ''} ${why}`, { cause: error });
  });
  const rules = body?.lifecycle?.rule;
  if (rules === undefined) return [];
  if (!Array.isArray(rules)) throw new Error(`${what}: Cloud Storage answered something that is not a list of rules. ${why}`);
  return rules as LiveLifecycleRule[];
}
