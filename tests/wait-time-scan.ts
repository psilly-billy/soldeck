/**
 * Finds calls in a test file's source and their arguments, for tests/wait-time.test.ts: which waits
 * (`vi.waitFor`, `expect.poll`, `vi.waitUntil`) a database test makes, with what limit, and inside which
 * test or hook. A small scanner, not a parser: it skips strings, template literals, comments and regular
 * expressions so their brackets do not count.
 */

export interface CallArgument { text: string; start: number; end: number }
export interface Call { name: string; start: number; end: number; args: CallArgument[] }

const WAITS = ['vi.waitFor', 'expect.poll', 'vi.waitUntil'];
const TESTS = ['it', 'test', 'beforeAll', 'beforeEach', 'afterAll', 'afterEach',
  'it.each', 'test.each', 'it.only', 'test.only', 'it.skip', 'test.skip', 'it.concurrent', 'test.concurrent'];

/** Index just past the string, template, comment or regular expression that starts at `i`, or `i` when none does. */
function skip(source: string, i: number): number {
  const char = source[i];
  const next = source[i + 1];
  if (char === '/' && next === '/') {
    const end = source.indexOf('\n', i);
    return end < 0 ? source.length : end;
  }
  if (char === '/' && next === '*') {
    const end = source.indexOf('*/', i + 2);
    return end < 0 ? source.length : end + 2;
  }
  if (char === '"' || char === "'") {
    let j = i + 1;
    while (j < source.length && source[j] !== char) j += source[j] === '\\' ? 2 : 1;
    return j + 1;
  }
  if (char === '`') {
    let j = i + 1;
    while (j < source.length && source[j] !== '`') {
      if (source[j] === '\\') j += 2;
      else if (source[j] === '$' && source[j + 1] === '{') j = close(source, j + 1) + 1;
      else j += 1;
    }
    return j + 1;
  }
  if (char === '/') {
    // A regular expression starts where a value is expected.
    let k = i - 1;
    while (k >= 0 && /\s/.test(source[k]!)) k -= 1;
    const before = k < 0 ? '' : source[k]!;
    const word = /[A-Za-z_$]/.test(before) ? /[A-Za-z_$]+$/.exec(source.slice(0, k + 1))?.[0] ?? '' : '';
    if (!before || '(,=:[!&|?{};+-*%<>~^'.includes(before) || ['return', 'typeof', 'case', 'of', 'in'].includes(word)) {
      let j = i + 1;
      let inClass = false;
      while (j < source.length && source[j] !== '\n') {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        else if (source[j] === '/' && !inClass) break;
        j += 1;
      }
      j += 1;
      while (/[a-z]/.test(source[j] ?? '')) j += 1;
      return j;
    }
  }
  return i;
}

/** Index of the bracket that closes the one at `open` ( `(`, `{` or `[` ). */
function close(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length;) {
    const after = skip(source, i);
    if (after !== i) { i = after; continue; }
    const char = source[i];
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return source.length;
}

/** The top-level arguments between the brackets at `open` and `end`. */
function argumentsOf(source: string, open: number, end: number): CallArgument[] {
  const args: CallArgument[] = [];
  let start = open + 1;
  for (let i = open + 1; i < end;) {
    const after = skip(source, i);
    if (after !== i) { i = after; continue; }
    const char = source[i];
    if (char === '(' || char === '{' || char === '[') { i = close(source, i) + 1; continue; }
    if (char === ',') {
      args.push({ text: source.slice(start, i), start, end: i });
      start = i + 1;
    }
    i += 1;
  }
  const last = source.slice(start, end);
  if (last.trim()) args.push({ text: last, start, end });
  return args;
}

/** Every call of one of `names` in `source` (a name must not be part of a longer one: `vi.waitFor`, not `xvi.waitFor`). */
export function findCalls(source: string, names: readonly string[]): Call[] {
  const calls: Call[] = [];
  for (let i = 0; i < source.length;) {
    const after = skip(source, i);
    if (after !== i) { i = after; continue; }
    const name = names.find(candidate => source.startsWith(`${candidate}(`, i) && !/[\w$.]/.test(source[i - 1] ?? ''));
    if (name) {
      const open = i + name.length;
      const end = close(source, open);
      calls.push({ name, start: i, end, args: argumentsOf(source, open, end) });
      i = open + 1;
      continue;
    }
    i += 1;
  }
  return calls;
}

export const findWaits = (source: string) => findCalls(source, WAITS);
export const findTests = (source: string) => findCalls(source, TESTS);

/** The time limit a wait passes: a number, a named constant, or null for the 1-second default. */
export function waitLimit(call: Call): string | null {
  const options = call.args[1]?.text;
  const match = options ? /\btimeout\s*:\s*([\w.]+)/.exec(options) : null;
  return match ? match[1]! : null;
}

/** The explicit time limit of a test or hook: its last argument when that is a number or a constant, else null. */
export function testLimit(call: Call): string | null {
  if (call.args.length < 2) return null;
  const last = call.args[call.args.length - 1]!.text.trim();
  const options = /^\{[^{}]*\btimeout\s*:\s*([\w.]+)[^{}]*\}$/.exec(last);
  if (options) return options[1]!;
  return /^[\w.]+$/.test(last) && !/^(async|true|false|null|undefined)$/.test(last) ? last : null;
}

/** A limit as milliseconds: a numeric literal (`10_000`), or one of the named constants given. */
export function milliseconds(limit: string, constants: Readonly<Record<string, number>>): number | null {
  if (/^[\d_]+$/.test(limit)) return Number(limit.replace(/_/g, ''));
  return constants[limit] ?? null;
}
