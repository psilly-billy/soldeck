// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:3000"}
/**
 * "Also hide project IDs" inside longer text: a bucket named after the project, a `gs://` address, a
 * full revision name, a Cloud Run address. Only the identifying part is hidden; the rest stays readable.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectArchitecture } from '../packages/core/src/project-architecture';
import { SensitiveProjectText, SensitiveProvider } from '../apps/web/src/components/sensitive';
import { maskProjectText, splitProjectText } from '../apps/web/src/lib/sensitive-preferences';
import { formatResourceTitle } from '../apps/web/src/lib/page-titles';
import { RecordsCopyLineView } from '../apps/web/src/components/records-copy/records-copy-line';
import { ServiceRuntimePanel } from '../apps/web/src/components/services/service-runtime-panel';
import { ProjectArchitectureMap } from '../apps/web/src/components/workspace/project-architecture-map';
import { ExternalDeleteDialog } from '../apps/web/src/components/workspace/external-delete-dialog';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';

vi.mock('../apps/web/node_modules/next/navigation.js', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
});

const PROJECT = 'acme-prod-42';

/** What a sighted user can read: everything except the invisible sizer and the blurred filler. */
function shownText(root: HTMLElement): string {
  const copy = root.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[data-sensitive-sizer], [data-sensitive-decoy]').forEach(node => node.remove());
  return copy.textContent ?? '';
}

function hidden(children: ReactNode, hideProjectIds = true) {
  return render(<SensitiveProvider initialPreferences={{ hideSensitive: true, hideProjectIds }}>{children}</SensitiveProvider>);
}

describe('splitProjectText', () => {
  it('finds the project ID and number, a number in a resource name, and the project part of run.app addresses', () => {
    const hiddenParts = (text: string, number?: string) =>
      splitProjectText(text, PROJECT, number).filter(part => part.what).map(part => `${part.what}:${part.text}`);
    expect(hiddenParts(`gs://${PROJECT}-soldeck-state/soldeck/records.json`)).toEqual([`project ID:${PROJECT}`]);
    expect(hiddenParts(`projects/${PROJECT}/locations/europe-west1/services/web/revisions/web-00002-abc`)).toEqual([`project ID:${PROJECT}`]);
    expect(hiddenParts('projects/123456789012/secrets/db-url', '123456789012')).toEqual(['project number:123456789012']);
    expect(hiddenParts('projects/987654321098/secrets/db-url')).toEqual(['project number:987654321098']);
    expect(hiddenParts('https://web-123456789012.europe-west1.run.app')).toEqual(['project number:123456789012']);
    expect(hiddenParts('https://web-k7q2m4xz3a-ew.a.run.app/health')).toEqual(['project code:k7q2m4xz3a']);
    expect(hiddenParts('reports-data-nyifv and 1234567890123 and web-00002-abc')).toEqual([]);
  });

  it('keeps every character, in order, and masks only the hidden parts for plain-text places', () => {
    const text = `Delete bucket ${PROJECT}-tfstate from ${PROJECT}?`;
    expect(splitProjectText(text, PROJECT).map(part => part.text).join('')).toBe(text);
    expect(maskProjectText(text, PROJECT)).toBe('Delete bucket ••••••••••••-tfstate from ••••••••••••?');
    expect(formatResourceTitle({ name: `${PROJECT}-tfstate`, projectId: PROJECT, hideProjectId: true })).toBe('••••••••••••-tfstate');
    expect(formatResourceTitle({ name: `${PROJECT}-tfstate`, projectId: PROJECT, hideProjectId: false })).toBe(`${PROJECT}-tfstate · ${PROJECT}`);
  });
});

