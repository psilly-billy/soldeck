import type { ImageCleanupGoogle } from '../image-cleanup-api';

/** Fake cloud mode: a project without an image repository yet. */
export const fakeImageCleanupGoogle: ImageCleanupGoogle = {
  async preview(location, settings) {
    return {
      repositoryExists: false, repository: 'soldeck', projectId: location.projectId, region: location.region,
      current: null, settings, plan: null, revisions: null, dryRunAfterApply: settings.dryRun, dryRunKept: false, problems: [], skippedRegions: [], previewToken: 'fake',
    };
  },
};
