// The text of one version's section of CHANGELOG.md: the lines after its "## <version>" heading (the
// heading may go on with a date, "## 0.1.0 — 2026-12-17"), up to the next "## " heading. The release
// workflow (.github/workflows/release.yml) makes the release notes from it.
//
//   node scripts/soldeck/changelog-section.mjs <version> [CHANGELOG.md]
//
// Prints the section and exits 0; exits 1 with a sentence when there is no such section or it is empty.
// Plain JavaScript with Node's own modules only: the workflow runs it without installing anything.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The section's text, trimmed, or null when there is no "## <version>" heading. */
export function changelogSection(text, version) {
  const heading = `## ${version}`;
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex(line => line === heading || (line.startsWith(heading) && /^\s/.test(line.slice(heading.length))));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => line.startsWith('## '));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [version, file = 'CHANGELOG.md'] = process.argv.slice(2);
  if (!version) {
    console.error('Usage: node scripts/soldeck/changelog-section.mjs <version> [CHANGELOG.md]');
    process.exit(2);
  }
  const section = changelogSection(readFileSync(file, 'utf8'), version);
  if (section === null) {
    console.error(`${file} has no "## ${version}" section.`);
    process.exit(1);
  }
  if (!section) {
    console.error(`The "## ${version}" section of ${file} is empty.`);
    process.exit(1);
  }
  process.stdout.write(`${section}\n`);
}
