import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DATABASE_TEST_TIME_MS, WAIT_TIME_MS } from './wait-time';
import { findCalls, findTests, findWaits, milliseconds, testLimit, waitLimit, type Call } from './wait-time-scan';

// Database tests wait for background work with one generous limit (tests/wait-time.ts): a short literal
// limit failed on the slow Windows CI runner. This keeps every wait in a database test file at
// WAIT_TIME_MS or longer, and every test or hook that waits longer than its waits.

const CONSTANTS = { WAIT_TIME_MS, DATABASE_TEST_TIME_MS };
// Written in two parts so this file is not itself put in the browser-like (ui) group.
const UI_MARK = ['@vitest-environment', 'jsdom'].join(' ');

/** Test files in the database group: the same rule as vitest.config.ts (they import the harness or the test database). */
function databaseTestFiles(dir = 'tests', out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (path !== join('tests', 'smoke') && path !== join('tests', 'browser')) databaseTestFiles(path, out);
    } else if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(name)) {
      const source = readFileSync(path, 'utf8');
      if (!source.includes(UI_MARK) && /from '\.\/(harness|test-database)'/.test(source)) out.push(path);
    }
  }
  return out;
}

/** The limit a `describe(…, { timeout }, …)` gives the tests in it. */
function describeLimit(call: Call): number | null {
  for (const arg of call.args) {
    const match = /^\s*\{[^{}]*\btimeout\s*:\s*([\w.]+)[^{}]*\}\s*$/.exec(arg.text);
    if (match) return milliseconds(match[1]!, CONSTANTS);
  }
  return null;
}

/** What is wrong with the waits and time limits of one test file's source. */
function problems(file: string, source: string): string[] {
  const found: string[] = [];
  const line = (at: number) => `${file}:${source.slice(0, at).split('\n').length}`;
  const tests = findTests(source);
  const describes = findCalls(source, ['describe', 'describe.each', 'describe.only', 'describe.skip']);
  for (const call of [...tests, ...describes]) {
    const limit = call.name.startsWith('describe') ? describeLimit(call) : (() => {
      const text = testLimit(call);
      return text === null ? null : milliseconds(text, CONSTANTS);
    })();
    if (limit !== null && limit <= WAIT_TIME_MS) found.push(`${line(call.start)}: ${call.name} limit ${limit} ms is not longer than one wait`);
  }
  for (const wait of findWaits(source)) {
    const limit = waitLimit(wait);
    if (limit === null) {
      found.push(`${line(wait.start)}: ${wait.name} without a timeout (the default is 1 second); pass { timeout: WAIT_TIME_MS }`);
      continue;
    }
    const ms = milliseconds(limit, CONSTANTS);
    if (ms === null) {
      found.push(`${line(wait.start)}: ${wait.name} timeout ${limit} is not WAIT_TIME_MS or a number`);
      continue;
    }
    if (ms < WAIT_TIME_MS) found.push(`${line(wait.start)}: ${wait.name} timeout ${limit} is shorter than WAIT_TIME_MS`);
    // The test (or hook) it is in, and the describe around that, must allow more than the wait.
    const around = (calls: Call[]) => calls.filter(call => call.start < wait.start && wait.end <= call.end)
      .sort((a, b) => b.start - a.start)[0];
    const test = around(tests);
    const explicit = test ? testLimit(test) : null;
    const describeAround = describes.filter(call => call.start < wait.start && wait.end <= call.end)
      .map(describeLimit).find(limit => limit !== null) ?? null;
    const testMs = explicit !== null ? milliseconds(explicit, CONSTANTS) : describeAround ?? DATABASE_TEST_TIME_MS;
    if (testMs !== null && testMs <= ms) found.push(`${line(wait.start)}: ${wait.name} waits ${ms} ms in a test allowed ${testMs} ms`);
  }
  return found;
}

describe('database tests wait with one generous limit', () => {
  it('the group allows each test more than one full wait', () => {
    expect(WAIT_TIME_MS).toBeGreaterThanOrEqual(30_000);
    expect(DATABASE_TEST_TIME_MS).toBeGreaterThan(WAIT_TIME_MS);
    expect(readFileSync('vitest.config.ts', 'utf8')).toMatch(/DATABASE_TEST_TIMEOUT_MS = DATABASE_TEST_TIME_MS;/);
  });

  it('every wait in every database test file uses WAIT_TIME_MS or longer, inside a test allowed longer still', () => {
    const files = databaseTestFiles();
    expect(files.length).toBeGreaterThan(50);
    let waits = 0;
    const found: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      waits += findWaits(source).length;
      found.push(...problems(file, source));
    }
    expect(waits).toBeGreaterThan(100);
    expect(found).toEqual([]);
  }, 60_000); // Reads and parses every database test file: slow while the rest of the suite runs.

  it('the check catches a short literal, a missing timeout and a test limit shorter than its wait', () => {
    const source = [
      "test('a', async () => {",
      "  await vi.waitFor(() => expect(1).toBe(1), { timeout: 5000 });",
      "  await expect.poll(async () => 'x' /* ) */).toBe('x');",
      "  const pattern = /\\(/;",
      "  await vi.waitFor(() => { expect(pattern).toBeTruthy(); }, { interval: 100, timeout: WAIT_TIME_MS });",
      '}, 20_000);',
      "describe('b', { timeout: 10_000 }, () => {});",
    ].join('\n');
    const found = problems('sample.test.ts', source);
    expect(found).toEqual([
      'sample.test.ts:1: test limit 20000 ms is not longer than one wait',
      'sample.test.ts:7: describe limit 10000 ms is not longer than one wait',
      'sample.test.ts:2: vi.waitFor timeout 5000 is shorter than WAIT_TIME_MS',
      'sample.test.ts:3: expect.poll without a timeout (the default is 1 second); pass { timeout: WAIT_TIME_MS }',
      'sample.test.ts:5: vi.waitFor waits 30000 ms in a test allowed 20000 ms',
    ]);
  });
});
