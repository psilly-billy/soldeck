// Every relative link in the documentation leads somewhere: the file exists with exactly that spelling
// (GitHub is case-sensitive, Windows and macOS are not), and a `#anchor` names a heading of the page it
// points into, by GitHub's rules for heading anchors. Every picture in docs/images/ is used by a page.
//
// Mermaid: the first line of each diagram is checked in full (a known diagram type, and for a flowchart a
// known direction), and a front matter block must be closed. That is not a parse check: a diagram with a
// broken edge still passes here. Render a changed diagram once by hand, as CONTRIBUTING.md describes
// (`npx -y @mermaid-js/mermaid-cli@11 -i diagram.mmd -o diagram.svg`); rendering in CI is too heavy.
//
// Checked: README.md, CHANGELOG.md, CLAUDE.md, CONTEXT.md, CONTRIBUTING.md, SECURITY.md, AGENTS.md, every
// page under docs/ and every README.md under infra/. Links to web addresses are not followed. A link
// inside a code block or inline code is not a link. Markdown links (with or without a title), reference
// definitions, `<a href>` and `<img src>` are read.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');
const TOP_LEVEL = ['README.md', 'CHANGELOG.md', 'CLAUDE.md', 'CONTEXT.md', 'CONTRIBUTING.md', 'SECURITY.md', 'AGENTS.md'];
const IMAGES = 'docs/images';

/** The diagram types Mermaid's first line may name (Mermaid 11, as GitHub renders it). */
const MERMAID_TYPES = [
  'flowchart', 'graph', 'sequenceDiagram', 'stateDiagram-v2', 'stateDiagram', 'classDiagram', 'classDiagram-v2', 'erDiagram', 'gantt',
  'pie', 'journey', 'gitGraph', 'mindmap', 'timeline', 'quadrantChart', 'requirementDiagram', 'C4Context',
  'C4Container', 'C4Component', 'C4Dynamic', 'C4Deployment', 'sankey-beta', 'xychart-beta', 'block-beta',
  'packet-beta', 'architecture-beta', 'kanban',
];
/** What may follow the type on the first line; anything else there is a mistake. */
const MERMAID_TAILS: Record<string, RegExp> = {
  flowchart: /^(TB|TD|BT|RL|LR)?;?$/,
  graph: /^(TB|TD|BT|RL|LR)?;?$/,
  pie: /^(showData)?\s*(title\s+.+)?$/,
  gitGraph: /^((LR|TB|BT):)?$/,
  'xychart-beta': /^(horizontal|vertical)?$/,
};

/** Markdown files under `directory` (relative to `base`), skipping dependency and tool folders. */
function markdownUnder(base: string, directory: string, only?: string): string[] {
  if (!existsSync(join(base, directory))) return [];
  return readdirSync(join(base, directory), { withFileTypes: true }).flatMap(entry => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return entry.name.startsWith('.') || entry.name === 'node_modules' ? [] : markdownUnder(base, path, only);
    return entry.name.endsWith('.md') && (!only || entry.name === only) ? [path] : [];
  });
}

function checkedFiles(): string[] {
  return [
    ...TOP_LEVEL.filter(file => existsSync(join(root, file))),
    // Archived pre-release history stays as written and may link to sections removed from live docs.
    ...markdownUnder(root, 'docs').filter(file => !file.startsWith('docs/history/')),
    ...markdownUnder(root, 'infra', 'README.md'),
  ].sort();
}

/** The page's lines with fenced code blocks blanked out, and the fenced blocks themselves. */
function splitFences(text: string): { prose: string[]; fences: { info: string; body: string[]; line: number }[] } {
  const prose: string[] = [];
  const fences: { info: string; body: string[]; line: number }[] = [];
  let open: { marker: string; info: string; body: string[]; line: number } | null = null;
  text.split(/\r?\n/).forEach((line, index) => {
    const fence = /^\s{0,3}(`{3,}|~{3,})\s*([^`\s]*)/.exec(line);
    if (open) {
      if (fence && fence[1][0] === open.marker[0] && fence[1].length >= open.marker.length && line.trim() === fence[1]) {
        fences.push({ info: open.info, body: open.body, line: open.line });
        open = null;
      } else {
        open.body.push(line);
      }
      prose.push('');
      return;
    }
    if (fence) {
      open = { marker: fence[1], info: fence[2].toLowerCase(), body: [], line: index + 1 };
      prose.push('');
      return;
    }
    prose.push(line);
  });
  return { prose, fences };
}

