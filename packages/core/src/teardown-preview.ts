/**
 * The teardown preview as a person reads it: one line per resource they made in Soldeck, by kind and
 * name ("Delete Database orders-db"), what happens to each bucket's files in plain words, and the
 * pieces Soldeck made for those resources counted in one line ("and 6 supporting pieces: ...").
 * Never an OpenTofu address, an internal id or an engine setting. The worker's real preview and the
 * fake cloud mode's preview both come from here, so they read the same.
 */
import { bucketFilesPhrase } from './buckets';

/** First line of every teardown preview; the web app shows it as "Teardown preview for environment ...". */
export function teardownPreviewTitle(environmentName: string) {
  return `Saved destroy plan for Environment "${environmentName}"`;
}

export interface TeardownPreviewItem {
  /** "Service", "Job", "Database", "Database read replica", "Secret", "Bucket". */
  label: string;
  name: string;
  /** Buckets only: the files counted in Google Cloud when the preview was made, or null when not counted. */
  files?: { count: number; more: boolean } | null;
}

/** The order the kinds are listed in: what holds data first. */
const KIND_ORDER = ['Database', 'Database read replica', 'Bucket', 'Service', 'Job', 'Secret'];

function itemLine(item: TeardownPreviewItem): string {
  if (item.label !== 'Bucket') return `- Delete ${item.label} ${item.name}`;
  if (!item.files) return `- Delete Bucket ${item.name} and every file in it, older versions included`;
  if (item.files.count === 0 && !item.files.more) return `- Delete Bucket ${item.name} (it holds no files)`;
  return `- Delete Bucket ${item.name} and ${item.files.more ? '' : 'the '}${bucketFilesPhrase(item.files)} in it, older versions included`;
}

function plural(count: number, noun: string) {
  if (count === 1) return `1 ${noun}`;
  return `${count} ${noun.endsWith('s') ? noun : noun + 's'}`;
}

/**
 * `supporting` names each supporting piece by a plain noun ("service account", "access grant"),
 * one entry per piece; null when they are not known (the fake cloud mode), which says so generally.
 * `notes` are further lines (Cloud SQL access removed, database backups), already in plain words.
 */
export function teardownPreviewText(input: {
  environmentName: string;
  items: readonly TeardownPreviewItem[];
  supporting: readonly string[] | null;
  notes?: readonly string[];
}): string {
  const items = [...input.items].sort((a, b) =>
    (KIND_ORDER.indexOf(a.label) + 1 || KIND_ORDER.length + 1) - (KIND_ORDER.indexOf(b.label) + 1 || KIND_ORDER.length + 1)
    || a.name.localeCompare(b.name));
  const counts = new Map<string, number>();
  for (const noun of input.supporting ?? []) counts.set(noun, (counts.get(noun) ?? 0) + 1);
  const pieces = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([noun, count]) => plural(count, noun));
  const supportingCount = input.supporting?.length ?? 0;
  const supportingLine = input.supporting === null
    ? '- And the supporting pieces Soldeck made for them: service accounts, access grants and private networking'
    : supportingCount
      ? `- And ${plural(supportingCount, 'supporting piece')} Soldeck made for them: ${pieces.join(', ')}`
      : null;
  const lines = [
    teardownPreviewTitle(input.environmentName),
    items.length || supportingCount
      ? `Deletes from Google Cloud what Soldeck created in ${input.environmentName}:`
      : `Soldeck has nothing left to delete in ${input.environmentName}.`,
    ...items.map(itemLine),
    ...(supportingLine && (items.length || supportingCount) ? [supportingLine] : []),
    ...(input.notes ?? []),
    'Nothing else in the project is touched.',
  ];
  return lines.join('\n');
}
