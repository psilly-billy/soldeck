// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackupStatus } from '../apps/web/src/components/backup-status';
import { backupStatusReport } from '../scripts/soldeck/backup-policy';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const now = new Date(2026, 11, 10, 12);
const newest = (hoursOld: number) => ({
  name: 'soldeck-soldeck-20261210-070000-daily.dump', kind: 'daily' as const,
  takenAt: new Date(now.getTime() - hoursOld * 3_600_000), size: 2_400_000,
});

function serve(report: unknown) {
  const fetch = vi.fn(async () => Response.json(report));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('BackupStatus (Status page)', () => {
  it('shows the newest backup\'s file, age and kind from /api/backup-status', async () => {
    const fetch = serve(backupStatusReport({ enabled: true, newest: newest(5), lastAttempt: null, now }));
    render(<BackupStatus />);
    expect(await screen.findByText('Up to date')).toBeTruthy();
    expect(screen.getByText('backups/soldeck-soldeck-20261210-070000-daily.dump')).toBeTruthy();
    expect(screen.getByLabelText('Database backups').textContent).toContain('5 hours ago (daily automatic backup)');
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toContain('/api/backup-status');
  });

  it('warns about a failed automatic backup with its reason, and about an old backup', async () => {
    serve(backupStatusReport({
      enabled: true, newest: newest(80), now,
      lastAttempt: { kind: 'daily', at: new Date(now.getTime() - 3_600_000).toISOString(), ok: false, reason: 'pg_dump was not found.' },
    }));
    render(<BackupStatus />);
    expect(await screen.findByText('Needs attention')).toBeTruthy();
    const text = screen.getByLabelText('Database backups').textContent ?? '';
    expect(text).toContain('The last automatic daily backup failed (1 hour ago): pg_dump was not found.');
    expect(text).toContain('The newest backup is 3 days old.');
  });

  it('names backups of an earlier database as a plain note, and stays up to date', async () => {
    serve(backupStatusReport({
      enabled: true, newest: newest(5), lastAttempt: null, now, otherInstalls: [{ install: 'aaaaaaaa', count: 2, newestAt: new Date(2026, 11, 1, 3) }],
    }));
    render(<BackupStatus />);
    expect(await screen.findByText('Up to date')).toBeTruthy();
    expect(screen.getByText(/^backups\/ also holds 2 backups of an earlier database with the same name \(install aaaaaaaa\)/)).toBeTruthy();
    // No warning box (its title is "Backups").
    expect(screen.queryByText('Backups')).toBeNull();
    expect(screen.getByLabelText('Database backups').textContent).not.toContain('Needs attention');
  });

  it('says when automatic backups are off', async () => {
    serve(backupStatusReport({ enabled: false, newest: null, lastAttempt: null, now }));
    render(<BackupStatus />);
    expect(await screen.findByText('Automatic backups off')).toBeTruthy();
    expect(screen.getByLabelText('Database backups').textContent).toContain('SOLDECK_AUTO_BACKUP=off');
  });
});
