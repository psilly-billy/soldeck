// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { DeploymentDiagnosticsPanel } from '../apps/web/src/components/workspace/deployment-diagnostics';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('loads provider output on demand and leaves the other phase idle', async () => {
  const consoleUrl = 'https://console.cloud.google.com/cloud-build/builds/example?project=sandbox-project';
  const fetch = vi.fn().mockResolvedValue(Response.json({ status: 'no_data', entries: [], consoleUrl }));
  vi.stubGlobal('fetch', fetch);
  render(<DeploymentDiagnosticsPanel deploymentId="a-deployment" />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Load Cloud Build output' }));
  expect((await screen.findByRole('link', { name: 'Open Cloud Build in Google Cloud' })).getAttribute('href')).toBe(consoleUrl);
  expect(screen.getByText(/Cloud Build may store its logs in Cloud Storage/)).toBeTruthy();
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith('/api/deployments/a-deployment/diagnostics?phase=build', expect.anything());
  expect(screen.getByRole('button', { name: 'Load Migration Job output' })).toBeTruthy();
});
