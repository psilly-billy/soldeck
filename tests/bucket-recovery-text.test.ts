import { describe, expect, test } from 'vitest';
import { bucketDeletionRecovery, retentionText } from '../apps/web/src/components/buckets/bucket-recovery';

// Google Cloud accepts any soft-delete retention in seconds between 7 and 90 days (or 0 for off).
describe('the soft-delete retention in plain units', () => {
  test('whole days and hours read as such', () => {
    expect(retentionText(604_800)).toBe('7 days');
    expect(retentionText(7_776_000)).toBe('90 days');
    expect(retentionText(86_400)).toBe('1 day');
    expect(retentionText(129_600)).toBe('1 day and 12 hours');
    expect(retentionText(7_200)).toBe('2 hours');
  });

  test('a time that is not whole is rounded to the smaller unit and says "about", never thousands of minutes', () => {
    expect(retentionText(700_000)).toBe('about 8 days and 2 hours');
    expect(retentionText(691_199)).toBe('about 8 days');
    expect(retentionText(5_430)).toBe('about 1 hour and 31 minutes');
    expect(retentionText(90)).toBe('about 2 minutes');
    expect(bucketDeletionRecovery(700_000)).toContain('for about 8 days and 2 hours and can restore them');
  });

  // A real bucket Soldeck deleted with soft delete on came back empty when restored: Soldeck deletes
  // the files first, and Cloud Storage restores them in a second step.
  test('says that a restored bucket comes back empty and its files are restored after it', () => {
    expect(bucketDeletionRecovery(604_800)).toContain('the bucket first, which comes back empty, then its files');
    expect(bucketDeletionRecovery(null)).toContain('the bucket first, which comes back empty, then its files');
    expect(bucketDeletionRecovery(0)).toBe('Soft delete is off for this bucket, so this cannot be undone.');
  });
});
