// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountSettings } from '../apps/web/src/app/settings/account-settings';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Settings: Google account', () => {
  it('shows the account, where the sign-in is kept, and the account actions; no roles', () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    render(
      <AccountSettings
        account="ada@example.com"
        signedInAt={new Date(Date.now() - 60_000).toISOString()}
        credentialsPath="C:\\Users\\ada\\AppData\\Roaming\\gcloud\\application_default_credentials.json"
        credentialsSource="gcloud_file"
      />,
    );
    expect(screen.getByText('ada@example.com')).toBeTruthy();
    expect(screen.getByText(/Soldeck stores no passwords or tokens\. It uses the Google sign-in kept by gcloud on this computer/)).toBeTruthy();
    expect(screen.getByText(/application_default_credentials\.json/)).toBeTruthy();
    const actions = screen.getByTestId('account-actions');
    expect(within(actions).getByRole('button', { name: 'Sign out' })).toBeTruthy();
    // Signing out says what happens to background work.
    expect(within(actions).getByText(/Background work pauses until you sign in\s+again\. Jobs that are already running finish\./)).toBeTruthy();
    expect(within(actions).getByRole('button', { name: 'Switch account' })).toBeTruthy();
    expect(within(actions).getByRole('button', { name: 'Sign out and revoke Google access on this computer…' })).toBeTruthy();
    expect(screen.queryByText(/admin|operator|viewer|role/i)).toBeNull();
    // Rendering asks nothing.
    expect(fetch).not.toHaveBeenCalled();
  });
});