/** A heading's anchor as GitHub makes it: the text without formatting, lower case, punctuation dropped, spaces to hyphens. */
function githubSlug(heading: string): string {
  const text = heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[`*]/g, '')
    .trim()
    .toLowerCase();
  return text.replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
}

const anchorCache = new Map<string, Set<string>>();

/** Every anchor a Markdown file offers: its headings (repeats get -1, -2, ...) and any `<a id>` / `<a name>`. */
function anchorsOf(file: string): Set<string> {
  const cached = anchorCache.get(file);
  if (cached) return cached;
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  const { prose } = splitFences(readFileSync(file, 'utf8'));
  for (const line of prose) {
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const slug = githubSlug(heading[1]);
      const count = seen.get(slug) ?? 0;
      seen.set(slug, count + 1);
      anchors.add(count === 0 ? slug : `${slug}-${count}`);
    }
    for (const match of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) anchors.add(match[1]);
  }
  anchorCache.set(file, anchors);
  return anchors;
}

/** The link targets on one line of prose, with inline code removed first. */
function targetsOn(line: string): string[] {
  const text = line.replace(/`[^`]*`/g, '');
  const targets: string[] = [];
  // [text](target), [text](target "title"), [text](target 'title'), [text](target (title)).
  for (const match of text.matchAll(/\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g)) {
    targets.push(match[1].replace(/^<|>$/g, ''));
  }
  for (const match of text.matchAll(/<(?:a|img)\s[^>]*?\b(?:href|src)\s*=\s*["']([^"']+)["']/gi)) targets.push(match[1]);
  const definition = /^\s{0,3}\[[^\]]+\]:\s*(\S+)/.exec(text);
  if (definition) targets.push(definition[1].replace(/^<|>$/g, ''));
  return targets;
}

/**
 * Whether `path` exists with exactly this spelling of every folder and file name below `base`.
 * Outside `base` only existence is checked.
 */
function existsExactly(base: string, path: string): boolean {
  if (!existsSync(path)) return false;
  const inside = relative(base, path);
  if (!inside || inside.startsWith('..')) return true;
  let current = base;
  for (const part of inside.split(sep)) {
    if (!readdirSync(current).includes(part)) return false;
    current = join(current, part);
  }
  return true;
}

/** Broken links of one Markdown file: `base` is the repository root, `file` a path below it. */
function brokenLinks(file: string, base = root): string[] {
  const absolute = join(base, file);
  const { prose } = splitFences(readFileSync(absolute, 'utf8'));
  const problems: string[] = [];
  prose.forEach((line, index) => {
    for (const target of targetsOn(line)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) continue;
      const [pathPart, anchor] = target.split('#', 2) as [string, string | undefined];
      const where = `${file}:${index + 1} ${target}`;
      let destination = absolute;
      if (pathPart) {
        if (pathPart.startsWith('/')) {
          problems.push(`${where}: use a relative link`);
          continue;
        }
        destination = resolve(dirname(absolute), decodeURIComponent(pathPart));
        if (!existsExactly(base, destination)) {
          problems.push(`${where}: ${relative(base, destination).replace(/\\/g, '/')} does not exist`
            + (existsSync(destination) ? ' with this spelling (GitHub is case-sensitive)' : ''));
          continue;
        }
      }
      if (anchor === undefined || anchor === '') continue;
      if (!destination.endsWith('.md') || statSync(destination).isDirectory()) continue;
      if (!anchorsOf(destination).has(decodeURIComponent(anchor))) {
        problems.push(`${where}: no heading with the anchor #${anchor}`);
      }
    }
  });
  return problems;
}

function badDiagrams(file: string, base = root): string[] {
  const { fences } = splitFences(readFileSync(join(base, file), 'utf8'));
  return fences.filter(fence => fence.info === 'mermaid').flatMap(fence => {
    const lines = fence.body.map(line => line.trim());
    let index = 0;
    if (lines[index] === '---') {
      index += 1;
      while (index < lines.length && lines[index] !== '---') index += 1;
      if (index >= lines.length) return [`${file}:${fence.line} the diagram's front matter (---) is not closed`];
      index += 1;
    }
    while (index < lines.length && (lines[index] === '' || lines[index].startsWith('%%'))) index += 1;
    const first = lines[index] ?? '';
    const [type = '', ...rest] = first.split(/\s+/);
    if (!MERMAID_TYPES.includes(type)) return [`${file}:${fence.line} the diagram starts with "${first}", not a diagram type`];
    const tail = rest.join(' ');
    const allowed = MERMAID_TAILS[type] ?? /^;?$/;
    if (!allowed.test(tail)) return [`${file}:${fence.line} the first line "${first}" has "${tail}" after the diagram type`];
    if (index + 1 >= lines.length || lines.slice(index + 1).every(line => line === '' || line.startsWith('%%'))) {
      return [`${file}:${fence.line} the diagram has nothing after its type`];
    }
    return [];
  });
}

