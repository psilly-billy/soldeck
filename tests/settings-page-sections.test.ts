import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The page is a server component that reads the database, so its source is checked instead of rendering it.
const source = readFileSync(fileURLToPath(new URL('../apps/web/src/app/settings/page.tsx', import.meta.url)), 'utf8');

describe('Soldeck settings page', () => {
  it('has a jump link at the top for every section, in page order', () => {
    const links = [...source.matchAll(/\{ id: '([a-z-]+)', label: '[^']+' \}/g)].map(match => match[1]);
    const sections = [...source.matchAll(/<section id="([a-z-]+)"/g)].map(match => match[1]);
    expect(sections).toHaveLength(6);
    expect(links).toEqual(sections);
    expect(source).toContain('href={`#${id}`}');
  });
});
