import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Code, tests, scripts, infrastructure and docs say why something is the way it is, not when it was
 * changed or which review found it. The names of internal work rounds and review finding numbers
 * mean nothing to a reader of the repository, so none may appear anywhere in it.
 *
 * The rule: no "round" followed by a number (any case, with a space or a hyphen between them), no
 * "eval-" followed by a number, no gap code in capitals ("GAP-4"; Tailwind's lower-case `gap-4` is
 * a spacing class), and no review finding code (a letter F, H, M, N, P, S or X and one or two
 * digits) used as a label: followed by a colon at the start of a comment or a test name ("// M7: ..."),
 * or two or more of them listed in brackets ("(N16, N17)"). Ordinary text that looks like a code is
 * left alone: a latency percentile "(P95)", a chip "(M1)", "N2 machines" or "P1 of the plan".
 * The exceptions are CHANGELOG.md, whose history lines record what a release changed, and this file,
 * whose examples show what is looked for.
 */

const thisFile = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(thisFile), '..');

const SKIPPED_DIRECTORIES = new Set([
  '.git', 'node_modules', '.next', '.local', '.scratch', 'backups', 'coverage', 'dist', '.terraform',
]);
const SKIPPED_FILES = new Set(['CHANGELOG.md', 'pnpm-lock.yaml']);
const TEXT_FILE = /\.(?:[cm]?[jt]sx?|json|ya?ml|md|sql|hcl|tf|tftest\.hcl|ps1|sh|css|html|txt)$/i;

const CODE = '[FHMNPSX]\\d{1,2}';
const RULES: Array<{ name: string; pattern: RegExp }> = [
  { name: 'a round number', pattern: /\bround[ \t-]+\d+/i },
  { name: 'an evaluation number', pattern: /\beval-\d+/i },
  { name: 'a gap code', pattern: /\bGAP-\d+/ },
  { name: 'a finding code at the start of a comment or test name', pattern: new RegExp(`(?://|/?\\*|#|\\b(?:test|it|describe)\\(\\s*['"\`])\\s*(?:\\d+\\.\\s*)?${CODE}(?:/${CODE})*:`) },
  { name: 'finding codes listed in brackets', pattern: new RegExp(`\\(${CODE}(?:, ?${CODE})+\\)`) },
];

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : filesUnder(full);
    return entry.isFile() && TEXT_FILE.test(entry.name) && !SKIPPED_FILES.has(entry.name) ? [full] : [];
  });
}

/**
 * The repository's own files: tracked ones and new ones git does not ignore. Other tests write
 * temporary folders under tests/ while this one runs, so walking the folder on disk would race with
 * them. Without git (a source archive) it falls back to the walk.
 */
function repositoryFiles(directory: string): string[] {
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: directory, encoding: 'utf8' });
  if (listed.status !== 0 || typeof listed.stdout !== 'string') return filesUnder(directory);
  return listed.stdout.split('\0').filter(Boolean)
    .filter(relative => !relative.split('/').some(part => SKIPPED_DIRECTORIES.has(part)))
    .filter(relative => TEXT_FILE.test(path.basename(relative)) && !SKIPPED_FILES.has(path.basename(relative)))
    .map(relative => path.join(directory, relative))
    .filter(full => existsSync(full));
}

/** A file's text, or nothing when another test removed its temporary file after git listed it. */
function textOf(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export function internalNamesIn(text: string): Array<{ line: number; rule: string; text: string }> {
  const found: Array<{ line: number; rule: string; text: string }> = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const rule of RULES) {
      if (rule.pattern.test(line)) found.push({ line: index + 1, rule: rule.name, text: line.trim() });
    }
  });
  return found;
}

describe('no internal round names or review finding numbers in the repository', () => {
  it('finds each kind of name, and leaves ordinary words and identifiers alone', () => {
    expect(internalNamesIn(['// Fixed in Round 17.', ' * (round-13 rule)'].join('\n'))).toHaveLength(2);
    expect(internalNamesIn('# eval-4 found this')).toHaveLength(1);
    expect(internalNamesIn("test('H4: accepts', () => {})")).toHaveLength(1);
    expect(internalNamesIn('  // 5. M7: requires the confirmation')).toHaveLength(1);
    expect(internalNamesIn("it('keeps the name (N14, N15)', () => {})")).toHaveLength(1);
    expect(internalNamesIn('// H2/H3: both checked')).toHaveLength(1);
    expect(internalNamesIn("describe('GAP-4: empty grouping', () => {})")).toHaveLength(1);
    expect(internalNamesIn(' * - GAP-12: conflict responses')).toHaveLength(1);
    expect(internalNamesIn("test('S3: names the program', () => {})")).toHaveLength(1);
    expect(internalNamesIn('// X1: passes the install')).toHaveLength(1);
    expect(internalNamesIn([
      'const value = round2(total);',
      '// Prices rounded to 2 decimals; a round trip to Google.',
      ' * Enterprise Plus edition, N2 machine series.',
      "const fakeId = 'M7';",
      'Requests answer within a second (P95), and within three (P99).',
      'Built on a laptop with an Apple chip (M1).',
      '// N2 machines are the default for Cloud SQL.',
      '# P1 of the plan: the network.',
      "test('F1 key opens help', () => {})",
      '<div className="flex gap-4">',
    ].join('\n'))).toEqual([]);
  });

  it('has none in any file', () => {
    const offenders = repositoryFiles(root).filter(file => file !== thisFile).flatMap(file => internalNamesIn(textOf(file))
      .map(found => `${path.relative(root, file).split(path.sep).join('/')}:${found.line} (${found.rule}): ${found.text}`));
    expect(offenders).toEqual([]);
  });
});
