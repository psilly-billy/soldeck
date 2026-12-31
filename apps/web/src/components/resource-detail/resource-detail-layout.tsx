'use client';

/**
 * The one skeleton every resource detail page uses (Service, Job, Database, Secret, Bucket). The
 * layout enforces the contract; pages only fill the slots.
 *
 *   Breadcrumb   Projects > {project} > {environment} > {resource}
 *   Header       kind icon · name · origin badge · status (shared StatusBadge) · environment
 *                exactly one primary action · the page's one Refresh · Auto-refresh (optional)
 *                · "⋯" menu holding everything else, ending with "GCP Console" and then the
 *                destructive items
 *   Tab bar      Overview · {kind tabs from DETAIL_TAB_SPECS} · Logs & Metrics (where the kind has
 *                it) · Settings. Labels and order come from the spec, not from the page.
 *
 * Refresh re-reads everything the page shows: the page's own reads through `onRefresh`, and every
 * panel inside the tabs through `useDetailRefresh()` (a key that changes on each Refresh).
 *
 * The layout owns only structure. It never decides whether an action is allowed: callers pass
 * actions and menu items already gated by role, protection tier and lock state, with the reason
 * when they are disabled.
 */
import {
  createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState,
  type ComponentType, type ReactNode,
} from 'react';
import Link from 'next/link';
import { ArrowUpRight, LoaderCircle, MoreHorizontal, RefreshCw, type LucideProps } from 'lucide-react';
import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { cn } from 'cn';
import { Breadcrumbs } from '@/components/breadcrumbs';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { ResourceStatus } from '@/lib/status';
import type { ManageableKind as ResourceKind, ResourceOrigin } from '@/components/workspace/model';
import { RESOURCE_KINDS } from '@/components/workspace/model';
import { KindIcon, OriginBadge, StatusBadge } from '@/components/workspace/primitives';
import { workspaceHref, type ResourceKindFilter } from '@/lib/workspace-urls';
import { DetailEmptyState } from './detail-states';
import {
  DETAIL_TAB_SPECS, OBSERVABILITY_TAB, OBSERVABILITY_TAB_LABEL, OVERVIEW_TAB, OVERVIEW_TAB_LABEL, SETTINGS_TAB,
  SETTINGS_TAB_LABEL, detailTabIds, resolveDetailTab,
} from './detail-tabs';
import { SensitiveProjectText } from '@/components/sensitive';
import { useConsoleHref } from '@/components/google-account';

export {
  OBSERVABILITY_TAB, OBSERVABILITY_TAB_LABEL, OVERVIEW_TAB, SETTINGS_TAB,
} from './detail-tabs';

/** The one label of the GCP Console entry, on every kind. */
export const CONSOLE_MENU_LABEL = 'GCP Console';
export const REFRESH_LABEL = 'Refresh';

export interface ResourceDetailTab {
  /** A tab id from the kind's `DETAIL_TAB_SPECS` entry. Its label comes from there too. */
  id: string;
  /** Small count or marker shown after the label. */
  badge?: ReactNode;
  content: ReactNode;
}

/** An action in the header: the primary button or a "⋯" menu item. */
export interface ResourceDetailMenuItem {
  key: string;
  label: string;
  icon?: ComponentType<LucideProps>;
  /** Runs the action. Give either `onSelect` or `href`. */
  onSelect?: () => void;
  /** Navigates instead of running an action. */
  href?: string;
  /** Opens `href` in a new tab, with the external-link arrow. */
  external?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  /** Why the item is disabled. Shown under a menu item, and as the description of a disabled button. */
  reason?: string | null;
  /** Draws a separator above this item. */
  separatorBefore?: boolean;
}

export interface ResourceDetailPrimaryAction extends ResourceDetailMenuItem {
  /** Shows a spinner and keeps the button disabled while the action starts. */
  busy?: boolean;
  /** Accessible name when the label alone is ambiguous, for example "Back up orders-db". */
  ariaLabel?: string;
  /** Outline instead of filled, for actions that are not the main thing to do. */
  variant?: 'default' | 'outline';
}

export interface ResourceDetailAutoRefresh {
  on: boolean;
  onChange: (on: boolean) => void;
  /** How often live data is re-read while on. */
  seconds: number;
}