/** Pictures in docs/images/ that no checked page links to. */
function unusedImages(files: string[], base = root): string[] {
  if (!existsSync(join(base, IMAGES))) return [];
  const used = new Set(files.flatMap(file => {
    const absolute = join(base, file);
    return splitFences(readFileSync(absolute, 'utf8')).prose.flatMap(targetsOn)
      .filter(target => !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('#'))
      .map(target => relative(base, resolve(dirname(absolute), decodeURIComponent(target.split('#')[0]!))).replace(/\\/g, '/'));
  }));
  return readdirSync(join(base, IMAGES)).map(name => `${IMAGES}/${name}`).filter(path => !used.has(path)).sort();
}

describe('documentation links and diagrams', () => {
  it('finds the pages to check', () => {
    const files = checkedFiles();
    expect(files).toEqual(expect.arrayContaining(['README.md', 'CHANGELOG.md', 'CLAUDE.md', 'docs/README.md', 'infra/github-webhook/README.md']));
    expect(files.some(file => file.includes('/.') || file.includes('node_modules'))).toBe(false);
  });

  it('makes heading anchors the way GitHub does', () => {
    expect(githubSlug('Start with `pnpm doctor`')).toBe('start-with-pnpm-doctor');
    expect(githubSlug('Outside changes (drift)')).toBe('outside-changes-drift');
    expect(githubSlug('Access, APIs and cost')).toBe('access-apis-and-cost');
    expect(githubSlug('Signing in, and who can reach Soldeck')).toBe('signing-in-and-who-can-reach-soldeck');
    expect(githubSlug('Billing & cost')).toBe('billing--cost');
    expect(githubSlug('"Seen running" and the take-over')).toBe('seen-running-and-the-take-over');
    expect(githubSlug('[Link](x.md) text')).toBe('link-text');
  });

  it('fails on a missing file, a missing anchor, a wrong letter case, a bad diagram and an unused picture', () => {
    const base = mkdtempSync(join(tmpdir(), 'soldeck-docs-links-'));
    try {
      mkdirSync(join(base, 'docs', 'images'), { recursive: true });
      writeFileSync(join(base, 'docs', 'images', 'used.png'), '');
      writeFileSync(join(base, 'docs', 'images', 'unused.png'), '');
      writeFileSync(join(base, 'docs', 'other.md'), '# Other page\n\n## A section\n');
      writeFileSync(join(base, 'docs', 'page.md'), [
        '# Page',
        '',
        'Good: [other](other.md), [section](other.md#a-section) \'titled\' [t](other.md \'Other\'), [own](#page),',
        '![picture](images/used.png) and <a href="other.md#a-section">html</a>.',
        '',
        'Broken: [missing](gone.md), [no anchor](other.md#no-such-section), [case](Other.md), <img src="images/gone.png">.',
        '',
        '`[in code](gone-too.md)`',
        '',
        '```mermaid',
        'flowchart sideways',
        '  A --> B',
        '```',
        '',
        '```mermaid',
        'sequenceDiagram',
        '  A->>B: hello',
        '```',
      ].join('\n'));
      expect(brokenLinks('docs/page.md', base)).toEqual([
        'docs/page.md:6 gone.md: docs/gone.md does not exist',
        'docs/page.md:6 other.md#no-such-section: no heading with the anchor #no-such-section',
        'docs/page.md:6 Other.md: docs/Other.md does not exist'
          + (existsSync(join(base, 'docs', 'Other.md')) ? ' with this spelling (GitHub is case-sensitive)' : ''),
        'docs/page.md:6 images/gone.png: docs/images/gone.png does not exist',
      ]);
      expect(badDiagrams('docs/page.md', base)).toEqual(['docs/page.md:10 the first line "flowchart sideways" has "sideways" after the diagram type']);
      expect(unusedImages(['docs/page.md', 'docs/other.md'], base)).toEqual(['docs/images/unused.png']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it.each(checkedFiles())('%s: every relative link and anchor resolves', file => {
    expect(brokenLinks(file)).toEqual([]);
  });

  it.each(checkedFiles())('%s: every Mermaid diagram names its type first', file => {
    expect(badDiagrams(file)).toEqual([]);
  });

  it('every picture in docs/images/ is used by a page', () => {
    expect(unusedImages(checkedFiles())).toEqual([]);
  });

  it('keeps the troubleshooting headings named by Soldeck messages', () => {
    const anchors = anchorsOf(join(root, 'docs', 'troubleshooting.md'));
    expect(anchors.has(githubSlug('Database password'))).toBe(true);
    expect(anchors.has(githubSlug("OpenTofu's lock on the records is held"))).toBe(true);
  });
});
