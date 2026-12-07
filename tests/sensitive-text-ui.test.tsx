// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:3000"}

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SensitiveProvider, SensitiveText } from '../apps/web/src/components/sensitive';
import { ActivityTimeline, type ActivityTimelineEvent } from '../apps/web/src/components/activity/activity-timeline';

afterEach(cleanup);

/** What a sighted user can read: everything except the invisible sizer and the blurred filler. */
function shownText(root: HTMLElement): string {
  const copy = root.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[data-sensitive-sizer], [data-sensitive-decoy]').forEach(node => node.remove());
  return copy.textContent ?? '';
}

function attributeText(root: HTMLElement): string {
  return Array.from(root.querySelectorAll('*'))
    .flatMap(element => ['title', 'aria-label', 'href'].map(name => element.getAttribute(name) ?? ''))
    .join(' ');
}

describe('SensitiveText: email addresses inside a sentence from the server', () => {
  it('hides a person\'s address whole and keeps the rest of the sentence, full stop included', () => {
    render(
      <SensitiveProvider initialPreferences={{ hideSensitive: true }}>
        <p data-testid="wrapped"><SensitiveText text="You are signed in to gcloud as ada@example.com. Continue to use Soldeck." /></p>
      </SensitiveProvider>,
    );
    const wrapped = screen.getByTestId('wrapped');
    expect(shownText(wrapped)).toBe('You are signed in to gcloud as . Continue to use Soldeck.');
    expect(attributeText(wrapped)).not.toContain('ada@example.com');

    fireEvent.click(screen.getByRole('button', { name: 'Hidden email address. Press Enter to show.' }));
    expect(shownText(wrapped)).toContain('signed in to gcloud as ada@example.com');
    expect(screen.getByRole('button', { pressed: true })).toBeTruthy();
  });

  it('hides only the project part of a service account, and every address in the sentence', () => {
    const text = 'worker@example-project.iam.gserviceaccount.com can act as 123456789012-compute@developer.gserviceaccount.com';
    render(
      <SensitiveProvider initialPreferences={{ hideSensitive: true }}>
        <p data-testid="wrapped"><SensitiveText text={text} /></p>
      </SensitiveProvider>,
    );
    const shown = shownText(screen.getByTestId('wrapped'));
    expect(shown).toBe('worker@.iam.gserviceaccount.com can act as -compute@developer.gserviceaccount.com');
    expect(shown).not.toContain('example-project');
    expect(shown).not.toContain('123456789012');
  });

  it('leaves the sentence alone when hiding is off or when it names no address', () => {
    const text = 'The role is granted to ada@example.com.';
    const { container, unmount } = render(
      <SensitiveProvider initialPreferences={{ hideSensitive: false }}><p><SensitiveText text={text} /></p></SensitiveProvider>,
    );
    expect(container.textContent).toBe(text);
    expect(container.querySelector('[data-sensitive-decoy]')).toBeNull();
    unmount();

    const plain = render(
      <SensitiveProvider initialPreferences={{ hideSensitive: true }}><p><SensitiveText text="Nothing to hide here." /></p></SensitiveProvider>,
    );
    expect(plain.container.textContent).toBe('Nothing to hide here.');
    expect(plain.container.querySelector('[data-sensitive-decoy]')).toBeNull();
  });
});

describe('Activity with "Also hide project IDs"', () => {
  function event(overrides: Partial<ActivityTimelineEvent>): ActivityTimelineEvent {
    return {
      id: 'audit:1', kind: 'audit', category: 'structural', action: 'project_created', title: 'Create project',
      subject: null, outcome: 'succeeded', statusLabel: 'Done', tone: 'success', actor: 'user:1', startedBy: null,
      occurredAt: '2026-01-02T10:00:00.000Z', startedAt: '2026-01-02T10:00:00.000Z', project: null, environment: null,
      href: null, resourceHref: null, entries: [],
      ...overrides,
    } as ActivityTimelineEvent;
  }

  const events = [
    // The subject is the project's own ID.
    event({ id: 'audit:1', subject: 'example-project', project: { cloudTargetId: 'ct-1', projectId: 'example-project', name: 'Example' } }),
    // An event without a project whose subject is that same ID (an application named after its project).
    event({ id: 'audit:2', title: 'Create application', subject: 'example-project' }),
    // Any other subject is a resource name and stays readable.
    event({ id: 'audit:3', title: 'Add database', subject: 'orders-db' }),
  ];

  function renderTimeline(hideProjectIds: boolean) {
    return render(
      <SensitiveProvider initialPreferences={{ hideSensitive: true, hideProjectIds }}>
        <ActivityTimeline
          scope="project" events={events} category="all" onCategoryChange={vi.fn()}
          raw={false} onRawChange={vi.fn()} onSelect={vi.fn()}
        />
      </SensitiveProvider>,
    );
  }

  it('hides a subject that is a project ID, in the text and in the row\'s spoken name', () => {
    const { container } = renderTimeline(true);
    expect(shownText(container)).not.toContain('example-project');
    expect(attributeText(container)).not.toContain('example-project');
    expect(shownText(container)).toContain('orders-db');
  });

  it('shows it as before when the setting is off', () => {
    const { container } = renderTimeline(false);
    expect(shownText(container)).toContain('example-project');
    expect(container.querySelector('[data-sensitive-decoy]')).toBeNull();
  });
});