describe('SensitiveProjectText', () => {
  it('hides the project parts under "Also hide project IDs", each revealed on its own click', () => {
    hidden(<p data-testid="text"><SensitiveProjectText text={`gs://${PROJECT}-soldeck-state/x`} projectId={PROJECT} /></p>);
    const text = screen.getByTestId('text');
    expect(shownText(text)).toBe('gs://-soldeck-state/x');
    fireEvent.click(screen.getByRole('button', { name: 'Hidden project ID. Press Enter to show.' }));
    expect(text.querySelector('[data-sensitive-value]')?.textContent).toBe(PROJECT);
    expect(shownText(text)).toMatch(/^gs:\/\/acme-prod-42.*-soldeck-state\/x$/);
  });

  it('shows the text as it is when the switch is off', () => {
    const { container } = hidden(<SensitiveProjectText text={`gs://${PROJECT}-soldeck-state/x`} projectId={PROJECT} />, false);
    expect(container.textContent).toBe(`gs://${PROJECT}-soldeck-state/x`);
    expect(container.querySelector('[data-sensitive]')).toBeNull();
  });
});

describe('the places that named the project with both switches on', () => {
  it('the Records copy line', () => {
    const { container } = hidden(<RecordsCopyLineView projectId={PROJECT} status={{
      state: 'saved', location: `gs://${PROJECT}-soldeck-state/soldeck/org/env/records.json`,
      writtenAt: new Date().toISOString(), problem: null, failures: 0,
    }} />);
    expect(shownText(container)).toContain('gs://-soldeck-state/soldeck/org/env/records.json');
    expect(shownText(container)).not.toContain(PROJECT);
  });

  it('full revision and resource names, and the image path, in the runtime panel', () => {
    const revision = `projects/${PROJECT}/locations/europe-west1/services/web/revisions/web-00002-abc`;
    const { container } = hidden(<ServiceRuntimePanel target={{ projectId: PROJECT }} region="europe-west1" serviceName="web" overview={{
      nativeResourceName: `projects/${PROJECT}/locations/europe-west1/services/web`,
      latestReadyRevision: revision, latestCreatedRevision: revision,
      image: `europe-west1-docker.pkg.dev/${PROJECT}/soldeck/web@sha256:${'a'.repeat(64)}`,
      authentication: { state: 'unknown', detail: '' }, conditions: [], desiredTraffic: [], effectiveTraffic: [],
    }} />);
    const shown = shownText(container);
    expect(shown).not.toContain(PROJECT);
    expect(shown).toContain('projects//locations/europe-west1/services/web/revisions/web-00002-abc');
  });

  it('bucket names on the project map', () => {
    const map: ProjectArchitecture = {
      projectId: PROJECT, discoveredAt: '2026-12-01T10:00:00Z', edges: [],
      coverage: [{ source: 'storage.buckets', status: 'complete', count: 1 }],
      nodes: [{ id: `//storage.googleapis.com/projects/_/buckets/${PROJECT}-tfstate`, name: `${PROJECT}-tfstate`, kind: 'bucket', region: 'europe-west1' }],
    };
    const { container } = hidden(<ProjectArchitectureMap architecture={map} projectId={PROJECT} ready syncing={false} />);
    expect(shownText(container)).toContain('-tfstate');
    expect(shownText(container)).not.toContain(PROJECT);
    const titles = Array.from(container.querySelectorAll('[title]'), element => element.getAttribute('title') ?? '').join(' ');
    expect(titles).not.toContain(PROJECT);
  });

  it('the delete dialog of a bucket named after the project', async () => {
    const target = { id: 'b-1', kind: 'bucket' as const, name: `${PROJECT}-tfstate`, projectId: PROJECT };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      resource: { id: 'b-1', resourceType: 'bucket', nativeName: target.name }, permission: 'x', warnings: [], blocker: null,
    })));
    hidden(<ExternalDeleteDialog target={target} onClose={() => undefined} />);
    const dialog = await screen.findByRole('dialog');
    expect(shownText(dialog)).toContain('Delete bucket -tfstate?');
    expect(shownText(dialog)).not.toContain(PROJECT);
  });
});
