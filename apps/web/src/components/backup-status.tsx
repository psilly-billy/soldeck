'use client';

import { useEffect, useState } from 'react';
import { Archive } from 'lucide-react';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import { fetchWhenFree } from '@/lib/change-queue';
import type { BackupStatusReport } from '../../../../scripts/soldeck/backup-policy';

const POLL_INTERVAL_MS = 60_000;

const KIND: Record<NonNullable<BackupStatusReport['newest']>['kind'], string> = {
  manual: 'taken with pnpm backup',
  daily: 'daily automatic backup',
  'pre-migration': 'automatic backup before a schema upgrade',
};

/** "3 hours ago" */
function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'less than a minute ago';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function isReport(value: unknown): value is BackupStatusReport {
  const report = value as BackupStatusReport | null;
  return !!report && (report.status === 'ok' || report.status === 'warn') && Array.isArray(report.warnings) && typeof report.enabled === 'boolean';
}

/** The Status page's line about backups of Soldeck's own database (GET /api/backup-status). */
export function BackupStatus() {
  const [report, setReport] = useState<BackupStatusReport | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetchWhenFree('/api/backup-status', { cache: 'no-store', signal: controller.signal });
        const body: unknown = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (response.ok && isReport(body)) {
          setReport(body);
          setError('');
        } else {
          setError(`The backup status could not be read (HTTP ${response.status}).`);
        }
      } catch (err) {
        if (!controller.signal.aborted && (err as { name?: string })?.name !== 'AbortError') {
          setError('The backup status could not be read. Check that the Soldeck web service is running.');
        }
      }
    };
    void load();
    const interval = setInterval(() => void load(), POLL_INTERVAL_MS);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, []);

  return (
    <Panel className="mt-6 grid max-w-4xl gap-2 p-4" aria-label="Database backups">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-xs font-semibold text-foreground">
          <Archive size={14} aria-hidden="true" />
          Backups of Soldeck&apos;s database
        </span>
        {report && (
          <StatusPill tone={report.status === 'ok' ? 'success' : 'warning'}>
            {!report.enabled ? 'Automatic backups off' : report.status === 'ok' ? 'Up to date' : 'Needs attention'}
          </StatusPill>
        )}
      </div>
      {error && <p className="text-xs text-muted-foreground">{error}</p>}
      {report && (
        <p className="text-xs text-muted-foreground">
          {report.newest
            ? <>Newest: <span className="font-mono">{report.newest.file}</span>, {ago(report.newest.ageMs)} ({KIND[report.newest.kind]}).</>
            : 'No backup of this database yet.'}
          {report.enabled && ' Soldeck backs the database up every day while the worker runs, and before each schema upgrade.'}
        </p>
      )}
      {report?.notes?.map(note => <p key={note} className="text-xs text-muted-foreground">{note}</p>)}
      {report && report.warnings.length > 0 && (
        <InlineAlert tone="warning" title="Backups">
          <ul className="grid gap-1">
            {report.warnings.map(warning => <li key={warning}>{warning}</li>)}
          </ul>
        </InlineAlert>
      )}
    </Panel>
  );
}
