/**
 * What is true after a bucket is deleted, in one sentence for the delete dialogs. Cloud Storage
 * soft delete keeps a deleted bucket and its deleted files for the bucket's retention time, and
 * they can be restored in Google Cloud until then; with soft delete off, nothing comes back.
 * Restoring the bucket brings it back empty: Cloud Storage restores its files in a second step
 * (seen on a real bucket deleted by Soldeck, which deletes the files first).
 */

/**
 * "7 days", "8 days and 2 hours", "36 hours": the retention as people say it, in at most two
 * units. Google allows any number of seconds, so a time that is not whole is rounded to the
 * smaller unit and marked "about".
 */
export function retentionText(seconds: number): string {
  const unit = (count: number, word: string) => `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;
  const two = (size: number, word: string, smallSize: number, smallWord: string) => {
    let large = Math.floor(seconds / size);
    let small = Math.round((seconds - large * size) / smallSize);
    if (small * smallSize >= size) {
      large += 1;
      small = 0;
    }
    const exact = large * size + small * smallSize === seconds;
    return `${exact ? '' : 'about '}${unit(large, word)}${small ? ` and ${unit(small, smallWord)}` : ''}`;
  };
  if (seconds >= 86_400) return two(86_400, 'day', 3_600, 'hour');
  if (seconds >= 3_600) return two(3_600, 'hour', 60, 'minute');
  return `${seconds % 60 === 0 ? '' : 'about '}${unit(Math.max(1, Math.round(seconds / 60)), 'minute')}`;
}

/**
 * `retentionSeconds`: the bucket's soft-delete retention (0 when off), or null when Soldeck could
 * not read the bucket and so does not know.
 */
export function bucketDeletionRecovery(retentionSeconds: number | null | undefined): string {
  if (retentionSeconds === null || retentionSeconds === undefined) {
    return 'If soft delete is on for this bucket, Google Cloud keeps the bucket and its files for its retention time and can restore them until then: ' +
      'the bucket first, which comes back empty, then its files. Otherwise this cannot be undone.';
  }
  if (retentionSeconds <= 0) return 'Soft delete is off for this bucket, so this cannot be undone.';
  return `Soft delete is on: Google Cloud keeps the bucket and its files for ${retentionText(retentionSeconds)} and can restore them until then ` +
    '(in Google Cloud, not in Soldeck): the bucket first, which comes back empty, then its files. After that this cannot be undone.';
}
