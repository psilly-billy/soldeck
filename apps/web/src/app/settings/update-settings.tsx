'use client';

import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import { RelativeTime } from '@/components/relative-time';
import { ReleaseNotes, safeHttpsUrl } from '@/components/release-notes';
import { Button } from '@/components/ui/button';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import { errorMessage, fetchJson, sendJson } from '@/lib/api';
import { formatExact, parseTimestamp } from '@/lib/time';
import type { UpdateStatus } from '../../../../../scripts/soldeck/update-check';

const UPGRADING_GUIDE_PATH = 'docs/upgrading.md';
const UPGRADING_GUIDE_URL = 'https://github.com/psilly-billy/soldeck/blob/main/docs/upgrading.md';

const CHANNEL_LABEL: Record<UpdateStatus['channel'], string> = {
  stable: 'Stable',
  prerelease: 'Prerelease',
};

function formatReleaseDate(value: string): string | null {
  const date = parseTimestamp(value);
  if (!date) return null;
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * Settings → Updates: installed version, update channel, latest release with safe release notes,
 * manual check button, and manual upgrade instructions.
 */
export function UpdateSettings() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [requestError, setRequestError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setRequestError('');
    try {
      const next = await fetchJson<UpdateStatus>('/api/update/status');
      setStatus(next);
    } catch (err) {
      setRequestError(errorMessage(err, 'Could not load update status. Try again.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function checkNow() {
    if (checking) return;
    setChecking(true);
    setRequestError('');
    try {
      const next = await sendJson<UpdateStatus>('/api/update/check', {});
      setStatus(next);
    } catch (err) {
      setRequestError(errorMessage(err, 'Could not check for updates. Try again.'));
    } finally {
      setChecking(false);
    }
  }

  const latest = status?.enabled ? status.latest : undefined;
  const releaseUrl = latest ? safeHttpsUrl(latest.url) : null;
  const publishedDate = latest ? formatReleaseDate(latest.publishedAt) : null;

  return (
    <Panel className="grid gap-4 p-4 sm:p-5" data-testid="update-settings">
      {loading && !status && (
        <p className="text-xs text-muted-foreground" role="status">Loading update status…</p>
      )}

      {status && (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
              <div className="grid gap-0.5">
                <dt className="text-xs text-muted-foreground">Installed version</dt>
                <dd className="font-mono text-sm font-medium text-foreground" data-testid="installed-version">
                  {status.current}
                </dd>
              </div>
              <div className="grid gap-0.5">
                <dt className="text-xs text-muted-foreground">Release channel</dt>
                <dd className="text-sm font-medium text-foreground" data-testid="update-channel">
                  {CHANNEL_LABEL[status.channel]}
                </dd>
              </div>
              {status.enabled && (
                <div className="grid gap-0.5">
                  <dt className="text-xs text-muted-foreground">Last checked</dt>
                  <dd className="text-xs text-foreground" data-testid="last-checked">
                    {status.checkedAt ? <RelativeTime value={status.checkedAt} /> : 'Not checked yet'}
                  </dd>
                </div>
              )}
            </dl>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={checking || !status.enabled}
              onClick={() => void checkNow()}
            >
              <RefreshCw size={13} className={checking ? 'animate-spin' : undefined} aria-hidden="true" />
              {checking ? 'Checking…' : 'Check now'}
            </Button>
          </div>

          {!status.enabled ? (
            <InlineAlert tone="info" title="Update checks are turned off">
              <p>
                <code className="font-mono">SOLDECK_UPDATE_CHECK=off</code> is set, so Soldeck does not contact GitHub to
                check for newer releases. Remove that setting from <code className="font-mono">.env</code> and restart
                Soldeck to turn checks back on.
              </p>
            </InlineAlert>
          ) : latest ? (
            <div className="grid gap-3 rounded-xl border border-primary/25 bg-primary/[0.04] p-3.5" data-testid="latest-release">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill tone="progress">Update available</StatusPill>
                  <span className="font-mono text-sm font-semibold text-foreground">{latest.version}</span>
                  {publishedDate && (
                    <time
                      dateTime={latest.publishedAt}
                      title={formatExact(latest.publishedAt)}
                      className="font-sans text-xs text-muted-foreground"
                    >
                      Released {publishedDate}
                    </time>
                  )}
                </div>
                {releaseUrl && (
                  <a
                    href={releaseUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-medium text-primary underline underline-offset-2 hover:text-primary/80"
                  >
                    View release on GitHub
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                )}
              </div>
              <ReleaseNotes notes={latest.notes} releaseUrl={latest.url} />
            </div>
          ) : (
            <p className="text-sm text-foreground" data-testid="up-to-date">
              {/* "Latest" only after a check that worked: without one, nothing is known yet. */}
              {!status.checkedAt
                ? status.error ? 'Could not check for updates yet.' : 'Not checked yet.'
                : "You're on the latest version."}
            </p>
          )}

          {status.enabled && status.throttled && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="check-throttled">
              Checked a moment ago. Soldeck asks GitHub at most once a minute.
            </p>
          )}

          {status.enabled && status.error && (
            <InlineAlert tone="warning">{status.error}</InlineAlert>
          )}

          {!status.canUpdate.ok && status.canUpdate.reason && (
            <p className="text-xs leading-relaxed text-muted-foreground" data-testid="can-update-reason">
              {status.canUpdate.reason}
            </p>
          )}
        </>
      )}

      {requestError && <InlineAlert tone="danger">{requestError}</InlineAlert>}

      <div className="grid gap-1.5 border-t border-border pt-3 text-xs leading-relaxed text-muted-foreground">
        <p>
          To update by hand, follow <code className="font-mono">{UPGRADING_GUIDE_PATH}</code> in the Soldeck folder (or{' '}
          <a
            href={UPGRADING_GUIDE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
          >
            read the upgrade guide on GitHub
          </a>
          ).
        </p>
        {status?.enabled !== false && (
          <p>
            To turn off update checks, add <code className="font-mono">SOLDECK_UPDATE_CHECK=off</code> to{' '}
            <code className="font-mono">.env</code> in the Soldeck folder and restart Soldeck.
          </p>
        )}
      </div>
    </Panel>
  );
}
