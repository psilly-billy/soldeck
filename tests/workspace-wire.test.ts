/** The split of long histories into settled history and items in flight (lib/workspace-wire.ts). */
import { describe, expect, it } from 'vitest';
import { joinInFlight, SETTLED_CHANGE, splitInFlight } from '../apps/web/src/lib/workspace-wire';

const items = [
  { id: 'c', status: 'applying', output: 'step 3' },
  { id: 'b', status: 'succeeded', output: 'done' },
  { id: 'a', status: 'some_future_status', output: '' },
];

describe('splitInFlight and joinInFlight', () => {
  it('marks items in flight in the history, unknown statuses included, and joins them back in order', () => {
    const [history, inFlight] = splitInFlight(items, SETTLED_CHANGE);
    expect(history).toEqual([{ id: 'c', inFlight: true }, items[1], { id: 'a', inFlight: true }]);
    expect(inFlight.map(item => item.id)).toEqual(['c', 'a']);
    expect(joinInFlight(history, inFlight)).toEqual(items);
  });

  it('keeps the history the same while an item in flight changes', () => {
    const [before] = splitInFlight(items, SETTLED_CHANGE);
    const [after, inFlight] = splitInFlight([{ ...items[0]!, output: 'step 4' }, items[1]!, items[2]!], SETTLED_CHANGE);
    expect(after).toEqual(before);
    expect(joinInFlight(after, inFlight)?.[0]?.output).toBe('step 4');
  });

  it('answers null when an item in flight is missing', () => {
    const [history] = splitInFlight(items, SETTLED_CHANGE);
    expect(joinInFlight(history, [])).toBeNull();
  });
});
