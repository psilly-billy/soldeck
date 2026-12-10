import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENT_SETTINGS_SECTIONS,
  ENVIRONMENT_TAB_IDS,
  LEGACY_WORKSPACE_TABS,
  PROJECT_SETTINGS_SECTIONS,
  PROJECT_TAB_IDS,
  WORKSPACE_TAB_IDS,
  applyProjectLocation,
  applyWorkspaceLocation,
  blueprintsHref,
  canonicalProjectAliasRedirect,
  deployHref,
  githubDeployHref,
  isLegacySettingsHash,
  legacyEnvironmentHref,
  parseDeploySource,
  parseSettingsSection,
  projectHref,
  projectRedirectFromEnvQuery,
  projectTabForSettingsSection,
  resolveProjectLocation,
  resolveWorkspaceLocation,
  settingsSectionsFor,
  workspaceHref,
} from '../apps/web/src/lib/workspace-urls';

describe('resolveWorkspaceLocation & resolveProjectLocation', () => {
  it('resolves every current workspace, environment, and project tab id', () => {
    expect([...ENVIRONMENT_TAB_IDS]).toEqual(['overview', 'resources', 'deployments', 'activity', 'settings']);
    expect([...PROJECT_TAB_IDS]).toEqual(['map', 'billing', 'access', 'apis', 'settings']);
    for (const tab of WORKSPACE_TAB_IDS) {
      expect(resolveWorkspaceLocation({ tab })).toEqual({ tab });
    }
    for (const tab of PROJECT_TAB_IDS) {
      expect(resolveProjectLocation({ tab })).toEqual({ tab });
    }
    for (const tab of ['overview', 'resources', 'deployments', 'activity', 'workloads', 'data']) {
      expect(resolveProjectLocation({ tab })).toBeUndefined();
    }
  });

  it('maps every legacy tab id to its current tab and sub-state', () => {
    expect(Object.keys(LEGACY_WORKSPACE_TABS).sort()).toEqual([
      'apis', 'architecture', 'data', 'drift', 'iam', 'workloads',
    ]);
    expect(resolveWorkspaceLocation({ tab: 'workloads' })).toEqual({ tab: 'resources', kind: 'workloads' });
    expect(resolveWorkspaceLocation({ tab: 'data' })).toEqual({ tab: 'resources', kind: 'data' });
    expect(resolveWorkspaceLocation({ tab: 'architecture' })).toEqual({ tab: 'map' });
    expect(resolveWorkspaceLocation({ tab: 'drift' })).toEqual({ tab: 'map', view: 'changes' });
    expect(resolveWorkspaceLocation({ tab: 'iam' })).toEqual({ tab: 'access' });
    expect(resolveWorkspaceLocation({ tab: 'apis' })).toEqual({ tab: 'apis' });

    expect(resolveProjectLocation({ tab: 'architecture' })).toEqual({ tab: 'map' });
    expect(resolveProjectLocation({ tab: 'drift' })).toEqual({ tab: 'map', view: 'changes' });
    expect(resolveProjectLocation({ tab: 'iam' })).toEqual({ tab: 'access' });
    expect(resolveProjectLocation({ tab: 'apis' })).toEqual({ tab: 'apis' });
  });

  it('resolves sub-state parameters and drops defaults (all, diagram)', () => {
    expect(resolveWorkspaceLocation({ tab: 'resources', kind: 'database' })).toEqual({ tab: 'resources', kind: 'database' });
    expect(resolveWorkspaceLocation({ tab: 'resources', kind: 'all' })).toEqual({ tab: 'resources' });
    expect(resolveWorkspaceLocation({ tab: 'resources', kind: 'invalid' })).toEqual({ tab: 'resources' });

    expect(resolveWorkspaceLocation({ tab: 'map', view: 'list' })).toEqual({ tab: 'map', view: 'list' });
    // `view=changes` is the old name of the Outside changes view and still opens it.
    expect(resolveWorkspaceLocation({ tab: 'map', view: 'attention' })).toEqual({ tab: 'map', view: 'changes' });
    expect(resolveWorkspaceLocation({ tab: 'map', view: 'changes' })).toEqual({ tab: 'map', view: 'changes' });
    expect(resolveProjectLocation({ tab: 'map', view: 'attention' })).toEqual({ tab: 'map', view: 'changes' });
    expect(resolveWorkspaceLocation({ tab: 'map', view: 'diagram' })).toEqual({ tab: 'map' });

    expect(resolveWorkspaceLocation({ tab: 'settings', hash: '#access' })).toEqual({ tab: 'settings', section: 'access' });
    expect(resolveWorkspaceLocation({ tab: 'settings', hash: 'apis' })).toEqual({ tab: 'settings', section: 'apis' });
    expect(resolveWorkspaceLocation({ tab: 'settings', hash: '#danger' })).toEqual({ tab: 'settings', section: 'danger' });
    expect(resolveWorkspaceLocation({ tab: 'settings', hash: '#unknown' })).toEqual({ tab: 'settings' });

    expect(projectTabForSettingsSection('#access')).toBe('access');
    expect(projectTabForSettingsSection('apis')).toBe('apis');
    expect(projectTabForSettingsSection('#project')).toBe('settings');
    expect(projectTabForSettingsSection('sync')).toBe('settings');
    expect(projectTabForSettingsSection('environments')).toBe('settings');
    expect(projectTabForSettingsSection('#danger')).toBeNull();
    expect(projectTabForSettingsSection('#environment')).toBeNull();
    expect(projectTabForSettingsSection('protection')).toBeNull();
  });

  it('lets explicit kind/view override legacy defaults and returns undefined for unknown tabs', () => {
    expect(resolveWorkspaceLocation({ tab: 'workloads', kind: 'service' })).toEqual({ tab: 'resources', kind: 'service' });
    expect(resolveWorkspaceLocation({ tab: 'drift', view: 'list' })).toEqual({ tab: 'map', view: 'list' });
    expect(resolveProjectLocation({ tab: 'drift', view: 'list' })).toEqual({ tab: 'map', view: 'list' });

    expect(resolveWorkspaceLocation({})).toBeUndefined();
    expect(resolveWorkspaceLocation({ tab: '' })).toBeUndefined();
    expect(resolveWorkspaceLocation({ tab: 'nonexistent' })).toBeUndefined();
  });
});

