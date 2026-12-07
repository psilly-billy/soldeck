// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess, type GcpProjectAccess } from '../packages/core/src/gcp-permissions';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { OnboardingCard } from '../apps/web/src/components/workspace/onboarding-card';
import { LegacyOperatorNote } from '../apps/web/src/components/legacy-operator-note';

const PROJECT = 'soldeck-sandbox';
const full = summarizeProjectAccess(PROJECT, ALL_CHECKED_PERMISSIONS, 'you@example.com');
const readOnly = summarizeProjectAccess(PROJECT, ['run.services.list', 'resourcemanager.projects.get'], 'you@example.com');

const legacy = {
  projectId: PROJECT,
  email: `soldeck-operator@${PROJECT}.iam.gserviceaccount.com`,
  member: `serviceAccount:soldeck-operator@${PROJECT}.iam.gserviceaccount.com`,
  exists: true,
  disabled: false,
  projectRoles: [{ role: 'roles/run.admin' }, { role: 'roles/viewer' }],
  stateBuckets: [{ name: `${PROJECT}-soldeck-state`, roles: [{ role: 'roles/storage.objectAdmin' }] }],
  canActAs: [],
  removalCommands: [
    `gcloud projects remove-iam-policy-binding ${PROJECT} --member=serviceAccount:soldeck-operator@${PROJECT}.iam.gserviceaccount.com --role=roles/run.admin`,
    `gcloud iam service-accounts delete soldeck-operator@${PROJECT}.iam.gserviceaccount.com --project=${PROJECT}`,
  ],
  notes: [],
};
const noLegacy = { ...legacy, exists: false, projectRoles: [], stateBuckets: [], removalCommands: [] };

interface Routes {
  access?: GcpProjectAccess | (() => GcpProjectAccess);
  legacyOperator?: unknown;
  onRemove?: (body: unknown) => Response;
}

function stubFetch(routes: Routes) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url.includes('/legacy-operator/remove')) {
      return routes.onRemove?.(body) ?? Response.json({ error: 'not expected' }, { status: 500 });
    }
    if (url.includes('/legacy-operator')) {
      return Response.json({ project: { projectId: PROJECT }, legacyOperator: routes.legacyOperator ?? noLegacy });
    }
    if (url.includes('/access')) {
      const access = typeof routes.access === 'function' ? routes.access() : routes.access ?? full;
      return Response.json({ project: { cloudTargetId: 'target-1', projectId: PROJECT, name: 'Sandbox' }, access });
    }
    return Response.json({ error: 'unknown' }, { status: 404 });
  }));
  return calls;
}

function renderCard(props: Parameters<typeof OnboardingCard>[0] = {}) {
  return render(
    <ProjectAccessProvider cloudTargetId="target-1" project="Sandbox">
      <OnboardingCard accessHref="/projects/target-1?tab=access" {...props} />
    </ProjectAccessProvider>,
  );
}

