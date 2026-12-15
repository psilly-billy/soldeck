// @vitest-environment jsdom
/**
 * Radio card pickers size their columns to their own container, not to the window: the same picker
 * sits on a full page, in half a form row and in a narrow side sheet. At 1280 px the "Who can reach
 * it" cards were 101 px wide inside a half-width column and "Authenticated" ran into the next card,
 * because `sm:grid-cols-3` looked at the window. jsdom cannot measure, so this checks the classes
 * that make the layout follow the container.
 */
import { readFileSync } from 'node:fs';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ExposureChoice } from '../apps/web/src/components/services/exposure-choice';
import {
  CHOICE_CARD_TITLE, CHOICE_CARDS_CONTAINER, CHOICE_CARDS_GRID_2, CHOICE_CARDS_GRID_3,
} from '../apps/web/src/components/choice-cards';

afterEach(cleanup);

const classes = (element: Element) => (element.getAttribute('class') ?? '').split(/\s+/);

describe('radio card pickers follow their container', () => {
  it('"Who can reach it" stacks its cards until its own container is wide enough for three', () => {
    render(<ExposureChoice value="authenticated" onChange={() => {}} />);
    const fieldset = screen.getByTestId('exposure-choice');
    expect(classes(fieldset)).toContain('@container');
    const grid = screen.getByTestId('exposure-options');
    expect(classes(grid)).toContain('@xl:grid-cols-3');
    // No column count from the window size.
    expect(classes(grid).filter(name => /^(sm|md|lg|xl):grid-cols-/.test(name))).toEqual([]);
    // A long label wraps inside its card instead of running into the next one.
    expect(classes(screen.getByText('Authenticated'))).toContain('break-words');
  });

  it('the shared classes say what they promise', () => {
    expect(CHOICE_CARDS_CONTAINER).toBe('@container');
    expect(CHOICE_CARDS_GRID_3).toMatch(/(^| )@xl:grid-cols-3( |$)/);
    expect(CHOICE_CARDS_GRID_2).toMatch(/(^| )@md:grid-cols-2( |$)/);
    expect(CHOICE_CARD_TITLE).toContain('break-words');
    // No gap in the shared classes: `cn` does not merge classes, so a picker adding its own would get two.
    expect(`${CHOICE_CARDS_GRID_2} ${CHOICE_CARDS_GRID_3}`).not.toMatch(/(^| )gap-/);
  });

  it('every card grid has exactly one gap', () => {
    render(<ExposureChoice value="authenticated" onChange={() => {}} />);
    expect(classes(screen.getByTestId('exposure-options')).filter(name => /^gap-/.test(name))).toEqual(['gap-2']);
    for (const file of ['apps/web/src/components/services/deploy-flow.tsx', 'apps/web/src/components/workspace/job-bucket-fields.tsx']) {
      const source = readFileSync(file, 'utf8');
      for (const [usage] of source.matchAll(/cn\(CHOICE_CARDS_GRID_[23][^)]*\)|className=\{CHOICE_CARDS_GRID_[23]\}/g)) {
        expect(usage.match(/gap-\d/g) ?? [], `${file}: ${usage}`).toHaveLength(1);
      }
    }
  });

  it('every radio card picker uses the shared container layout', () => {
    for (const file of [
      'apps/web/src/components/services/exposure-choice.tsx',
      'apps/web/src/components/services/deploy-flow.tsx',
      'apps/web/src/components/workspace/job-bucket-fields.tsx',
    ]) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).toMatch(/CHOICE_CARDS_CONTAINER/);
      expect(source, file).toMatch(/CHOICE_CARDS_GRID_[23]/);
    }
  });
});
