import type { ReactNode } from 'react';
import { InlineAlert } from '@/components/workspace/primitives';
import { GITHUB_APP_GUIDE_PATH, GITHUB_APP_GUIDE_SECTION, GITHUB_APP_NOT_SET_UP } from './github-app-setup';

/**
 * The notice shown where GitHub would be used on an install without a GitHub App, with where the
 * guide is in the Soldeck folder. `children` adds a way forward, for example "Use a container image instead".
 */
export function GitHubAppNotSetUp({ message = GITHUB_APP_NOT_SET_UP, children }: { message?: string; children?: ReactNode }) {
  return (
    <InlineAlert tone="warning" title="GitHub is not set up">
      <p data-testid="github-app-not-set-up">{message}</p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <p data-testid="github-app-guide">
          Guide: <code className="font-mono text-[13px]">{GITHUB_APP_GUIDE_PATH}</code> in the Soldeck folder, section
          “{GITHUB_APP_GUIDE_SECTION}”.
        </p>
        {children}
      </div>
    </InlineAlert>
  );
}
