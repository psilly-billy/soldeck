'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { cn } from '@/lib/utils';
import {
  DEFAULT_SENSITIVE_PREFERENCES,
  decoyText,
  maskGitHubRepository,
  maskServiceAccountEmail,
  maskValue,
  parseSensitiveCookie,
  parseSensitiveStorage,
  portOfHost,
  SENSITIVE_COOKIE_MAX_AGE_SECONDS,
  SENSITIVE_COOKIE_NAME,
  SENSITIVE_STORAGE_KEY,
  sensitiveCookieName,
  serializeSensitiveCookie,
  splitGitHubRepository,
  splitProjectText,
  splitServiceAccountEmail,
  type SensitivePreferences,
} from '@/lib/sensitive-preferences';

export {
  DEFAULT_SENSITIVE_PREFERENCES,
  decoyText,
  maskGitHubRepository,
  maskServiceAccountEmail,
  maskValue,
  parseSensitiveCookie,
  parseSensitiveStorage,
  SENSITIVE_COOKIE_NAME,
  SENSITIVE_STORAGE_KEY,
  sensitiveCookieName,
  serializeSensitiveCookie,
  splitGitHubRepository,
  splitServiceAccountEmail,
  type SensitivePreferences,
};

export interface SensitiveContextValue extends SensitivePreferences {
  setHideSensitive: (value: boolean) => void;
  setHideProjectIds: (value: boolean) => void;
  /** Increments whenever a global preference changes, resetting per-value reveals. */
  resetVersion: number;
  /** True when mounted inside a `<SensitiveProvider>`. */
  hasProvider: boolean;
}

const DEFAULT_CONTEXT_VALUE: SensitiveContextValue = {
  ...DEFAULT_SENSITIVE_PREFERENCES,
  setHideSensitive: () => {},
  setHideProjectIds: () => {},
  resetVersion: 0,
  hasProvider: false,
};

const SensitiveContext = createContext<SensitiveContextValue>(DEFAULT_CONTEXT_VALUE);

/** This page's mirror cookie: the port is in its name, as another Soldeck on this computer has its own (`sensitiveCookieName`). */
function cookieName(): string {
  return sensitiveCookieName(portOfHost(window.location.host, window.location.protocol));
}

function writeCookie(prefs: SensitivePreferences): void {
  try {
    if (typeof document === 'undefined') return;
    document.cookie = `${cookieName()}=${serializeSensitiveCookie(prefs)}; Path=/; Max-Age=${SENSITIVE_COOKIE_MAX_AGE_SECONDS}; SameSite=Strict`;
  } catch {
    // Cookie writes can fail in restricted environments; keep working in memory.
  }
}

function readCookieFromDocument(): SensitivePreferences | null {
  try {
    if (typeof document === 'undefined' || !document.cookie) return null;
    for (const part of document.cookie.split(';')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const name = part.slice(0, eq).trim();
      if (name === cookieName()) {
        return parseSensitiveCookie(part.slice(eq + 1).trim());
      }
    }
    return null;
  } catch {
    return null;
  }
}

function readLocalStorage(): SensitivePreferences | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return parseSensitiveStorage(window.localStorage.getItem(SENSITIVE_STORAGE_KEY));
  } catch {
    return null;
  }
}

function writeLocalStorage(prefs: SensitivePreferences): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SENSITIVE_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Storage may be disabled or full; the page must continue to work.
  }
}

/**
 * Holds browser-local display privacy preferences (`hideSensitive` default true,
 * `hideProjectIds` default false), persisted to localStorage and mirrored to a SameSite=Strict
 * cookie so server renders match on first paint.
 */
