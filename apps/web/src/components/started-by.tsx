'use client';

import { createContext, useContext } from 'react';
// Leaf module: the `@soldeck/core` barrel pulls in node:crypto.
import { startedByDescription, startedByLabel, type StartedBy } from '../../../../packages/core/src/started-by';
import { maskGitHubRepository, Sensitive, useSensitivePreferences } from './sensitive';

/** The signed-in actor, so your own work reads "Started by you". Set by the app shell. */
export const ViewerContext = createContext<string | null>(null);

function maskedDescription(startedBy: StartedBy, hideSensitive: boolean): string | undefined {
  const raw = startedByDescription(startedBy);
  if (!raw) return undefined;
  if (!hideSensitive) return raw;
  if ('repository' in startedBy && startedBy.repository) {
    return raw.replace(startedBy.repository, maskGitHubRepository(startedBy.repository));
  }
  return raw;
}

/**
 * Who started an Operation, Deployment, or Activity event, in one short phrase. Renders
 * nothing when it is unknown, unless `unknown` gives a fallback.
 */
export function StartedByText({ startedBy, unknown, className, interactive = true }: {
  startedBy: StartedBy | null | undefined;
  unknown?: string;
  className?: string;
  interactive?: boolean;
}) {
  const viewer = useContext(ViewerContext);
  const { hideSensitive } = useSensitivePreferences();
  if (!startedBy) return unknown ? <span className={className} data-started-by="unknown">{unknown}</span> : null;

  const title = maskedDescription(startedBy, hideSensitive);

  if (startedBy.kind === 'operator' && startedBy.name) {
    const isViewer = Boolean(viewer && viewer.trim().toLowerCase() === startedBy.name.trim().toLowerCase());
    if (!isViewer && startedBy.name.includes('@')) {
      return (
        <span className={className} title={title} data-started-by={startedBy.kind}>
          Started by <Sensitive value={startedBy.name} what="email address" interactive={interactive} />
        </span>
      );
    }
  }

  if (startedBy.kind === 'github_push' && startedBy.login) {
    return (
      <span className={className} title={title} data-started-by={startedBy.kind}>
        GitHub push by <Sensitive value={startedBy.login} what="GitHub account" interactive={interactive} />
      </span>
    );
  }

  return (
    <span className={className} title={title} data-started-by={startedBy.kind}>
      {startedByLabel(startedBy, viewer)}
    </span>
  );
}
