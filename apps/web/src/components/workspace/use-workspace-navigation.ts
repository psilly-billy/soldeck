'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CloudTarget, Environment } from '@soldeck/core';
import { useSensitivePreferences } from '@/components/sensitive';
import { formatDocumentTitle, formatProjectTitle, formatWorkspaceTitle } from '@/lib/page-titles';
import {
  DEFAULT_ENVIRONMENT_TAB, DEFAULT_PROJECT_TAB, applyProjectLocation, applyWorkspaceLocation,
  isLegacySettingsHash, isProjectOnlyTab, isProjectTab, projectHref, projectTabForSettingsSection, resolveProjectLocation,
  resolveWorkspaceLocation, workspaceHref,
  type MapView, type ProjectTabId, type ResourceKindFilter, type SettingsSection,
  type WorkspaceLocation, type WorkspaceScope,
} from '@/lib/workspace-urls';
import type { WorkspaceTab, SettingsFocus } from './workspace-types';

/**
 * The workspace's tab and its sub-state (kind filter, map view, Settings section), mirrored to the URL,
 * plus the browser tab title. A standalone page owns its URL, so nothing is written there.
 */
export function useWorkspaceNavigation({
  target, environment, scope, contextEnvParam, standalone, initialTab, initialLocation, onNavigateExternal, onReplaceExternal,
}: {
  target: CloudTarget;
  environment: Environment;
  scope: WorkspaceScope;
  contextEnvParam: string | null;
  standalone: boolean;
  initialTab?: WorkspaceTab;
  initialLocation?: WorkspaceLocation;
  onNavigateExternal?: (href: string) => void;
  onReplaceExternal?: (href: string) => void;
}) {
  const defaultTab: WorkspaceTab = scope === 'project' ? DEFAULT_PROJECT_TAB : DEFAULT_ENVIRONMENT_TAB;
  const startLocation = useRef<WorkspaceLocation>(initialLocation ?? { tab: initialTab ?? defaultTab }).current;
  const [tab, setTabState] = useState<WorkspaceTab>(startLocation.tab);
  const [resourceKind, setResourceKindState] = useState<ResourceKindFilter>(startLocation.kind ?? 'all');
  const [mapView, setMapViewState] = useState<MapView>(startLocation.view ?? 'diagram');
  const [settingsFocus, setSettingsFocus] = useState<SettingsFocus | null>(
    startLocation.section ? { section: startLocation.section, nonce: 0 } : null,
  );
  const settingsNonce = useRef(0);
  const onNavigateExternalRef = useRef(onNavigateExternal);
  onNavigateExternalRef.current = onNavigateExternal;
  const onReplaceExternalRef = useRef(onReplaceExternal);
  onReplaceExternalRef.current = onReplaceExternal;

  /** Applies a location to state and mirrors it to the URL (`?tab=`, `?kind=`, `?view=`, `#section`). */
  const navigate = useCallback((location: WorkspaceLocation) => {
    if (!standalone && onNavigateExternalRef.current) {
      if (scope === 'environment') {
        if (isProjectOnlyTab(location.tab)) {
          onNavigateExternalRef.current(projectHref(target.id, {
            tab: location.tab,
            view: location.view,
            env: environment.id,
          }));
          return;
        }
        if (location.tab === 'settings') {
          const mappedProjectTab = projectTabForSettingsSection(location.section);
          if (mappedProjectTab) {
            onNavigateExternalRef.current(projectHref(target.id, {
              tab: mappedProjectTab,
              section: mappedProjectTab === 'settings' ? location.section : undefined,
              env: environment.id,
            }));
            return;
          }
        }
      } else if (scope === 'project' && !isProjectTab(location.tab)) {
        onNavigateExternalRef.current(workspaceHref(target.id, environment.id, location));
        return;
      }
    }
    setTabState(location.tab);
    setResourceKindState(location.tab === 'resources' ? location.kind ?? 'all' : 'all');
    setMapViewState(location.tab === 'map' ? location.view ?? 'diagram' : 'diagram');
    setSettingsFocus(location.tab === 'settings' && location.section
      ? { section: location.section, nonce: ++settingsNonce.current }
      : null);
    // A standalone page owns its URL; workspace tabs never write to it.
    if (standalone) return;
    if (typeof window === 'undefined' || !window.history?.replaceState) return;
    try {
      const url = new URL(window.location.href);
      const hash = scope === 'project' && isProjectTab(location.tab)
        ? applyProjectLocation(url.searchParams, {
            tab: location.tab as ProjectTabId,
            view: location.view,
            section: location.section,
          }, contextEnvParam)
        : applyWorkspaceLocation(url.searchParams, location);
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${hash ? `#${hash}` : ''}`);
    } catch {
      // Ignore synthetic test URLs that cannot be updated via replaceState.
    }
  }, [contextEnvParam, environment.id, scope, standalone, target.id]);
  const setTab = useCallback((next: WorkspaceTab) => navigate({ tab: next }), [navigate]);
  const setResourceKind = useCallback((kind: ResourceKindFilter) => navigate({ tab: 'resources', kind }), [navigate]);
  const setMapView = useCallback((view: MapView) => navigate({ tab: 'map', view }), [navigate]);
  const openResources = setResourceKind as (kind?: ResourceKindFilter) => void;
  const openMap = setMapView as (view?: MapView) => void;
  const openSettings = useCallback((section?: SettingsSection) => navigate({ tab: 'settings', section }), [navigate]);

  // On first load, pick up the Settings section from the URL hash (the server never sees it),
  // redirect legacy environment Settings hashes (#access, #apis, #project) to the project area,
  // and rewrite a legacy `?tab=` value to the current scheme.
  useEffect(() => {
    if (standalone) return;
    const url = new URL(window.location.href);
    if (scope === 'project') {
      const fromProject = resolveProjectLocation({
        tab: url.searchParams.get('tab'),
        view: url.searchParams.get('view'),
        section: url.searchParams.get('section'),
        hash: url.hash,
      });
      if (!fromProject) return;
      const before = `${url.search}${url.hash}`;
      const hash = applyProjectLocation(url.searchParams, fromProject, contextEnvParam);
      const after = `${url.search}${hash ? `#${hash}` : ''}`;
      if (before !== after || fromProject.section !== startLocation.section) {
        navigate(fromProject);
      }
      return;
    }
    const fromUrl = resolveWorkspaceLocation({
      tab: url.searchParams.get('tab'), kind: url.searchParams.get('kind'), view: url.searchParams.get('view'),
      section: url.searchParams.get('section'), hash: url.hash,
    });
    if (!fromUrl) return;
    if (fromUrl.tab === 'settings') {
      const mappedProjectTab = projectTabForSettingsSection(fromUrl.section);
      if (mappedProjectTab) {
        const dest = projectHref(target.id, {
          tab: mappedProjectTab, section: mappedProjectTab === 'settings' ? fromUrl.section : undefined, env: environment.id,
        });
        if (onReplaceExternalRef.current) {
          onReplaceExternalRef.current(dest);
        } else if (typeof window !== 'undefined' && window.history?.replaceState) {
          window.history.replaceState(window.history.state, '', dest);
        }
        return;
      }
    }
    const before = `${url.search}${url.hash}`;
    const hash = applyWorkspaceLocation(url.searchParams, fromUrl);
    const after = `${url.search}${hash ? `#${hash}` : ''}`;
    if (before !== after || fromUrl.section !== startLocation.section) navigate(fromUrl);
  }, [contextEnvParam, environment.id, navigate, scope, standalone, startLocation, target.id]);

  // An old Settings hash followed or typed after load (`#danger`, `#access`, …) opens the same
  // place it opens on load; `navigate` rewrites the URL to `?section=`.
  useEffect(() => {
    if (standalone || typeof window === 'undefined') return;
    const onHashChange = () => {
      const hash = window.location.hash;
      if (!isLegacySettingsHash(hash)) return;
      const location = scope === 'project'
        ? resolveProjectLocation({ tab: 'settings', hash })
        : resolveWorkspaceLocation({ tab: 'settings', hash });
      if (location) navigate(location);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [navigate, scope, standalone]);

  // Keep the browser tab title synchronized on client-side tab switches using the same formatters as server metadata.
  const { hideProjectIds } = useSensitivePreferences();
  useEffect(() => {
    if (standalone || typeof document === 'undefined') return;
    const pageTitle = scope === 'project'
      ? formatProjectTitle({
          tab: isProjectTab(tab) ? tab : DEFAULT_PROJECT_TAB,
          projectId: target.projectId,
          hideProjectId: hideProjectIds,
        })
      : formatWorkspaceTitle({
          tab,
          environmentName: environment.name,
          projectId: target.projectId,
          hideProjectId: hideProjectIds,
        });
    document.title = formatDocumentTitle(pageTitle);
  }, [environment.name, hideProjectIds, scope, standalone, tab, target.projectId]);

  return { tab, resourceKind, mapView, settingsFocus, setTab, setResourceKind, setMapView, openResources, openMap, openSettings };
}