beforeEach(() => {
  resetProjectAccessCache();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('OnboardingCard: what the Google account can do here', () => {
  it('says the account has full control, shows the capability chips and links to the Access tab', async () => {
    stubFetch({ access: full });
    renderCard();
    expect(await screen.findByText('Your Google account has full control here')).toBeTruthy();
    expect(screen.getByText('Full control')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Access' }).getAttribute('href')).toBe('/projects/target-1?tab=access');
    // No operator setup steps, no grant commands.
    expect(screen.queryByText(/grant/i)).toBeNull();
    expect(screen.queryByText(/service account/i)).toBeNull();
  });

  it('says when the account can only look', async () => {
    stubFetch({ access: readOnly });
    renderCard();
    expect(await screen.findByText('Your Google account can only look here')).toBeTruthy();
    expect(screen.getByText('Read-only')).toBeTruthy();
  });

  it('"Check my access again" asks Google again', async () => {
    let answer = readOnly;
    const calls = stubFetch({ access: () => answer });
    renderCard();
    await screen.findByText('Your Google account can only look here');
    answer = full;
    fireEvent.click(screen.getByRole('button', { name: 'Check my access again' }));
    expect(await screen.findByText('Your Google account has full control here')).toBeTruthy();
    expect(calls.some(call => call.url.endsWith('/access?refresh=1'))).toBe(true);
    expect(calls.every(call => call.method === 'GET')).toBe(true);
  });

  it('shows nothing for a disconnected project', () => {
    const calls = stubFetch({});
    const { container } = renderCard({ disconnected: true });
    expect(container.textContent).toBe('');
    expect(calls.filter(call => call.url.includes('/legacy-operator'))).toHaveLength(0);
  });

  it('shows Google\'s reason when the check failed', async () => {
    stubFetch({ access: { ...full, error: 'Google Cloud did not answer.' } });
    renderCard();
    expect(await screen.findByText('Could not check your access')).toBeTruthy();
    expect(screen.getByText('Google Cloud did not answer.')).toBeTruthy();
  });
});

describe('Legacy soldeck-operator note', () => {
  it('appears only when the project still has the old account', async () => {
    stubFetch({ access: full, legacyOperator: noLegacy });
    renderCard();
    await screen.findByText('Your Google account has full control here');
    await waitFor(() => expect((vi.mocked(fetch).mock.calls).some(([url]) => String(url).endsWith('/legacy-operator'))).toBe(true));
    expect(screen.queryByTestId('legacy-operator-note')).toBeNull();
  });

  it('shows the sentence, the commands, and never removes anything by itself', async () => {
    const calls = stubFetch({ access: full, legacyOperator: legacy });
    renderCard();
    const note = await screen.findByTestId('legacy-operator-note');
    expect(note.textContent).toContain('This project still has the service account soldeck-operator from an older version of Soldeck. Soldeck no longer uses it. You can delete it:');
    expect(note.textContent).toContain('gcloud iam service-accounts delete');
    expect(within(note).getByRole('button', { name: 'Remove it for me' })).toBeTruthy();
    expect(calls.filter(call => call.method !== 'GET')).toHaveLength(0);
  });

  it('"Dismiss" hides it for this project and remembers it', async () => {
    stubFetch({ access: full, legacyOperator: legacy });
    const first = renderCard();
    fireEvent.click(within(await screen.findByTestId('legacy-operator-note')).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('legacy-operator-note')).toBeNull();
    expect(window.localStorage.getItem(`soldeck-legacy-operator-dismissed:${PROJECT}`)).toBe('1');
    first.unmount();

    const calls = stubFetch({ access: full, legacyOperator: legacy });
    render(<LegacyOperatorNote cloudTargetId="target-1" projectId={PROJECT} />);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(screen.queryByTestId('legacy-operator-note')).toBeNull();
    expect(calls.filter(call => call.url.includes('/legacy-operator'))).toHaveLength(0);
  });

  it('"Remove it for me" lists exactly what goes, and removes only after confirming', async () => {
    const removed = vi.fn(() => Response.json({
      project: { projectId: PROJECT },
      removal: { projectId: PROJECT, email: legacy.email, projectRolesRemoved: ['roles/run.admin', 'roles/viewer'], bucketRolesRemoved: [{ bucket: `${PROJECT}-soldeck-state`, roles: ['roles/storage.objectAdmin'] }], deleted: true },
    }));
    const calls = stubFetch({ access: full, legacyOperator: legacy, onRemove: removed });
    renderCard();
    fireEvent.click(within(await screen.findByTestId('legacy-operator-note')).getByRole('button', { name: 'Remove it for me' }));

    const list = await screen.findByTestId('legacy-operator-removal-list');
    // The project part of the email is hidden by default: read each line without the blurred filler.
    const items = within(list).getAllByRole('listitem').map(item => {
      const copy = item.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('[data-sensitive-decoy]').forEach(decoy => decoy.remove());
      return copy.textContent;
    });
    expect(list.querySelector('[data-sensitive-decoy]')).not.toBeNull();
    expect(items).toEqual([
      'Its role roles/run.admin on the project',
      'Its role roles/viewer on the project',
      `Its role roles/storage.objectAdmin on the bucket ${PROJECT}-soldeck-state`,
      `The service account ${legacy.email} itself`,
    ]);
    expect(removed).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    expect((await screen.findByTestId('legacy-operator-removed')).textContent).toBe('The old service account soldeck-operator was removed (3 roles).');
    const post = calls.find(call => call.method === 'POST');
    expect(post?.url).toBe('/api/cloud-targets/target-1/legacy-operator/remove');
    expect(post?.body).toEqual({ confirm: true });
  });

  it('stays when the account is deleted but its old access is still listed on a shared bucket', async () => {
    const leftover = {
      ...legacy, exists: false, projectRoles: [],
      stateBuckets: [{ name: 'old-shared-tfstate', roles: [{ role: 'roles/storage.objectAdmin', deleted: true }] }],
      removalCommands: ["gcloud storage buckets remove-iam-policy-binding gs://old-shared-tfstate --member='deleted:serviceAccount:x?uid=1' --role=roles/storage.objectAdmin"],
    };
    const removed = vi.fn(() => Response.json({
      project: { projectId: PROJECT },
      removal: { projectId: PROJECT, email: legacy.email, projectRolesRemoved: [], bucketRolesRemoved: [{ bucket: 'old-shared-tfstate', roles: ['roles/storage.objectAdmin'] }], deleted: false },
    }));
    // The account cannot change the project's access, but nothing on the project needs changing.
    stubFetch({ access: readOnly, legacyOperator: leftover, onRemove: removed });
    renderCard();
    const note = await screen.findByTestId('legacy-operator-note');
    expect(note.textContent).toContain('The service account soldeck-operator from an older version of Soldeck was deleted, but Google still lists its old access. It gives nobody access. You can remove it:');
    expect(note.textContent).toContain('gs://old-shared-tfstate');
    const button = within(note).getByRole('button', { name: 'Remove it for me' });
    expect(button.hasAttribute('disabled')).toBe(false);
    fireEvent.click(button);

    expect(await screen.findByRole('heading', { name: 'Remove the old access?' })).toBeTruthy();
    const items = within(await screen.findByTestId('legacy-operator-removal-list')).getAllByRole('listitem').map(item => item.textContent);
    expect(items).toEqual(['Its role roles/storage.objectAdmin on the bucket old-shared-tfstate (left from the deleted account)']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    expect((await screen.findByTestId('legacy-operator-removed')).textContent)
      .toBe('The old access of soldeck-operator was removed (1 role). The account itself was already gone.');
  });

  it('turns "Remove it for me" off when the account cannot change the project\'s access', async () => {
    stubFetch({ access: readOnly, legacyOperator: legacy });
    renderCard();
    const button = within(await screen.findByTestId('legacy-operator-note')).getByRole('button', { name: 'Remove it for me' });
    expect(button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true').toBe(true);
  });
});
