// Whether an organisation location policy limits a project's regions, and what a closed region means.


/** What `readLocationPolicy` found. Plain data, so an apply can carry it from the request to the worker. */
export type LocationPolicyAnswer = { kind: 'none' } | { kind: 'limits' } | { kind: 'unreadable'; reason: string };

/**
 * Whether an organisation policy limits where the project may keep resources
 * (`constraints/gcp.resourceLocations`, inherited ones included: Resource Manager
 * `getEffectiveOrgPolicy`). It decides what a closed region (`isClosedRegionAnswer`) means:
 *
 * - `none`: no such policy. Every closed region is one Google has not opened to the project, and
 *   nothing of the project can be there. It is read as complete and empty. Google answers this with
 *   `listPolicy: { allValues: 'ALLOW' }` (live), or with no `listPolicy` at all.
 * - `limits`: a policy limits the locations. A closed region may still hold resources created
 *   before the policy, so it is not read, and it is named as a gap.
 * - `unreadable`: Soldeck could not read the policy. Treated like `limits`.
 */
export async function readLocationPolicy(
  request: { requestJson<T>(projectId: string, url: string, init?: RequestInit): Promise<T> },
  projectId: string, signal?: AbortSignal,
): Promise<LocationPolicyAnswer> {
  try {
    const policy = await request.requestJson<{ listPolicy?: { allowedValues?: string[]; deniedValues?: string[]; allValues?: string } }>(
      projectId, `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}:getEffectiveOrgPolicy`,
      { method: 'POST', body: JSON.stringify({ constraint: 'constraints/gcp.resourceLocations' }), signal });
    const list = policy?.listPolicy;
    return list && (list.allowedValues?.length || list.deniedValues?.length || list.allValues === 'DENY')
      ? { kind: 'limits' } : { kind: 'none' };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    return { kind: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * `readLocationPolicy`, read at most once: on the first closed region of a discovery run or an
 * apply, and never when there is none. `answered` is what was read, once it was.
 */
export interface LocationPolicyCheck {
  (): Promise<LocationPolicyAnswer>;
  answered?: LocationPolicyAnswer;
}

/** `known`: an answer read earlier in the same apply; then nothing is read. */
export function locationPolicyCheck(
  request: Parameters<typeof readLocationPolicy>[0], projectId: string, signal?: AbortSignal, known?: LocationPolicyAnswer,
): LocationPolicyCheck {
  let answer: Promise<LocationPolicyAnswer> | undefined = known && Promise.resolve(known);
  const check: LocationPolicyCheck = () => answer ??= readLocationPolicy(request, projectId, signal).then(read => check.answered = read);
  check.answered = known;
  return check;
}

/** The coverage message of a closed region that may hold resources (`readLocationPolicy`). */
export const LOCATION_POLICY_GAP = 'Not read: closed to this project by a location policy.';

/** The map's message for a closed region when no location policy applies: it holds nothing of the project. */
export const REGION_NOT_OPENED = 'Google has not opened this region to this project.';