describe('projectHref, workspaceHref, redirects, and applyLocation', () => {
  it('builds canonical Project area URLs with optional view and env', () => {
    expect(projectHref('t-1')).toBe('/projects/t-1?tab=map');
    expect(projectHref('t-1', { env: 'env-1' })).toBe('/projects/t-1?tab=map&env=env-1');
    expect(projectHref('t-1', { tab: 'map', view: 'attention', env: 'env-1' }))
      .toBe('/projects/t-1?tab=map&view=changes&env=env-1');
    expect(projectHref('t-1', { tab: 'map', view: 'diagram', env: 'env-1' }))
      .toBe('/projects/t-1?tab=map&env=env-1');
    // A5: project resources that belong to no environment have their own addressable view.
    expect(projectHref('t-1', { tab: 'map', view: 'unassigned', env: 'env-1' }))
      .toBe('/projects/t-1?tab=map&view=unassigned&env=env-1');
    expect(resolveProjectLocation({ tab: 'map', view: 'unassigned' })).toEqual({ tab: 'map', view: 'unassigned' });
    expect(projectHref('t-1', { tab: 'billing', env: 'env-1' })).toBe('/projects/t-1?tab=billing&env=env-1');
    expect(projectHref('t-1', { tab: 'access', env: 'env-1' })).toBe('/projects/t-1?tab=access&env=env-1');
    expect(projectHref('t-1', { tab: 'apis', env: 'env-1' })).toBe('/projects/t-1?tab=apis&env=env-1');
    expect(projectHref('t-1', { tab: 'settings', env: 'env-1' })).toBe('/projects/t-1?tab=settings&env=env-1');
    expect(projectHref('t-1', { tab: 'iam' })).toBe('/projects/t-1?tab=access');
    expect(projectHref('t-1', { tab: 'drift' })).toBe('/projects/t-1?tab=map&view=changes');
  });

  it('builds canonical environment URLs and routes project-level tabs to the project area via workspaceHref', () => {
    expect(workspaceHref('t-1')).toBe('/projects/t-1');
    expect(workspaceHref('t-1', 'env-1')).toBe('/projects/t-1/environments/env-1');
    expect(workspaceHref('t-1', 'env-1', { tab: 'overview' })).toBe('/projects/t-1/environments/env-1?tab=overview');
    expect(workspaceHref('t-1', 'env-1', { tab: 'resources', kind: 'service' }))
      .toBe('/projects/t-1/environments/env-1?tab=resources&kind=service');
    expect(workspaceHref('t-1', 'env-1', { tab: 'resources', kind: 'all' }))
      .toBe('/projects/t-1/environments/env-1?tab=resources');
    expect(workspaceHref('t-1', 'env-1', { tab: 'settings' }))
      .toBe('/projects/t-1/environments/env-1?tab=settings');
    expect(workspaceHref('t-1', 'env-1', { tab: 'settings', section: 'danger' }))
      .toBe('/projects/t-1/environments/env-1?tab=settings&section=danger');
    expect(workspaceHref('t-1', 'env-1', { tab: 'settings', section: 'protection' }))
      .toBe('/projects/t-1/environments/env-1?tab=settings&section=protection');

    // Project-level tabs and project-level settings sections automatically route to the Project area.
    expect(workspaceHref('t-1', 'env-1', { tab: 'map', view: 'attention' }))
      .toBe('/projects/t-1?tab=map&view=changes&env=env-1');
    expect(workspaceHref('t-1', 'env-1', { tab: 'billing' }))
      .toBe('/projects/t-1?tab=billing&env=env-1');
    expect(workspaceHref('t-1', 'env-1', { tab: 'settings', section: 'access' }))
      .toBe('/projects/t-1?tab=access&env=env-1');
    expect(workspaceHref('t-1', 'env-1', { tab: 'settings', section: 'apis' }))
      .toBe('/projects/t-1?tab=apis&env=env-1');
    expect(workspaceHref('t-1', 'env-1', { tab: 'settings', section: 'project' }))
      .toBe('/projects/t-1?tab=settings&section=project&env=env-1');
    expect(workspaceHref('t-1', 'env-1', { tab: 'settings', section: 'sync' }))
      .toBe('/projects/t-1?tab=settings&section=sync&env=env-1');
    expect(workspaceHref('t-1', null, { tab: 'settings', section: 'danger' }))
      .toBe('/projects/t-1?tab=settings&section=danger');
    expect(workspaceHref('t-1', null, { tab: 'settings' }))
      .toBe('/projects/t-1?tab=settings');

    // Legacy tab rewriting
    expect(workspaceHref('t-1', 'env-1', { tab: 'workloads' }))
      .toBe('/projects/t-1/environments/env-1?tab=resources&kind=workloads');
    expect(workspaceHref('t-1', 'env-1', { tab: 'data' }))
      .toBe('/projects/t-1/environments/env-1?tab=resources&kind=data');
    expect(workspaceHref('t-1', 'env-1', { tab: 'architecture' }))
      .toBe('/projects/t-1?tab=map&env=env-1');
    expect(workspaceHref('t-1', 'env-1', { tab: 'drift' }))
      .toBe('/projects/t-1?tab=map&view=changes&env=env-1');
    expect(workspaceHref('t-1', 'env-1', { tab: 'iam' }))
      .toBe('/projects/t-1?tab=access&env=env-1');
    expect(workspaceHref('t-1', 'env-1', { tab: 'apis' }))
      .toBe('/projects/t-1?tab=apis&env=env-1');

    expect(legacyEnvironmentHref('env-1', { tab: 'settings', section: 'access' }))
      .toBe('/environments/env-1?tab=settings&section=access');
    // No builder writes a hash any more.
    expect(workspaceHref('t-1', 'env-1', { tab: 'settings', section: 'danger' })).not.toContain('#');
    expect(projectHref('t-1', { tab: 'settings', section: 'danger' })).not.toContain('#');
  });

  it('builds server redirects for environment URLs requesting project tabs and legacy project aliases', () => {
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'map', view: 'list', foo: '1' }))
      .toBe('/projects/t-1?tab=map&view=list&env=env-1&foo=1');
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'billing' }))
      .toBe('/projects/t-1?tab=billing&env=env-1');
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'architecture' }))
      .toBe('/projects/t-1?tab=map&env=env-1');
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'drift' }))
      .toBe('/projects/t-1?tab=map&view=changes&env=env-1');
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'iam' }))
      .toBe('/projects/t-1?tab=access&env=env-1');
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'apis' }))
      .toBe('/projects/t-1?tab=apis&env=env-1');
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'settings' })).toBeNull();
    // `?section=` reaches the server, so Project-area sections redirect there directly.
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'settings', section: 'danger' })).toBeNull();
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'settings', section: 'protection' })).toBeNull();
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'settings', section: 'access', foo: '1' }))
      .toBe('/projects/t-1?tab=access&env=env-1&foo=1');
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'settings', section: 'sync' }))
      .toBe('/projects/t-1?tab=settings&section=sync&env=env-1');
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'settings', section: 'nonsense' })).toBeNull();
    expect(projectRedirectFromEnvQuery('t-1', 'env-1', { tab: 'overview' })).toBeNull();

    expect(canonicalProjectAliasRedirect('t-1', { tab: 'architecture', env: 'env-1' }))
      .toBe('/projects/t-1?tab=map&env=env-1');
    expect(canonicalProjectAliasRedirect('t-1', { tab: 'drift', env: 'env-1', extra: '2' }))
      .toBe('/projects/t-1?tab=map&view=changes&env=env-1&extra=2');
    expect(canonicalProjectAliasRedirect('t-1', { tab: 'iam', env: 'env-1' }))
      .toBe('/projects/t-1?tab=access&env=env-1');
    // An old link without an environment still lands on the right tab.
    expect(canonicalProjectAliasRedirect('t-1', { tab: 'iam' })).toBe('/projects/t-1?tab=access');
    expect(canonicalProjectAliasRedirect('t-1', { tab: 'apis' })).toBeNull();
    expect(canonicalProjectAliasRedirect('t-1', { tab: 'billing' })).toBeNull();
  });

  it('clears stale kind/view parameters when switching tabs via applyWorkspaceLocation and applyProjectLocation', () => {
    const params = new URLSearchParams('tab=resources&kind=database&extra=1');
    const hash = applyWorkspaceLocation(params, { tab: 'settings', section: 'danger' });
    expect(params.toString()).toBe('tab=settings&extra=1&section=danger');
    expect(hash).toBe('');
    // Leaving Settings drops the section; an existing section keeps its place in the query.
    applyWorkspaceLocation(params, { tab: 'overview' });
    expect(params.toString()).toBe('tab=overview&extra=1');
    const kept = new URLSearchParams('tab=settings&section=protection&env=e');
    applyProjectLocation(kept, { tab: 'settings', section: 'sync' }, 'e');
    expect(kept.toString()).toBe('tab=settings&section=sync&env=e');

    const projParams = new URLSearchParams('tab=map&view=changes&env=env-1');
    applyProjectLocation(projParams, { tab: 'billing' }, 'env-1');
    expect(projParams.toString()).toBe('tab=billing&env=env-1');
  });
});

