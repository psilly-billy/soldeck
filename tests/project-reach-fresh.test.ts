/**
 * When a stored answer about a project's reach is reused (packages/db/src/project-reach.ts reachIsFresh):
 * `checked_at` is written with the database's clock and judged with this process's, so an answer stamped a few
 * milliseconds "in the future" is still fresh; one far in the future, or older than the TTL, is not.
 */
import { expect, test } from 'vitest';
import { PROJECT_REACH_TTL_MS, REACH_CLOCK_SLACK_MS, reachIsFresh } from '../packages/db/src/project-reach';

const now = Date.parse('2026-12-17T12:00:00.000Z');
const at = (offsetMs: number) => ({ reachable: true, checked_at: new Date(now - offsetMs) });

test('a row the database stamped a moment ahead of this clock is fresh', () => {
  expect(reachIsFresh(at(-2), now)).toBe(true);
  expect(reachIsFresh(at(0), now)).toBe(true);
  expect(reachIsFresh(at(-(REACH_CLOCK_SLACK_MS - 1)), now)).toBe(true);
});

test('far in the future, older than the TTL, never checked or without an answer: not fresh', () => {
  expect(reachIsFresh(at(-REACH_CLOCK_SLACK_MS), now)).toBe(false);
  expect(reachIsFresh(at(PROJECT_REACH_TTL_MS - 1), now)).toBe(true);
  expect(reachIsFresh(at(PROJECT_REACH_TTL_MS), now)).toBe(false);
  expect(reachIsFresh({ reachable: true, checked_at: null }, now)).toBe(false);
  expect(reachIsFresh({ reachable: null, checked_at: new Date(now) }, now)).toBe(false);
});
