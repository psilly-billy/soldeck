export declare const OFFICIAL_REPOSITORY_URL: string;
export declare const RELEASE_PRINCIPAL: string;
export declare const ALLOWED_SIGNERS_PATH: string;
export declare const UPDATE_REF_PREFIX: string;
export declare const MANUAL_STEPS: string;

export type ReleaseErrorCode =
  | 'bad_version' | 'not_newer' | 'not_official' | 'dirty' | 'fetch_failed' | 'not_annotated' | 'tag_name_mismatch' | 'unsigned'
  | 'ssh_keygen_missing' | 'no_signers' | 'bad_signature' | 'not_ancestor' | 'version_mismatch' | 'min_auto_update' | 'node_version'
  | 'package_manager' | 'git_missing' | 'git_failed' | 'checkout_failed' | 'checkout_moved' | 'release_changed';

export declare const NOTHING_CHANGED_CODES: readonly ReleaseErrorCode[];

export declare class ReleaseError extends Error {
  constructor(code: ReleaseErrorCode, message: string);
  code: ReleaseErrorCode;
}

export interface GitResult { code: number; stdout: Buffer; stderr: string; timedOut: boolean }
export declare function hardenedGitConfig(rootDir: string, options?: { allowFile?: boolean }): string[];
export declare function runGit(rootDir: string, args: string[], options?: { allowFile?: boolean; timeoutMs?: number; input?: Buffer | string }): Promise<GitResult>;
export declare function readCheckout(rootDir: string): Promise<{ head: string; branch: string | null; origin: string | null; changed: string[] }>;
export declare function parseTag(raw: Buffer): {
  object: string | null; type: string | null; tag: string | null; payload: Buffer; signature: Buffer | null; signatureKind: 'ssh' | 'pgp' | 'x509' | null;
};
export declare function findSshKeygen(env?: Record<string, string | undefined>, platform?: NodeJS.Platform): string | null;
export declare function verifyReleaseSignature(input: { rootDir: string; head: string; payload: Buffer; signature: Buffer; sshKeygen?: string }): Promise<void>;

export interface PreparedRelease { version: string; tagName: string; ref: string; commit: string; oldHead: string; oldBranch: string | null }
export declare function prepareRelease(input: {
  rootDir: string; version: string; current: string; remote?: string; sshKeygen?: string; nodeVersion?: string; log?: (line: string) => void;
}): Promise<PreparedRelease>;
export declare function applyRelease(input: {
  rootDir: string; commit: string; oldHead: string; oldBranch: string | null; version?: string; attempts?: number; pauseMs?: number; log?: (line: string) => void;
}): Promise<void>;
export declare function restoreCheckout(input: {
  rootDir: string; oldHead: string; oldBranch: string | null; attempts?: number; pauseMs?: number; log?: (line: string) => void;
}): Promise<void>;
export declare function isCheckout(rootDir: string): boolean;
