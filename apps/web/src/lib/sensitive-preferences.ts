/**
 * Browser-only display preferences for blurring sensitive values on screen (screenshots and
 * shoulder-surfing). Not a security boundary: values are still loaded by the page.
 *
 * Shared between Server Components (reading the mirrored cookie for first paint and page titles)
 * and Client Components (reading/writing localStorage + cookie).
 */

export const SENSITIVE_STORAGE_KEY = 'soldeck-sensitive-preferences';
export const SENSITIVE_COOKIE_NAME = 'soldeck-sensitive-preferences';
export const SENSITIVE_COOKIE_MAX_AGE_SECONDS = 31_536_000; // 1 year

export interface SensitivePreferences {
  hideSensitive: boolean;
  hideProjectIds: boolean;
}

export const DEFAULT_SENSITIVE_PREFERENCES: SensitivePreferences = {
  hideSensitive: true,
  hideProjectIds: false,
};

export function serializeSensitiveCookie(prefs: SensitivePreferences): string {
  return `s${prefs.hideSensitive ? '1' : '0'}p${prefs.hideProjectIds ? '1' : '0'}`;
}

export function parseSensitiveCookie(raw: string | null | undefined): SensitivePreferences | null {
  if (!raw) return null;
  const match = /^s([01])p([01])$/.exec(raw.trim());
  if (!match) return null;
  return {
    hideSensitive: match[1] === '1',
    hideProjectIds: match[2] === '1',
  };
}

export function parseSensitiveStorage(raw: string | null | undefined): SensitivePreferences | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    const hasSensitive = typeof record.hideSensitive === 'boolean';
    const hasProjectIds = typeof record.hideProjectIds === 'boolean';
    if (!hasSensitive && !hasProjectIds) return null;
    return {
      hideSensitive: hasSensitive ? (record.hideSensitive as boolean) : DEFAULT_SENSITIVE_PREFERENCES.hideSensitive,
      hideProjectIds: hasProjectIds ? (record.hideProjectIds as boolean) : DEFAULT_SENSITIVE_PREFERENCES.hideProjectIds,
    };
  } catch {
    return null;
  }
}

/**
 * Fixed-character decoy string of the same character length as `value`, preserving whitespace so
 * wrapped lines keep the same shape while painting nothing derived from the real characters.
 */
export function decoyText(value: string): string {
  return Array.from(value, ch => (/\s/.test(ch) ? ch : 'x')).join('');
}

/**
 * Pure masker for non-React-text places (tooltips, `<option>` labels, SVG/canvas labels,
 * placeholders). Replaces every non-whitespace character with a bullet.
 */
export function maskValue(value: string): string {
  return Array.from(value, ch => (/\s/.test(ch) ? ch : '•')).join('');
}

export interface ServiceAccountEmailParts {
  prefix: string;
  sensitive: string;
  suffix: string;
  what: string;
}

/**
 * Splits a Google Cloud service account email so only the project ID or project number part is
 * hidden. Returns `null` for plain user or group emails (which are hidden whole).
 */
export function splitServiceAccountEmail(email: string): ServiceAccountEmailParts | null {
  const trimmed = email.trim();
  if (!trimmed) return null;

  // Google-managed service agents: service-123456789012@gcp-sa-….iam.gserviceaccount.com
  const googleManaged = /^(service-)(\d+)(@[^@\s]+\.gserviceaccount\.com)$/i.exec(trimmed);
  if (googleManaged) {
    return {
      prefix: googleManaged[1]!,
      sensitive: googleManaged[2]!,
      suffix: googleManaged[3]!,
      what: 'project number',
    };
  }

  // Numeric default accounts: 123456789012-compute@developer.gserviceaccount.com,
  // 123456789012@cloudbuild.gserviceaccount.com, 123456789012@cloudservices.gserviceaccount.com
  const numericDefault = /^(\d+)(-[^@\s]+@developer\.gserviceaccount\.com|@[^@\s]+\.gserviceaccount\.com)$/i.exec(trimmed);
  if (numericDefault) {
    return {
      prefix: '',
      sensitive: numericDefault[1]!,
      suffix: numericDefault[2]!,
      what: 'project number',
    };
  }

  // Default App Engine service account: example-project@appspot.gserviceaccount.com
  const appEngine = /^([^@\s]+)(@appspot\.gserviceaccount\.com)$/i.exec(trimmed);
  if (appEngine) {
    return {
      prefix: '',
      sensitive: appEngine[1]!,
      suffix: appEngine[2]!,
      what: 'project ID',
    };
  }

  // Standard project service account: name@example-project.iam.gserviceaccount.com
  const standard = /^([^@\s]+@)([^@\s]+)(\.iam\.gserviceaccount\.com)$/i.exec(trimmed);
  if (standard) {
    return {
      prefix: standard[1]!,
      sensitive: standard[2]!,
      suffix: standard[3]!,
      what: 'project ID',
    };
  }

  return null;
}

/** Masks only the project identifier of a service account email, or the whole email otherwise. */
export function maskServiceAccountEmail(email: string): string {
  const parts = splitServiceAccountEmail(email);
  if (!parts) return maskValue(email);
  return `${parts.prefix}${maskValue(parts.sensitive)}${parts.suffix}`;
}

export interface GitHubRepositoryParts {
  owner: string;
  repoSuffix: string;
}

/** Splits `owner/repo` into owner (sensitive) and `/repo` (kept plain). */
export function splitGitHubRepository(repository: string): GitHubRepositoryParts | null {
  const slash = repository.indexOf('/');
  if (slash <= 0 || slash === repository.length - 1) return null;
  return {
    owner: repository.slice(0, slash),
    repoSuffix: repository.slice(slash),
  };
}

/** Masks only the owner part of `owner/repo`, leaving the repository name readable. */
export function maskGitHubRepository(repository: string): string {
  const parts = splitGitHubRepository(repository);
  if (!parts) return maskValue(repository);
  return `${maskValue(parts.owner)}${parts.repoSuffix}`;
}