export interface ResourceDetailLayoutProps {
  kind: ResourceKind;
  name: string;
  origin: ResourceOrigin;
  /** Managed by Soldeck through adoption. */
  adopted?: boolean;
  /** The connected project: Soldeck record id plus GCP project ID. */
  project: { id: string; projectId: string };
  /** The resource's environment. `null` for a resource that exists only in GCP. */
  environment?: { id: string; name: string } | null;
  /**
   * For a resource with no environment: the environment the visitor came from, so the project
   * crumb leads back to that workspace's Resources tab instead of the default environment.
   */
  contextEnvironmentId?: string | null;
  /** For a resource with no environment: where the project crumb leads instead (for example Map > Not in any environment). */
  projectCrumbHref?: string | null;
  /** Replaces the origin badge (for example "Soldeck system" for Soldeck's own resources). */
  originBadge?: ReactNode;

  /** Canonical status from `lib/status.ts`; every detail header shows it through the shared StatusBadge. */
  status: ResourceStatus;
  /** Extra pills after the status, for example "Protected". */
  badges?: ReactNode;
  /** Muted facts under the name, for example region and "Observed 2 minutes ago". */
  meta?: ReactNode;
  /** The resource in the GCP Console. Always the "GCP Console" item of the "⋯" menu. */
  consoleUrl?: string | null;
  /** Exactly one primary action. Disabled with a reason when it cannot run. */
  primaryAction: ResourceDetailPrimaryAction;
  /** Re-reads everything the page shows. The only Refresh on the page. */
  onRefresh: () => void;
  /** True while the page's own reads run. */
  refreshing?: boolean;
  /** Why Refresh is unavailable, for example while the project is disconnected. */
  refreshDisabledReason?: string | null;
  /** The page's one Auto-refresh switch, next to Refresh. */
  autoRefresh?: ResourceDetailAutoRefresh;
  /** Secondary actions, shown in the "⋯" menu. Destructive items always come last. */
  menuItems?: readonly ResourceDetailMenuItem[];

  /** Banners between the header and the tab bar: disconnected, not provisioned, in-flight work. */
  notices?: ReactNode;
  /**
   * When set, replaces the content of every tab except Settings, for example while the resource
   * is not provisioned or the project is disconnected. The tab bar stays in place.
   */
  unavailable?: ReactNode;

  overview: ReactNode;
  /** Content of the kind-specific tabs. Order and labels come from `DETAIL_TAB_SPECS`. */
  tabs?: readonly ResourceDetailTab[];
  /** Logs & Metrics. Shown only when the kind's spec has it. */
  observability?: ReactNode;
  /** Settings content: configuration, ownership, links. */
  settings?: ReactNode;
  /** Destructive actions. Rendered last on the Settings tab under "Danger zone". */
  dangerZone?: ReactNode;

  /** Controlled tab. Omit to let the layout own the tab and mirror it to `?tab=`. */
  tab?: string;
  onTabChange?: (tab: string) => void;
  /** Tab to open first, from the page's `?tab=`. Old ids alias; unknown ids fall back to Overview. */
  initialTab?: string | null;

  /** Dialogs and sheets the page owns. Rendered after the tabs. */
  children?: ReactNode;
  className?: string;
}

/* ------------------------------------------------------------------ */
/* Refresh and section context                                         */
/* ------------------------------------------------------------------ */

interface DetailContextValue {
  /** Changes on every header Refresh. Panels add it to the dependencies of their reads. */
  refreshKey: number;
  /** Section of a grouped tab the URL or an old tab id asked for. */
  section: string | null;
  /** Changes on every section request, so asking twice still scrolls. */
  sectionNonce: number;
  /** Shows one section of the active tab and mirrors it to `?section=`. */
  selectSection: (section: string) => void;
}

const DetailContext = createContext<DetailContextValue | null>(null);

/** The header Refresh key. Outside a detail page it is always 0. */
export function useDetailRefresh(): { refreshKey: number; inDetailPage: boolean } {
  const value = useContext(DetailContext);
  return { refreshKey: value?.refreshKey ?? 0, inDetailPage: value !== null };
}

/** The section of a grouped tab to show, and a way to pick another one. */
export function useDetailSection(): Pick<DetailContextValue, 'section' | 'sectionNonce' | 'selectSection'> {
  const value = useContext(DetailContext);
  return {
    section: value?.section ?? null,
    sectionNonce: value?.sectionNonce ?? 0,
    selectSection: value?.selectSection ?? (() => {}),
  };
}

function replaceUrl(mutate: (url: URL) => void) {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    mutate(url);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // Ignore synthetic test URLs that cannot be updated via replaceState.
  }
}

/* ------------------------------------------------------------------ */
/* Header pieces                                                       */
/* ------------------------------------------------------------------ */

