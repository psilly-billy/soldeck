'use client';

import { createContext, useContext } from 'react';
// Leaf module: the `@soldeck/core` barrel pulls in node:crypto.
import { startedByDescription, startedByLabel, type StartedBy } from '../../../../packages/core/src/started-by';

/** The signed-in actor, so your own work reads "Started by you". Set by the app shell. */
export const ViewerContext = createContext<string | null>(null);

/**
 * Who started an Operation, Deployment, or Activity event, in one short phrase. Renders
 * nothing when it is unknown, unless `unknown` gives a fallback.
 */
export function StartedByText({ startedBy, unknown, className }: {
  startedBy: StartedBy | null | undefined;
  unknown?: string;
  className?: string;
}) {
  const viewer = useContext(ViewerContext);
  if (!startedBy) return unknown ? <span className={className} data-started-by="unknown">{unknown}</span> : null;
  return (
    <span className={className} title={startedByDescription(startedBy) ?? undefined} data-started-by={startedBy.kind}>
      {startedByLabel(startedBy, viewer)}
    </span>
  );
}