export function SensitiveProvider({
  children,
  initialPreferences,
}: {
  children: ReactNode;
  initialPreferences?: Partial<SensitivePreferences>;
}) {
  const initial: SensitivePreferences = {
    hideSensitive: initialPreferences?.hideSensitive ?? DEFAULT_SENSITIVE_PREFERENCES.hideSensitive,
    hideProjectIds: initialPreferences?.hideProjectIds ?? DEFAULT_SENSITIVE_PREFERENCES.hideProjectIds,
  };

  const [prefs, setPrefs] = useState<SensitivePreferences>(initial);
  const [resetVersion, setResetVersion] = useState(0);
  const prefsRef = useRef<SensitivePreferences>(prefs);
  prefsRef.current = prefs;

  useEffect(() => {
    const stored = readLocalStorage();
    if (stored) {
      if (
        stored.hideSensitive !== prefsRef.current.hideSensitive ||
        stored.hideProjectIds !== prefsRef.current.hideProjectIds
      ) {
        prefsRef.current = stored;
        setPrefs(stored);
      }
      writeCookie(stored);
    } else if (!initialPreferences) {
      const fromCookie = readCookieFromDocument();
      if (
        fromCookie &&
        (fromCookie.hideSensitive !== prefsRef.current.hideSensitive ||
          fromCookie.hideProjectIds !== prefsRef.current.hideProjectIds)
      ) {
        prefsRef.current = fromCookie;
        setPrefs(fromCookie);
      }
    }

    function onStorage(event: StorageEvent) {
      if (event.key !== SENSITIVE_STORAGE_KEY) return;
      const next = parseSensitiveStorage(event.newValue) ?? DEFAULT_SENSITIVE_PREFERENCES;
      prefsRef.current = next;
      setPrefs(next);
      setResetVersion(v => v + 1);
      writeCookie(next);
    }

    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const update = useCallback((patch: Partial<SensitivePreferences>) => {
    const next: SensitivePreferences = {
      hideSensitive: patch.hideSensitive ?? prefsRef.current.hideSensitive,
      hideProjectIds: patch.hideProjectIds ?? prefsRef.current.hideProjectIds,
    };
    prefsRef.current = next;
    setPrefs(next);
    setResetVersion(v => v + 1);
    writeLocalStorage(next);
    writeCookie(next);
  }, []);

  const setHideSensitive = useCallback((value: boolean) => {
    update({ hideSensitive: value });
  }, [update]);

  const setHideProjectIds = useCallback((value: boolean) => {
    update({ hideProjectIds: value });
  }, [update]);

  const contextValue = useMemo<SensitiveContextValue>(() => ({
    hideSensitive: prefs.hideSensitive,
    hideProjectIds: prefs.hideProjectIds,
    setHideSensitive,
    setHideProjectIds,
    resetVersion,
    hasProvider: true,
  }), [prefs.hideSensitive, prefs.hideProjectIds, setHideSensitive, setHideProjectIds, resetVersion]);

  return (
    <SensitiveContext.Provider value={contextValue}>
      {children}
    </SensitiveContext.Provider>
  );
}

/**
 * Ensures a `<SensitiveProvider>` exists above `children` without nesting a second one when
 * `RootLayout` has already mounted it (useful for standalone tests rendering `<AppShell>`).
 */
export function EnsureSensitiveProvider({ children }: { children: ReactNode }) {
  const existing = useContext(SensitiveContext);
  if (existing.hasProvider) return <>{children}</>;
  return <SensitiveProvider>{children}</SensitiveProvider>;
}

/** Reads and updates the screen-privacy preferences. */
export function useSensitivePreferences(): Pick<
  SensitiveContextValue,
  'hideSensitive' | 'hideProjectIds' | 'setHideSensitive' | 'setHideProjectIds'
> {
  const { hideSensitive, hideProjectIds, setHideSensitive, setHideProjectIds } = useContext(SensitiveContext);
  return { hideSensitive, hideProjectIds, setHideSensitive, setHideProjectIds };
}

// --- Peek: hold Alt to show a hidden value that sits inside a button or a link ---------------------
// A value inside a button, link or menu item cannot have its own click (the click belongs to the
// button). Holding Alt while pointing at it, or while its button has keyboard focus, shows it until
// Alt is released.
let altHeld = false;
let altUsedForPeek = false;
const altListeners = new Set<() => void>();
let altListening = false;

function setAltHeld(next: boolean) {
  if (altHeld === next) return;
  altHeld = next;
  for (const listener of altListeners) listener();
}

function subscribeAlt(listener: () => void) {
  altListeners.add(listener);
  if (!altListening && typeof window !== 'undefined') {
    altListening = true;
    window.addEventListener('keydown', event => { if (event.key === 'Alt') setAltHeld(true); });
    window.addEventListener('keyup', event => {
      if (event.key !== 'Alt') return;
      // Releasing Alt alone moves focus to the browser's menu on Windows. Not after a peek.
      if (altUsedForPeek) event.preventDefault();
      altUsedForPeek = false;
      setAltHeld(false);
    });
    window.addEventListener('blur', () => { altUsedForPeek = false; setAltHeld(false); });
  }
  return () => { altListeners.delete(listener); };
}

function usePeek() {
  const ref = useRef<HTMLSpanElement | null>(null);
  const alt = useSyncExternalStore(subscribeAlt, () => altHeld, () => false);
  const [hovered, setHovered] = useState(false);
  const focused = alt && typeof document !== 'undefined' && !!ref.current
    && !!document.activeElement && document.activeElement !== document.body
    && document.activeElement.contains(ref.current);
  const peeking = alt && (hovered || focused);
  useEffect(() => { if (peeking) altUsedForPeek = true; }, [peeking]);
  return {
    ref,
    peeking,
    onPointerEnter: () => setHovered(true),
    onPointerLeave: () => setHovered(false),
  };
}

export type SensitiveKind = 'detail' | 'project-id';

export interface SensitiveProps {
  /** The real value to display or hide. */
  value: string;
  /** Plain description of the value for screen readers (e.g. "email address", "project ID"). */
  what: string;
  /** `'detail'` follows "Hide sensitive details" (default on); `'project-id'` follows "Also hide project IDs" (default off). */
  kind?: SensitiveKind;
  /**
   * When false, the value has no click of its own (use inside buttons, links, menu items, etc.,
   * where the click belongs to the parent). It is shown while Alt is held and the pointer is on it,
   * or while its button has keyboard focus.
   */
  interactive?: boolean;
  className?: string;
}

/**
 * Displays a sensitive value blurred with a fixed-character decoy while hiding is enabled, and
 * reveals that single value on click or Enter/Space (when interactive). When hiding is off,
 * renders the plain value with no extra chrome.
 */
export function Sensitive({
  value,
  what,
  kind = 'detail',
  interactive = true,
  className,
}: SensitiveProps) {
  const { hideSensitive, hideProjectIds, resetVersion } = useContext(SensitiveContext);
  const shouldHide = kind === 'project-id' ? hideProjectIds : hideSensitive;
  const [revealed, setRevealed] = useState(false);
  const peek = usePeek();

  useEffect(() => {
    setRevealed(false);
  }, [resetVersion, shouldHide, value]);

  if (!value) return null;

  if (!shouldHide) {
    return className ? <span className={className}>{value}</span> : <>{value}</>;
  }

  const decoy = decoyText(value);

  if (!interactive) {
    if (peek.peeking) {
      return (
        <span
          ref={peek.ref}
          data-sensitive=""
          data-sensitive-state="peek"
          onPointerEnter={peek.onPointerEnter}
          onPointerLeave={peek.onPointerLeave}
          className={cn('relative inline-block max-w-full align-baseline', className)}
        >
          <span data-sensitive-value="">{value}</span>
        </span>
      );
    }
    return (
      <span
        ref={peek.ref}
        data-sensitive=""
        data-sensitive-state="hidden"
        aria-hidden="true"
        title={`Hidden ${what}. Hold Alt and point here to show it.`}
        onPointerEnter={peek.onPointerEnter}
        onPointerLeave={peek.onPointerLeave}
        className={cn('relative inline-block max-w-full align-baseline', className)}
      >
        <span
          aria-hidden="true"
          data-sensitive-sizer=""
          className="select-none"
          style={{ visibility: 'hidden', userSelect: 'none' }}
        >
          {value}
        </span>
        <span
          aria-hidden="true"
          data-sensitive-decoy=""
          className="pointer-events-none absolute inset-0 overflow-hidden select-none"
          style={{ filter: 'blur(5px)', userSelect: 'none' }}
        >
          {decoy}
        </span>
      </span>
    );
  }

  function handleClick(event: MouseEvent<HTMLSpanElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (revealed) {
      const selected = typeof window !== 'undefined' ? window.getSelection?.()?.toString() : '';
      if (selected) return;
    }
    setRevealed(prev => !prev);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLSpanElement>) {
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      event.stopPropagation();
      setRevealed(prev => !prev);
    }
  }

  if (revealed) {
    return (
      <span
        role="button"
        tabIndex={0}
        aria-pressed={true}
        title={`Showing ${what}. Click to hide.`}
        data-sensitive=""
        data-sensitive-state="shown"
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        className={cn(
          'relative inline-block max-w-full cursor-pointer rounded-sm align-baseline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
          className,
        )}
      >
        <span data-sensitive-value="">{value}</span>
        <span className="sr-only select-none" style={{ userSelect: 'none' }}>
          {`, ${what}. Press Enter to hide.`}
        </span>
      </span>
    );
  }

  return (
    <span
      role="button"
      tabIndex={0}
      aria-pressed={false}
      aria-label={`Hidden ${what}. Press Enter to show.`}
      title={`Hidden ${what}. Click to show.`}
      data-sensitive=""
      data-sensitive-state="hidden"
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      className={cn(
        'relative inline-block max-w-full cursor-pointer rounded-sm align-baseline transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        className,
      )}
    >
      <span
        aria-hidden="true"
        data-sensitive-sizer=""
        className="select-none"
        style={{ visibility: 'hidden', userSelect: 'none' }}
      >
        {value}
      </span>
      <span
        aria-hidden="true"
        data-sensitive-decoy=""
        className="pointer-events-none absolute inset-0 overflow-hidden select-none"
        style={{ filter: 'blur(5px)', userSelect: 'none' }}
      >
        {decoy}
      </span>
    </span>
  );
}

/**
 * Renders a Google Cloud service account email with only the project-identifying part blurred
 * (or the whole value if it is a plain user or group email).
 */
export function SensitiveServiceAccount({
  email,
  interactive = true,
  className,
}: {
  email: string;
  interactive?: boolean;
  className?: string;
}) {
  const { hideSensitive } = useSensitivePreferences();
  if (!email) return null;
  if (!hideSensitive) {
    return className ? <span className={className}>{email}</span> : <>{email}</>;
  }
  const parts = splitServiceAccountEmail(email);
  if (!parts) {
    return <Sensitive value={email} what="email address" interactive={interactive} className={className} />;
  }
  return (
    <span className={className}>
      {parts.prefix}
      <Sensitive value={parts.sensitive} what={parts.what} interactive={interactive} />
      {parts.suffix}
    </span>
  );
}

/**
 * Renders a GCP IAM member string (`user:…`, `group:…`, `domain:…`, `serviceAccount:…`,
 * `principal://…`, `principalSet://…`, `deleted:…`) with the identifying part blurred while
 * leaving public keywords (`allUsers`, `allAuthenticatedUsers`) plain.
 */
export function SensitivePrincipal({
  principal,
  interactive = true,
  className,
}: {
  principal: string;
  interactive?: boolean;
  className?: string;
}) {
  const { hideSensitive } = useSensitivePreferences();
  if (!principal) return null;
  if (!hideSensitive || principal === 'allUsers' || principal === 'allAuthenticatedUsers') {
    return className ? <span className={className}>{principal}</span> : <>{principal}</>;
  }

  if (principal.startsWith('deleted:')) {
    const rest = principal.slice('deleted:'.length);
    return (
      <span className={className}>
        deleted:
        <SensitivePrincipal principal={rest} interactive={interactive} />
      </span>
    );
  }

  const serviceAccountMatch = /^(serviceAccount:)(.+)$/i.exec(principal);
  if (serviceAccountMatch) {
    return (
      <span className={className}>
        {serviceAccountMatch[1]}
        <SensitiveServiceAccount email={serviceAccountMatch[2]!} interactive={interactive} />
      </span>
    );
  }

  const typedMatch = /^(user:|group:|domain:)(.+)$/i.exec(principal);
  if (typedMatch) {
    const prefix = typedMatch[1]!;
    const kind = prefix.toLowerCase();
    const what = kind === 'group:' ? 'group email' : kind === 'domain:' ? 'domain' : 'email address';
    return (
      <span className={className}>
        {prefix}
        <Sensitive value={typedMatch[2]!} what={what} interactive={interactive} />
      </span>
    );
  }

  if (principal.startsWith('principal://') || principal.startsWith('principalSet://')) {
    return <Sensitive value={principal} what="external identity" interactive={interactive} className={className} />;
  }

  // Fallback: handle bare emails (service account or user email)
  if (principal.includes('@')) {
    return <SensitiveServiceAccount email={principal} interactive={interactive} className={className} />;
  }

  return <Sensitive value={principal} what="member identifier" interactive={interactive} className={className} />;
}

/**
 * Renders a GitHub `owner/repo` string with only the account/organisation owner blurred, keeping
 * the repository name readable.
 */
export function SensitiveGitHubRepo({
  repository,
  interactive = true,
  className,
}: {
  repository: string;
  interactive?: boolean;
  className?: string;
}) {
  const { hideSensitive } = useSensitivePreferences();
  if (!repository) return null;
  if (!hideSensitive) {
    return className ? <span className={className}>{repository}</span> : <>{repository}</>;
  }
  const parts = splitGitHubRepository(repository);
  if (!parts) {
    return <Sensitive value={repository} what="GitHub repository" interactive={interactive} className={className} />;
  }
  return (
    <span className={className}>
      <Sensitive value={parts.owner} what="GitHub account" interactive={interactive} />
      {parts.repoSuffix}
    </span>
  );
}

/**
 * Text that may name the project (a bucket name, a resource name, a `gs://` or run.app address, a
 * sentence): the project ID and number in it, and the project's part of a Cloud Run address, follow
 * "Also hide project IDs" (`splitProjectText`); the rest is shown as it is.
 */
export function SensitiveProjectText({
  text,
  projectId,
  projectNumber,
  interactive = true,
  className,
}: {
  text: string;
  projectId?: string | null;
  projectNumber?: string | null;
  interactive?: boolean;
  className?: string;
}) {
  const { hideProjectIds } = useSensitivePreferences();
  const parts = hideProjectIds && text ? splitProjectText(text, projectId, projectNumber) : [];
  if (!parts.some(part => part.what)) return className ? <span className={className}>{text}</span> : <>{text}</>;
  const rendered = parts.map((part, index) => (part.what
    ? <Sensitive key={index} value={part.text} what={part.what} kind="project-id" interactive={interactive} />
    : part.text));
  return className ? <span className={className}>{rendered}</span> : <>{rendered}</>;
}

const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/**
 * A sentence that came from the server (a sign-in message, a notice) and may name an account:
 * every email address in it is hidden like any other, the rest is shown as it is.
 */
export function SensitiveText({ text, interactive = true }: { text: string; interactive?: boolean }) {
  const { hideSensitive } = useSensitivePreferences();
  if (!hideSensitive || !text) return <>{text}</>;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(EMAIL_IN_TEXT)) {
    const index = match.index ?? 0;
    // A sentence's final full stop is not part of the address.
    const email = match[0].replace(/\.+$/, '');
    if (index > last) parts.push(text.slice(last, index));
    parts.push(<SensitiveServiceAccount key={index} email={email} interactive={interactive} />);
    last = index + email.length;
  }
  if (parts.length === 0) return <>{text}</>;
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
