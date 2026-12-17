// @vitest-environment jsdom
/**
 * Every link to Google's console opens as the Google account Soldeck acts as (`authuser=<email>`),
 * whichever component shows it, and the pages where the account matters most (terms, billing) say
 * which account Google should show. Without a known email the links are Google's own, unchanged.
 */
import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { InspectorBody } from '../apps/web/src/components/activity/inspector';
import { GoogleAccountNote, GoogleLink } from '../apps/web/src/components/google-account';
import { SensitiveProvider } from '../apps/web/src/components/sensitive';
import { ViewerContext } from '../apps/web/src/components/started-by';
import { ConsoleLink } from '../apps/web/src/components/workspace/primitives';
import { describeFailure } from '../apps/web/src/lib/failure-causes';
import type { InspectorView } from '../apps/web/src/lib/inspector-model';
import { GOOGLE_CLOUD_TERMS_URL } from '../packages/core/src/project-creation';

const EMAIL = 'new.user@example.com';
const AS = 'authuser=new.user%40example.com';
const NOTE = `Make sure Google shows you signed in as ${EMAIL} on that page.`;
const RUN_URL = 'https://console.cloud.google.com/run/detail/europe-west1/web/metrics?project=acme-prod';

function show(ui: ReactNode, viewer: string | null = EMAIL) {
  return render(
    <ViewerContext.Provider value={viewer}>
      <SensitiveProvider initialPreferences={{ hideSensitive: false }}>{ui}</SensitiveProvider>
    </ViewerContext.Provider>,
  );
}

function view(overrides: Partial<InspectorView>): InspectorView {
  return {
    kind: 'audit', title: 'Turn on an API', actor: null, startedBy: null, occurredAt: null, completedAt: null,
    status: { state: 'failed', label: 'Failed' } as InspectorView['status'], summary: null, failure: null, nextAction: null, links: [],
    technical: { facts: [], data: [], logs: [] }, ...overrides,
  } as InspectorView;
}

afterEach(cleanup);

describe('console links carry the signed-in account', () => {
  it('a resource\'s console button: merged with its query, no account sentence', () => {
    show(<ConsoleLink href={RUN_URL} label="Console" />);
    expect(screen.getByRole('link', { name: /Console/ }).getAttribute('href')).toBe(`${RUN_URL}&${AS}`);
    expect(screen.queryByTestId('google-account-note')).toBeNull();
  });

  it('a Google page button and the account sentence', () => {
    show(<><GoogleLink href={GOOGLE_CLOUD_TERMS_URL}>Open Google&apos;s terms page</GoogleLink><GoogleAccountNote /></>);
    expect(screen.getByRole('link', { name: /Open Google's terms page/ }).getAttribute('href')).toBe(`${GOOGLE_CLOUD_TERMS_URL}?${AS}`);
    expect(screen.getByTestId('google-account-note').textContent).toBe(NOTE);
  });

  it('Activity: the terms button of a refused API carries the account and says which account Google should show; other links stay as they are', () => {
    const message = "The terms of service 'cloud' for service(s) 'run.googleapis.com' must be accepted. Please visit the Developers Console to accept the terms of service (https://console.developers.google.com/terms/cloud).";
    const failure = { ...describeFailure(message), message };
    expect(failure.action?.href).toBe(GOOGLE_CLOUD_TERMS_URL);
    show(<InspectorBody view={view({
      failure,
      links: [{ label: 'Service in Google Cloud', href: RUN_URL, external: true }, { label: 'Project', href: '/projects/p' }],
    })} />);
    expect(screen.getByRole('link', { name: /Open Google's terms page/ }).getAttribute('href')).toBe(`${GOOGLE_CLOUD_TERMS_URL}?${AS}`);
    expect(screen.getAllByTestId('google-account-note').map(note => note.textContent)).toEqual([NOTE]);
    expect(screen.getByRole('link', { name: /Service in Google Cloud/ }).getAttribute('href')).toBe(`${RUN_URL}&${AS}`);
    expect(screen.getByRole('link', { name: /Project/ }).getAttribute('href')).toBe('/projects/p');
  });

  it('no known email: links unchanged and no sentence', () => {
    show(<><ConsoleLink href={RUN_URL} /><GoogleLink href={GOOGLE_CLOUD_TERMS_URL}>Terms</GoogleLink><GoogleAccountNote /></>, null);
    expect(screen.getByRole('link', { name: /Console/ }).getAttribute('href')).toBe(RUN_URL);
    expect(screen.getByRole('link', { name: /Terms/ }).getAttribute('href')).toBe(GOOGLE_CLOUD_TERMS_URL);
    expect(screen.queryByTestId('google-account-note')).toBeNull();
  });
});
