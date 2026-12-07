import { githubDeployHref, type PageSearchParams } from '@/lib/workspace-urls';
import { renderDeployPage } from '../../../../deploy-page';
import { generateEnvironmentDeployMetadata } from '../../../../workspace-page';

export const dynamic = 'force-dynamic';
export const generateMetadata = generateEnvironmentDeployMetadata;

/**
 * `/projects/{id}/environments/{envId}/github-deploy`: the Deploy flow with the GitHub source
 * preselected. Kept as its own URL because the GitHub App setup returns here (through the legacy
 * `/environments/{id}/github-deploy` redirect) with `?githubSetup=`, which the form reads.
 */
export default function GitHubDeployPage({ params, searchParams }: {
  params: Promise<{ id: string; envId: string }>;
  searchParams?: Promise<PageSearchParams>;
}) {
  return renderDeployPage({ params, searchParams, defaultSource: 'github', canonicalHref: githubDeployHref });
}