/** Matches `DropdownMenuItem` styling for items that are links. */
const MENU_LINK_CLASS = cn(
  'flex cursor-default items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-[13px] text-popover-foreground outline-none select-none',
  'data-highlighted:bg-muted data-highlighted:text-foreground',
  "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
);

function MenuItemBody({ item }: { item: ResourceDetailMenuItem }) {
  const Icon = item.icon ?? (item.external ? ArrowUpRight : undefined);
  return (
    <>
      {Icon && <Icon className={item.destructive ? 'text-destructive' : undefined} aria-hidden="true" />}
      <span className="grid min-w-0">
        <span>{item.label}{item.external && <span className="sr-only"> (opens in a new tab)</span>}</span>
        {item.disabled && item.reason && (
          <span className="text-[11px] leading-snug text-muted-foreground">{item.reason}</span>
        )}
      </span>
    </>
  );
}

/**
 * The "⋯" items in contract order: the page's ordinary items, then "GCP Console", then the
 * destructive items behind a separator.
 */
export function orderMenuItems(
  items: readonly ResourceDetailMenuItem[],
  consoleUrl?: string | null,
): ResourceDetailMenuItem[] {
  const ordinary = items.filter(item => !item.destructive);
  const destructive = items.filter(item => item.destructive);
  const consoleItem: ResourceDetailMenuItem[] = consoleUrl
    ? [{ key: 'gcp-console', label: CONSOLE_MENU_LABEL, href: consoleUrl, external: true, separatorBefore: ordinary.length > 0 }]
    : [];
  return [
    ...ordinary,
    ...consoleItem,
    ...destructive.map((item, index) => (index === 0 ? { ...item, separatorBefore: true } : item)),
  ];
}

