// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitBranchPoll, GitDeploymentSourceSummary } from '../packages/core/src';
import { ServiceGitDeployment } from '../apps/web/src/components/services/service-git-deployment';

const baseProps = {
  url: '/api/environments/env/deployments?managedResourceId=svc',
  resourceId: 'svc',
  permissionReason: null,
  protectedName: null,
  promotionPaused: false,
  migrationJobs: [],
  trafficPercent: () => 0,
  onSaved: vi.fn(),
  onRevisions: vi.fn(),
};

function pollSource(lastBranchPoll: GitBranchPoll): GitDeploymentSourceSummary {
  return {
    authorized: true,
    config: {
      sourceType: 'git_cloud_build',
      repo: 'octocat/build',
      branch: 'main',
      buildStrategy: 'dockerfile',
      githubInstallationId: '42',
      githubRepositoryId: '51',
      automaticDeploy: true,
      pushDetection: 'poll',
    },
    lastBranchPoll,
  };
}

afterEach(() => {
  cleanup();
});

describe('ServiceGitDeployment branch-poll diagnostics', () => {
  it('renders a normalized legacy succeeded poll without error alerts', () => {
    const sha = 'a'.repeat(40);
    render(<ServiceGitDeployment {...baseProps} source={pollSource({
      checkedAt: '2026-12-02T10:00:00.000Z',
      commitSha: sha,
      attemptedAt: '2026-12-02T10:00:00.000Z',
      status: 'succeeded',
      errorCode: null,
      errorMessage: null,
      retryAt: null,
    })} />);

    expect(screen.getByText('Last branch check')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'a'.repeat(12) }).getAttribute('href')).toBe(`https://github.com/octocat/build/commit/${sha}`);
    expect(screen.queryByText(/Branch polling access denied|Branch polling rate limited|Branch polling failed/)).toBeNull();
  });

  it('renders access-denied failure when there has been no previous successful check', () => {
    render(<ServiceGitDeployment {...baseProps} source={pollSource({
      attemptedAt: '2026-12-02T10:05:00.000Z',
      status: 'failed',
      errorCode: 'access_denied',
      errorMessage: 'GitHub denied access to the selected installation, repository or branch.',
      retryAt: '2026-12-02T10:10:00.000Z',
    })} />);

    expect(screen.getByText('Branch polling access denied')).toBeTruthy();
    expect(screen.getByText('GitHub denied access to the selected installation, repository or branch.')).toBeTruthy();
    expect(screen.getByText('Last attempt')).toBeTruthy();
    expect(screen.getByText(/Next retry/)).toBeTruthy();
    expect(screen.getByText('Last successful branch check')).toBeTruthy();
    expect(screen.getByText('None yet')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /^[a-f0-9]{12}$/ })).toBeNull();
  });

  it('retains and separately labels the last successful check during a poll failure', () => {
    const sha = 'b'.repeat(40);
    render(<ServiceGitDeployment {...baseProps} source={pollSource({
      checkedAt: '2026-12-02T09:55:00.000Z',
      commitSha: sha,
      attemptedAt: '2026-12-02T10:05:00.000Z',
      status: 'failed',
      errorCode: 'poll_failed',
      errorMessage: 'Could not check the GitHub branch. Soldeck will retry automatically.',
      retryAt: '2026-12-02T10:10:00.000Z',
    })} />);

    expect(screen.getByText('Branch polling failed')).toBeTruthy();
    expect(screen.getByText('Could not check the GitHub branch. Soldeck will retry automatically.')).toBeTruthy();
    expect(screen.getByText('Last successful branch check')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'b'.repeat(12) }).getAttribute('href')).toBe(`https://github.com/octocat/build/commit/${sha}`);
  });

  it('displays rate-limit backoff and next retry while preserving last successful SHA', () => {
    const sha = 'c'.repeat(40);
    render(<ServiceGitDeployment {...baseProps} source={pollSource({
      checkedAt: '2026-12-02T09:50:00.000Z',
      commitSha: sha,
      attemptedAt: '2026-12-02T10:00:00.000Z',
      status: 'rate_limited',
      errorCode: 'rate_limited',
      errorMessage: 'GitHub rate limit reached. Branch polling will retry after the backoff window.',
      retryAt: '2026-12-02T10:15:00.000Z',
    })} />);

    expect(screen.getByText('Branch polling rate limited')).toBeTruthy();
    expect(screen.getByText('GitHub rate limit reached. Branch polling will retry after the backoff window.')).toBeTruthy();
    expect(screen.getByText('Last attempt')).toBeTruthy();
    expect(screen.getByText(/Next retry/)).toBeTruthy();
    expect(screen.getByText('Last successful branch check')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'c'.repeat(12) })).toBeTruthy();
  });
});
