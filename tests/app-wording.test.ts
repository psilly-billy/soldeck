import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';

/**
 * Texts the app answers with, checked across the source so a new route cannot bring an old
 * mistake back: sentences that send the user to something that does not exist, refusals that
 * describe another mistake, and files that start with a byte-order mark.
 */
const ROOT = join(import.meta.dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === '.next' ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

const APP_SOURCE = ['apps/web/src', 'apps/worker/src', 'packages/core/src', 'packages/db/src', 'packages/gcp/src'].flatMap(sourceFiles);
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

describe('what the app tells the user', () => {
  test('no answer sends the user to "the Soldeck configuration", which does not exist', () => {
    const found = APP_SOURCE.filter(path => /Soldeck configuration/i.test(read(path)));
    expect(found).toEqual([]);
  });

  test('nothing tells the user to adopt a service in order to deploy to it: an adopted service cannot be deployed to', () => {
    const found = APP_SOURCE.filter(path => /adopt[^.'`]*\bto deploy\b|deploy[^.'`]*\badopt (it|this)/i.test(read(path)));
    expect(found).toEqual([]);
  });

  test('a Secret is given its first value with "Set value", and a new one with "Rotate"', () => {
    const found = APP_SOURCE.filter(path => /use Rotate|Rotate value/.test(read(path)));
    expect(found).toEqual([]);
  });

  test('every 415 answer says what to send: a JSON body', () => {
    const wrong: string[] = [];
    for (const path of APP_SOURCE) {
      for (const [index, line] of read(path).split('\n').entries()) {
        if (!/\b415\b/.test(line)) continue;
        const texts = [...line.matchAll(/'([^']{8,})'/g)].map(match => match[1]!);
        if (!texts.length) continue;
        if (!texts.some(text => /json/i.test(text)) || texts.some(text => /service account|key upload/i.test(text))) {
          wrong.push(`${path}:${index + 1}: ${line.trim()}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('tracked text files', () => {
  test('start without a byte-order mark', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
    const marked = tracked
      // Windows PowerShell 5.1 reads a script without the mark in the local code page, so a
      // PowerShell script keeps it when it holds anything but plain ASCII.
      .filter(path => !path.endsWith('.ps1') && /\.(ts|tsx|js|mjs|cjs|json|md|css|sql|ya?ml|sh|tf|txt)$/.test(path))
      .filter(path => {
        try {
          const bytes = readFileSync(join(ROOT, path));
          return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
        } catch {
          return false; // Deleted in the working copy.
        }
      });
    expect(marked.map(path => relative('.', path))).toEqual([]);
  });
});