describe('Settings sections (?tab=settings&section=…)', () => {
  it('lists each scope\'s sections in sub-navigation order', () => {
    expect([...ENVIRONMENT_SETTINGS_SECTIONS]).toEqual(['environment', 'protection', 'images', 'danger']);
    expect([...PROJECT_SETTINGS_SECTIONS]).toEqual(['project', 'sync', 'environments', 'danger']);
    expect(settingsSectionsFor('environment')).toBe(ENVIRONMENT_SETTINGS_SECTIONS);
    expect(settingsSectionsFor('project')).toBe(PROJECT_SETTINGS_SECTIONS);
  });

  it('parses ?section= first, then an old #hash, and ignores unknown values', () => {
    expect(parseSettingsSection('danger')).toBe('danger');
    expect(parseSettingsSection(null, '#access')).toBe('access');
    expect(parseSettingsSection('sync', '#danger')).toBe('sync');
    expect(parseSettingsSection('nonsense', '#danger')).toBe('danger');
    expect(parseSettingsSection('nonsense')).toBeUndefined();
    expect(parseSettingsSection(undefined, '#resource-danger-zone')).toBeUndefined();
    expect(isLegacySettingsHash('#danger')).toBe(true);
    expect(isLegacySettingsHash('#apis')).toBe(true);
    expect(isLegacySettingsHash('#detail-section-users')).toBe(false);
    expect(isLegacySettingsHash('')).toBe(false);
  });

  it('builds section URLs on both scopes', () => {
    expect(workspaceHref('t-1', 'env-1', { tab: 'settings', section: 'environment' }))
      .toBe('/projects/t-1/environments/env-1?tab=settings&section=environment');
    expect(projectHref('t-1', { tab: 'settings', section: 'environments', env: 'env-1' }))
      .toBe('/projects/t-1?tab=settings&section=environments&env=env-1');
    expect(projectHref('t-1', { tab: 'settings', section: 'danger' })).toBe('/projects/t-1?tab=settings&section=danger');
    // A section Project settings does not have opens its first section.
    expect(projectHref('t-1', { tab: 'settings', section: 'protection' })).toBe('/projects/t-1?tab=settings');
    // Sections are only written for the Settings tab.
    expect(projectHref('t-1', { tab: 'billing', section: 'danger' })).toBe('/projects/t-1?tab=billing');
  });

  it('maps the legacy environment-level hashes', () => {
    // Stay on Environment settings.
    expect(resolveWorkspaceLocation({ tab: 'settings', hash: '#environment' })).toEqual({ tab: 'settings', section: 'environment' });
    expect(resolveWorkspaceLocation({ tab: 'settings', hash: '#danger' })).toEqual({ tab: 'settings', section: 'danger' });
    // Cross-scope: the workspace routes these to the Project area.
    for (const [hash, href] of [
      ['#access', '/projects/t-1?tab=access&env=env-1'],
      ['#apis', '/projects/t-1?tab=apis&env=env-1'],
      ['#project', '/projects/t-1?tab=settings&section=project&env=env-1'],
    ] as const) {
      const location = resolveWorkspaceLocation({ tab: 'settings', hash })!;
      expect(workspaceHref('t-1', 'env-1', location)).toBe(href);
    }
    // An unknown section falls back to the first section (no section in the URL).
    expect(resolveWorkspaceLocation({ tab: 'settings', section: 'nope', hash: '#nope' })).toEqual({ tab: 'settings' });
  });

  it('maps the legacy project-level hashes', () => {
    expect(resolveProjectLocation({ tab: 'settings', hash: '#project' })).toEqual({ tab: 'settings', section: 'project' });
    expect(resolveProjectLocation({ tab: 'settings', hash: '#danger' })).toEqual({ tab: 'settings', section: 'danger' });
    // Access & setup and APIs are their own Project tabs.
    expect(resolveProjectLocation({ tab: 'settings', hash: '#access' })).toEqual({ tab: 'access' });
    expect(resolveProjectLocation({ tab: 'settings', hash: '#apis' })).toEqual({ tab: 'apis' });
    // Environment-only sections, and unknown ones, open the first Project section.
    expect(resolveProjectLocation({ tab: 'settings', hash: '#environment' })).toEqual({ tab: 'settings' });
    expect(resolveProjectLocation({ tab: 'settings', section: 'nope' })).toEqual({ tab: 'settings' });
    // ?section= wins over the hash.
    expect(resolveProjectLocation({ tab: 'settings', section: 'sync', hash: '#danger' })).toEqual({ tab: 'settings', section: 'sync' });
  });

  it('rewrites a legacy hash URL to the ?section= form', () => {
    for (const [scope, search, hash, expected] of [
      ['environment', '?tab=settings', '#danger', 'tab=settings&section=danger'],
      ['project', '?tab=settings&env=e', '#danger', 'tab=settings&env=e&section=danger'],
      ['project', '?tab=settings&env=e', '#access', 'tab=access&env=e'],
    ] as const) {
      const params = new URLSearchParams(search);
      const rest = scope === 'project'
        ? applyProjectLocation(params, resolveProjectLocation({ tab: params.get('tab'), section: params.get('section'), hash })!, 'e')
        : applyWorkspaceLocation(params, resolveWorkspaceLocation({ tab: params.get('tab'), section: params.get('section'), hash })!);
      expect(params.toString()).toBe(expected);
      expect(rest).toBe('');
    }
  });
});