/** The "⋯" menu of the header. Renders nothing when there are no items. */
export function ResourceActionsMenu({ name, items }: { name: string; items: readonly ResourceDetailMenuItem[] }) {
  const consoleHref = useConsoleHref();
  if (items.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={(
          <Button type="button" variant="outline" size="icon-sm" aria-label={`More actions for ${name}`} />
        )}
      >
        <MoreHorizontal className="size-4" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {items.map((item, index) => (
          <div key={item.key} className="contents">
            {item.separatorBefore && index > 0 && <DropdownMenuSeparator />}
            {item.href && !item.disabled ? (
              item.external ? (
                <MenuPrimitive.LinkItem href={consoleHref(item.href)} target="_blank" rel="noreferrer" closeOnClick className={MENU_LINK_CLASS}>
                  <MenuItemBody item={item} />
                </MenuPrimitive.LinkItem>
              ) : (
                <MenuPrimitive.LinkItem closeOnClick className={MENU_LINK_CLASS} render={<Link href={item.href} />}>
                  <MenuItemBody item={item} />
                </MenuPrimitive.LinkItem>
              )
            ) : (
              <DropdownMenuItem
                variant={item.destructive ? 'destructive' : 'default'}
                disabled={item.disabled}
                onClick={item.onSelect}
              >
                <MenuItemBody item={item} />
              </DropdownMenuItem>
            )}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The header's one primary action: a button or a link, disabled with its reason when blocked. */
function PrimaryAction({ action }: { action: ResourceDetailPrimaryAction }) {
  const consoleHref = useConsoleHref();
  const reasonId = useId();
  const Icon = action.icon;
  const variant = action.variant ?? 'default';
  const blocked = Boolean(action.disabled || action.busy);
  const body = (
    <>
      {action.busy
        ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
        : Icon && <Icon className="size-3.5" aria-hidden="true" />}
      {action.label}
      {action.external && <span className="sr-only"> (opens in a new tab)</span>}
    </>
  );
  if (action.href && !blocked) {
    return action.external ? (
      <a href={consoleHref(action.href)} target="_blank" rel="noreferrer" data-primary-action="" className={buttonVariants({ size: 'sm', variant })}>
        {body}
        <ArrowUpRight className="size-3.5" aria-hidden="true" />
      </a>
    ) : (
      <Link href={action.href} data-primary-action="" aria-label={action.ariaLabel} className={buttonVariants({ size: 'sm', variant })}>{body}</Link>
    );
  }
  const reason = action.disabled ? action.reason : null;
  return (
    <span title={reason ?? undefined} className={reason ? 'inline-flex cursor-not-allowed' : 'inline-flex'}>
      <Button
        type="button"
        size="sm"
        variant={variant}
        data-primary-action=""
        aria-label={action.ariaLabel}
        disabled={blocked}
        aria-busy={action.busy || undefined}
        aria-describedby={reason ? reasonId : undefined}
        onClick={action.onSelect}
      >
        {body}
      </Button>
      {reason && <span id={reasonId} className="sr-only">{reason}</span>}
    </span>
  );
}

function RefreshButton({ onRefresh, refreshing, reason }: {
  onRefresh: () => void; refreshing: boolean; reason?: string | null;
}) {
  const reasonId = useId();
  return (
    <span title={reason ?? undefined} className={reason ? 'inline-flex cursor-not-allowed' : 'inline-flex'}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-detail-refresh=""
        disabled={refreshing || Boolean(reason)}
        aria-busy={refreshing || undefined}
        aria-describedby={reason ? reasonId : undefined}
        onClick={onRefresh}
      >
        <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} aria-hidden="true" />
        {refreshing ? 'Refreshing…' : REFRESH_LABEL}
      </Button>
      {reason && <span id={reasonId} className="sr-only">{reason}</span>}
    </span>
  );
}

function AutoRefreshSwitch({ autoRefresh }: { autoRefresh: ResourceDetailAutoRefresh }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={autoRefresh.on}
      title={`Re-reads live GCP data every ${autoRefresh.seconds} seconds while this page is open.`}
      onClick={() => autoRefresh.onChange(!autoRefresh.on)}
      className="inline-flex h-8 items-center gap-2 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
    >
      <span className={cn('relative h-4 w-7 shrink-0 rounded-full transition-colors', autoRefresh.on ? 'bg-primary' : 'bg-muted-foreground/30')} aria-hidden="true">
        <span className={cn('absolute left-0.5 top-0.5 size-3 rounded-full bg-background shadow-sm transition-transform', autoRefresh.on && 'translate-x-3')} />
      </span>
      Auto-refresh
    </button>
  );
}

/** Section of the Settings tab that holds destructive actions. Always the last thing on the tab. */
export function ResourceDangerZone({ children }: { children: ReactNode }) {
  return (
    <section aria-labelledby="resource-danger-zone" className="grid gap-3">
      <h2 id="resource-danger-zone" className="text-sm font-semibold text-destructive">Danger zone</h2>
      {children}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Section navigation inside a grouped tab                             */
/* ------------------------------------------------------------------ */

/**
 * Jump links for a tab that groups several sections (the Database Connections and Backups &
 * restore tabs). The section the URL or an old tab id names is scrolled into view; picking one
 * here does the same and mirrors it to `?section=`.
 */
export function DetailSections({ label, sections, children }: {
  label: string;
  sections: readonly { id: string; label: string }[];
  children: ReactNode;
}) {
  const { section, sectionNonce, selectSection } = useDetailSection();
  const known = section && sections.some(item => item.id === section) ? section : null;
  useEffect(() => {
    if (!known || typeof document === 'undefined') return;
    const element = document.getElementById(detailSectionId(known));
    element?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    if (element instanceof HTMLElement) element.focus?.({ preventScroll: true });
  }, [known, sectionNonce]);
  return (
    <div className="grid gap-5">
      <nav aria-label={label} className="flex flex-wrap gap-1.5">
        {sections.map(item => (
          <a
            key={item.id}
            href={`#${detailSectionId(item.id)}`}
            aria-current={known === item.id ? 'true' : undefined}
            onClick={event => { event.preventDefault(); selectSection(item.id); }}
            className={cn(
              'inline-flex h-7 items-center rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
              known === item.id
                ? 'border-primary/40 bg-primary/[0.08] text-foreground'
                : 'border-border bg-card text-muted-foreground hover:text-foreground',
            )}
          >
            {item.label}
          </a>
        ))}
      </nav>
      {children}
    </div>
  );
}

/** DOM id of a grouped-tab section, the target of `DetailSections`. */
export function detailSectionId(section: string): string {
  return `detail-section-${section}`;
}

/** One section of a grouped tab: a heading and its content, addressable by `?section=`. */
export function DetailSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={detailSectionId(id)} tabIndex={-1} aria-labelledby={`${detailSectionId(id)}-title`} className="grid scroll-mt-6 gap-3 outline-none">
      {/* The panels inside carry their own visible titles; this heading gives the section a name. */}
      <h2 id={`${detailSectionId(id)}-title`} className="sr-only">{title}</h2>
      {children}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Layout                                                              */
/* ------------------------------------------------------------------ */

const TRIGGER_CLASS = 'gap-2 px-0.5 pb-3';

export function ResourceDetailLayout({
  kind, name, origin, adopted = false, project, environment, contextEnvironmentId, projectCrumbHref, originBadge,
  status, badges, meta, consoleUrl, primaryAction, onRefresh, refreshing = false, refreshDisabledReason,
  autoRefresh, menuItems = [],
  notices, unavailable, overview, tabs = [], observability, settings, dangerZone,
  tab: controlledTab, onTabChange, initialTab, children, className,
}: ResourceDetailLayoutProps) {
  const consoleHref = useConsoleHref();
  const spec = DETAIL_TAB_SPECS[kind];
  const hasObservability = spec.observability && observability !== undefined && observability !== null;
  const tabIds = detailTabIds(kind).filter(id => id !== OBSERVABILITY_TAB || hasObservability);
  const tabContent = useMemo(() => new Map(tabs.map(item => [item.id, item])), [tabs]);
  const resolve = useCallback((raw: string | null | undefined) => {
    const resolved = resolveDetailTab(kind, raw).tab;
    return tabIds.includes(resolved) ? resolved : OVERVIEW_TAB;
  }, [kind, tabIds]);

  const [ownTab, setOwnTab] = useState(() => resolve(initialTab));
  const active = resolve(controlledTab ?? ownTab);

  const [refreshKey, setRefreshKey] = useState(0);
  const [sectionState, setSectionState] = useState<{ section: string | null; nonce: number }>(() => ({
    section: resolveDetailTab(kind, initialTab).section ?? null,
    nonce: 0,
  }));
  const sectionNonce = useRef(0);

  // Read `?tab=` / `?section=` once on mount, map old tab ids, and rewrite the URL to the current
  // form so a shared link shows the tab it opens.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('tab');
    const sectionParam = params.get('section');
    const resolved = resolveDetailTab(kind, raw, sectionParam);
    if (controlledTab === undefined && initialTab === undefined && raw) setOwnTab(resolve(raw));
    if (resolved.section) {
      setSectionState({ section: resolved.section, nonce: ++sectionNonce.current });
    }
    if (resolved.rewritten) {
      if (resolved.tab !== resolve(controlledTab ?? ownTab)) onTabChange?.(resolved.tab);
      replaceUrl(url => {
        if (resolved.tab === OVERVIEW_TAB) url.searchParams.delete('tab');
        else url.searchParams.set('tab', resolved.tab);
        if (resolved.section) url.searchParams.set('section', resolved.section);
        else url.searchParams.delete('section');
      });
    }
    // Only on mount: later tab changes write the URL themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectTab = useCallback((next: string) => {
    setOwnTab(next);
    onTabChange?.(next);
    setSectionState(current => ({ section: null, nonce: current.nonce }));
    replaceUrl(url => {
      if (next === OVERVIEW_TAB) url.searchParams.delete('tab');
      else url.searchParams.set('tab', next);
      url.searchParams.delete('section');
      // An action deep link (`?action=run`) is spent once the visitor moves on.
      url.searchParams.delete('action');
    });
  }, [onTabChange]);

  const selectSection = useCallback((section: string) => {
    setSectionState({ section, nonce: ++sectionNonce.current });
    replaceUrl(url => { url.searchParams.set('section', section); });
  }, []);

  const refresh = useCallback(() => {
    setRefreshKey(current => current + 1);
    onRefresh();
  }, [onRefresh]);

  const context = useMemo<DetailContextValue>(() => ({
    refreshKey,
    section: sectionState.section,
    sectionNonce: sectionState.nonce,
    selectSection,
  }), [refreshKey, sectionState, selectSection]);

  // "Back" from a detail page is the Resources tab the row lives on.
  const resourcesTab = { tab: 'resources', kind: kind as ResourceKindFilter } as const;
  const kindLabel = RESOURCE_KINDS[kind].label;
  const settingsEmpty = !settings && !dangerZone;
  const orderedMenu = orderMenuItems(menuItems, consoleUrl);

  if (process.env.NODE_ENV !== 'production') {
    for (const item of tabs) {
      if (!spec.tabs.some(entry => entry.id === item.id)) {
        console.error(`ResourceDetailLayout: tab "${item.id}" is not in the ${kind} tab spec and is not shown.`);
      }
    }
  }

  return (
    <DetailContext.Provider value={context}>
      <div className={cn('grid min-w-0 gap-4 md:gap-6', className)} data-resource-detail={kind}>
        <header className="grid gap-2.5 border-b border-border pb-3 md:gap-4 md:pb-5">
          <Breadcrumbs
            project={project}
            projectHref={environment ? undefined : projectCrumbHref ?? workspaceHref(project.id, contextEnvironmentId ?? null, resourcesTab)}
            environment={environment
              ? { id: environment.id, name: environment.name, href: workspaceHref(project.id, environment.id, resourcesTab) }
              : null}
            current={name}
          />

          <div className="flex flex-wrap items-start justify-between gap-2.5 md:gap-4">
            <div className="flex min-w-0 items-start gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl border border-border bg-muted/60 text-primary max-md:hidden" title={kindLabel}>
                <KindIcon kind={kind} size={19} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="min-w-0 break-all font-mono text-lg font-semibold tracking-tight text-foreground md:text-xl"><SensitiveProjectText text={name} projectId={project.projectId} /></h1>
                  {originBadge ?? <OriginBadge origin={origin} adopted={adopted} />}
                  <StatusBadge status={status} />
                  {badges}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                  <span>{kindLabel}</span>
                  <span aria-hidden="true">·</span>
                  <span data-detail-environment="">
                    {environment
                      ? <>Environment <span className="font-mono text-foreground">{environment.name}</span></>
                      : 'No environment (exists only in GCP)'}
                  </span>
                  {meta && <><span aria-hidden="true">·</span>{meta}</>}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2" data-resource-actions="">
              <PrimaryAction action={primaryAction} />
              <RefreshButton onRefresh={refresh} refreshing={refreshing} reason={refreshDisabledReason} />
              {autoRefresh && <AutoRefreshSwitch autoRefresh={autoRefresh} />}
              <ResourceActionsMenu name={name} items={orderedMenu} />
            </div>
          </div>
        </header>

        {notices}

        <Tabs value={active} onValueChange={value => { if (typeof value === 'string') selectTab(value); }} className="grid min-w-0 gap-5">
          <div className="tab-scroll border-b border-border">
            <TabsList variant="line" aria-label={`${kindLabel} sections`} className="gap-5">
              <TabsTrigger value={OVERVIEW_TAB} className={TRIGGER_CLASS}>{OVERVIEW_TAB_LABEL}</TabsTrigger>
              {spec.tabs.map(item => {
                const badge = tabContent.get(item.id)?.badge;
                return (
                  <TabsTrigger key={item.id} value={item.id} className={TRIGGER_CLASS}>
                    {item.label}
                    {badge !== undefined && badge !== null && (
                      <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none tabular-nums text-muted-foreground">
                        {badge}
                      </span>
                    )}
                  </TabsTrigger>
                );
              })}
              {hasObservability && (
                <TabsTrigger value={OBSERVABILITY_TAB} className={TRIGGER_CLASS}>{OBSERVABILITY_TAB_LABEL}</TabsTrigger>
              )}
              <TabsTrigger value={SETTINGS_TAB} className={TRIGGER_CLASS}>{SETTINGS_TAB_LABEL}</TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value={OVERVIEW_TAB} className="grid min-w-0 gap-5">{unavailable ?? overview}</TabsContent>
          {spec.tabs.map(item => (
            <TabsContent key={item.id} value={item.id} className="grid min-w-0 gap-5">
              {unavailable ?? tabContent.get(item.id)?.content ?? (
                <DetailEmptyState title={`Nothing to show in ${item.label} yet`} />
              )}
            </TabsContent>
          ))}
          {hasObservability && (
            <TabsContent value={OBSERVABILITY_TAB} className="grid min-w-0 gap-5">{unavailable ?? observability}</TabsContent>
          )}
          <TabsContent value={SETTINGS_TAB} className="grid min-w-0 gap-8">
            {settings}
            {settingsEmpty && (
              <DetailEmptyState
                title={`Soldeck has no settings for this ${kindLabel}`}
                cause={consoleUrl ? `Change its configuration in the ${CONSOLE_MENU_LABEL}.` : undefined}
                action={consoleUrl ? (
                  <a href={consoleHref(consoleUrl)} target="_blank" rel="noreferrer" className={buttonVariants({ size: 'sm', variant: 'outline' })}>
                    Open {CONSOLE_MENU_LABEL}
                    <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                ) : undefined}
              />
            )}
            {dangerZone && <ResourceDangerZone>{dangerZone}</ResourceDangerZone>}
          </TabsContent>
        </Tabs>

        {children}
      </div>
    </DetailContext.Provider>
  );
}
