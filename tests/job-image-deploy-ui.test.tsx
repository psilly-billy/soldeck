// @vitest-environment jsdom
/**
 * Round 12, item 13: a Managed Job's image is changed from its Settings with the same stage_image
 * deployment a Service uses (the structural plan never manages a Job's image).
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { JobImageDeploy } from '../apps/web/src/components/jobs/job-image-deploy';

const image = 'us-docker.pkg.dev/p/repo/report@sha256:' + 'a'.repeat(64);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderPanel(props: Partial<Parameters<typeof JobImageDeploy>[0]> = {}) {
  const onDeployed = vi.fn();
  render(
    <JobImageDeploy
      environmentId="env-1" resourceId="job-1" jobName="report" currentImage="us-docker.pkg.dev/p/repo/report@sha256:old"
      protectedName={null} unavailableReason={null} onDeployed={onDeployed} {...props}
    />,
  );
  return { onDeployed };
}

describe('Job image deploy', () => {
  test('deploys a digest only after the digest is typed again, through stage_image', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ id: 'dep-1' }, { status: 202 }));
    vi.stubGlobal('fetch', fetch);
    const { onDeployed } = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /Deploy image/ }));
    fireEvent.change(screen.getByLabelText(/Artifact Registry image digest/), { target: { value: image.replace(/@.*/, ':latest') } });
    expect(screen.getByText(/Enter an Artifact Registry image digest/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Artifact Registry image digest/), { target: { value: image } });
    const confirm = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm deploy' });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Confirm the exact image digest/), { target: { value: image } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(onDeployed).toHaveBeenCalledTimes(1));
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('/api/environments/env-1/deployments');
    expect(JSON.parse(String(init?.body))).toEqual({ managedResourceId: 'job-1', action: 'stage_image', image, confirmationText: image });
    expect(screen.getByText('Image deployment queued')).toBeTruthy();
  });

  test('without run.jobs.update deploy is disabled with that reason, and an unprovisioned Job says why', () => {
    const denied = "Your Google account doesn't have run.jobs.update in Demo.";
    renderPanel({ unavailableReason: denied });
    const button = screen.getByRole<HTMLButtonElement>('button', { name: /Deploy image/ });
    expect(button.disabled).toBe(true);
    expect(button.title).toBe(denied);
    expect(screen.getByText(denied)).toBeTruthy();
    cleanup();
    renderPanel({ unavailableReason: 'This Job is not provisioned yet.' });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Deploy image/ }).disabled).toBe(true);
    expect(screen.getByText('This Job is not provisioned yet.')).toBeTruthy();
  });
});