describe('Deploy flow URLs', () => {
  it('builds the Deploy flow URL with an optional source', () => {
    expect(deployHref('t 1', 'env/1')).toBe('/projects/t%201/environments/env%2F1/deploy');
    expect(deployHref('t-1', 'env-1', { source: 'image' })).toBe('/projects/t-1/environments/env-1/deploy?source=image');
  });

  it('keeps the github-deploy URL the GitHub App setup return relies on', () => {
    expect(githubDeployHref('t-1', 'env-1', { query: { githubSetup: 'connected' } }))
      .toBe('/projects/t-1/environments/env-1/github-deploy?githubSetup=connected');
  });

  it('parses only known sources', () => {
    expect(parseDeploySource('github')).toBe('github');
    expect(parseDeploySource(' template ')).toBe('template');
    expect(parseDeploySource('docker')).toBeUndefined();
    expect(parseDeploySource(undefined)).toBeUndefined();
  });

  it('links Blueprints with projectId (accepting legacy targetId), environmentId, and optional from', () => {
    expect(blueprintsHref({ projectId: 't-1', environmentId: 'env-1' })).toBe('/blueprints?projectId=t-1&environmentId=env-1');
    expect(blueprintsHref({ targetId: 't-1', environmentId: 'env-1' })).toBe('/blueprints?projectId=t-1&environmentId=env-1');
    expect(blueprintsHref({ projectId: 't-1', environmentId: 'env-1', from: 'deploy' })).toBe('/blueprints?projectId=t-1&environmentId=env-1&from=deploy');
    expect(blueprintsHref({ environmentId: 'env-1' })).toBe('/blueprints');
    expect(blueprintsHref()).toBe('/blueprints');
  });
});
