import { deployHref, type PageSearchParams } from '@/lib/workspace-urls';
import { renderDeployPage } from '../../../../deploy-page';
import { generateEnvironmentDeployMetadata } from '../../../../workspace-page';

export const dynamic = 'force-dynamic';
export const generateMetadata = generateEnvironmentDeployMetadata;

/** The Deploy flow of one environment: `/projects/{id}/environments/{envId}/deploy[?source=github|image|template]`. */
export default function DeployPage({ params, searchParams }: {
  params: Promise<{ id: string; envId: string }>;
  searchParams?: Promise<PageSearchParams>;
}) {
  return renderDeployPage({
    params, searchParams, defaultSource: 'github',
    canonicalHref: (projectRecordId, environmentId) => deployHref(projectRecordId, environmentId),
  });
}
