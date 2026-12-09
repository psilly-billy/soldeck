// The documentation index (docs/README.md) lists every decision record in docs/adr, with the
// number its file name carries, so a new record cannot be left out of the table.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const docs = join(__dirname, '..', 'docs');

describe('docs/README.md decision records', () => {
  it('has one row for each file in docs/adr, numbered like the file', () => {
    const index = readFileSync(join(docs, 'README.md'), 'utf8');
    const files = readdirSync(join(docs, 'adr')).filter(name => /^\d{4}-.+\.md$/.test(name)).sort();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(index, file).toContain(`| [ADR ${file.slice(0, 4)}](adr/${file}) |`);
    }
    const linked = [...index.matchAll(/\]\(adr\/([^)]+)\)/g)].map(match => match[1]);
    expect(linked.filter(name => !files.includes(name))).toEqual([]);
  });
});
