// @vitest-environment jsdom
/**
 * L11: "Advanced: IAM bindings & service accounts" on the Access tab has a URL
 * (`?tab=access&section=advanced`) that survives reload and works with Back and Forward.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyProjectLocation, projectHref, resolveProjectLocation } from '../apps/web/src/lib/workspace-urls';
import { useAccessAdvancedUrl } from '../apps/web/src/components/workspace/use-access-advanced';

describe('Access tab URL', () => {
  it('reads and keeps section=advanced on the Access tab only', () => {
    const access = resolveProjectLocation({ tab: 'access', section: 'advanced' });
    expect(access).toEqual({ tab: 'access', accessSection: 'advanced' });
    const params = new URLSearchParams('tab=access&section=advanced');
    applyProjectLocation(params, access!);
    expect(params.get('section')).toBe('advanced');

    // Another tab drops it.
    const other = new URLSearchParams('tab=access&section=advanced');
    applyProjectLocation(other, { tab: 'map' });
    expect(other.get('section')).toBeNull();
    // An unknown section on the Access tab is dropped.
    expect(resolveProjectLocation({ tab: 'access', section: 'nope' })).toEqual({ tab: 'access' });
  });

  it('builds the link', () => {
    expect(projectHref('ct-1', { tab: 'access', accessSection: 'advanced' })).toBe('/projects/ct-1?tab=access&section=advanced');
  });
});

function Probe() {
  const [open, setOpen] = useAccessAdvancedUrl();
  return <button type="button" onClick={() => setOpen(!open)}>{open ? 'open' : 'closed'}</button>;
}

describe('useAccessAdvancedUrl', () => {
  beforeEach(() => window.history.replaceState(null, '', '/projects/ct-1?tab=access'));
  afterEach(cleanup);

  it('opens from the URL on load', () => {
    window.history.replaceState(null, '', '/projects/ct-1?tab=access&section=advanced');
    render(<Probe />);
    expect(screen.getByRole('button').textContent).toBe('open');
  });

  it('adds a history entry per toggle and follows Back and Forward', async () => {
    render(<Probe />);
    const button = screen.getByRole('button');
    expect(button.textContent).toBe('closed');
    const before = window.history.length;

    fireEvent.click(button);
    expect(button.textContent).toBe('open');
    expect(window.location.search).toBe('?tab=access&section=advanced');
    expect(window.history.length).toBe(before + 1);

    // Back: the URL loses the section and the panel closes.
    await act(async () => {
      window.history.replaceState(null, '', '/projects/ct-1?tab=access');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(button.textContent).toBe('closed');

    // Forward.
    await act(async () => {
      window.history.replaceState(null, '', '/projects/ct-1?tab=access&section=advanced');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(button.textContent).toBe('open');

    fireEvent.click(button);
    expect(window.location.search).toBe('?tab=access');
  });
});
