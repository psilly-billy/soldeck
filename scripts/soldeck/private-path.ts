// Keeping a file or folder inside the Soldeck folder readable by this user only: the backups folder
// (backup-files.ts) and the env files that hold the database password (env-privacy.ts).
//
// - macOS/Linux: mode 700 for a folder, 600 for a file; a looser mode is tightened, and refused when it
//   stays loose. A drive that keeps no modes (exFAT, FAT32, some network mounts) cannot be told: the mode
//   does not change when it is set.
// - Windows: the Soldeck folder often inherits "Users: read" (a checkout on a second drive, for example), and a
//   user folder can carry access for other accounts too. So the path gets its own access list: this user, the
//   path's owner, SYSTEM and Administrators, nothing inherited (`icacls /inheritance:r /grant:r`), and any other
//   entry that was set on the path itself is removed (`icacls /remove:g`). The list is read before and after as
//   security ids (`icacls /save`, the SDDL form), so the check works in every Windows language and sees every
//   account, not only the well-known groups.
//   The owner keeps access because a start from another account (an administrator account in an elevated
//   terminal, while the files belong to the everyday account) must not lock the everyday account out. The owner
//   can change the access list at any time anyway, so keeping it in the list opens nothing.
//   A drive without access lists (exFAT, FAT32, some network shares) cannot be told: icacls cannot read a list.
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { windowsPowerShellEnvironment, windowsPowerShellProgram, windowsSystemRoot } from '../../packages/core/src/windows-powershell';

/** What the privacy steps run; tests replace it. */
export interface PrivacyCommands {
  platform: NodeJS.Platform;
  /** Runs a program, resolves with its exit status and output. */
  run(file: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }>;
}

/** Runs `file` by itself (no shell); `env` replaces the environment when given. */
type ProgramRunner = (
  file: string, args: string[], env?: NodeJS.ProcessEnv,
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

const runProgram: ProgramRunner = (file, args, env) => new Promise(resolve => {
  execFile(file, args, { timeout: 30_000, windowsHide: true, ...(env ? { env } : {}) }, (error, stdout, stderr) => {
    resolve({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  });
});

type WindowsProgram = 'icacls' | 'whoami' | 'powershell';
const WINDOWS_PROGRAMS = new Set<string>(['icacls', 'whoami', 'powershell']);

/**
 * Windows: icacls, whoami and PowerShell from System32 by full path. A bare `whoami` can be another program first
 * on PATH (Git for Windows puts a Unix `whoami` there, which prints a name, not a security id).
 */
export function windowsSystemProgram(name: WindowsProgram, env: Record<string, string | undefined> = process.env): string {
  const root = windowsSystemRoot(env);
  return name === 'powershell' ? windowsPowerShellProgram(root) : win32.join(root, 'System32', `${name}.exe`);
}

/**
 * The real programs. On Windows, PowerShell gets only its own modules folder (see windows-powershell.ts): started
 * from PowerShell 7 it would otherwise fail to load Get-Acl, and the path's owner could not be read.
 */
export const systemPrivacyCommands = (platform: NodeJS.Platform = process.platform, run: ProgramRunner = runProgram): PrivacyCommands => ({
  platform,
  run: (file, args) => {
    if (platform !== 'win32' || !WINDOWS_PROGRAMS.has(file)) return run(file, args);
    const program = windowsSystemProgram(file as WindowsProgram);
    return file === 'powershell' ? run(program, args, windowsPowerShellEnvironment()) : run(program, args);
  },
});

/** Who keeps access on Windows besides the user: SYSTEM and Administrators (who can take any file anyway). */
export const WINDOWS_KEEP = ['S-1-5-18', 'S-1-5-32-544'];

/** The SDDL short names `icacls /save` writes for well-known accounts, as security ids. */
const SDDL_ACCOUNTS: Record<string, string> = {
  WD: 'S-1-1-0', AN: 'S-1-5-7', IU: 'S-1-5-4', AU: 'S-1-5-11', BU: 'S-1-5-32-545', BG: 'S-1-5-32-546', SY: 'S-1-5-18',
  BA: 'S-1-5-32-544', CO: 'S-1-3-0', CG: 'S-1-3-1', OW: 'S-1-3-4', PU: 'S-1-5-32-547', BO: 'S-1-5-32-551', SO: 'S-1-5-32-549',
  AO: 'S-1-5-32-548', RD: 'S-1-5-32-555', NU: 'S-1-5-2', SU: 'S-1-5-6', NS: 'S-1-5-20', LS: 'S-1-5-19', PS: 'S-1-5-10',
  RC: 'S-1-5-12', AC: 'S-1-15-2-1', BS: 'S-1-5-32-568', IS: 'S-1-5-32-568',
  PO: 'S-1-5-32-550', RE: 'S-1-5-32-552', RU: 'S-1-5-32-554', NO: 'S-1-5-32-556', MU: 'S-1-5-32-558', LU: 'S-1-5-32-559',
  CY: 'S-1-5-32-569', ER: 'S-1-5-32-573', CD: 'S-1-5-32-574', RA: 'S-1-5-32-575', ES: 'S-1-5-32-576', HA: 'S-1-5-32-578',
  AA: 'S-1-5-32-579', RM: 'S-1-5-32-580', ED: 'S-1-5-9', WR: 'S-1-5-33', SS: 'S-1-18-2', UD: 'S-1-5-84-0-0-0-0-0',
};

/**
 * The SDDL short names for accounts of a domain (`<domain sid>-<rid>`): Domain Admins, Domain Users and the
 * like, and the computer's own Administrator and Guest accounts.
 */
const SDDL_DOMAIN_ACCOUNTS: Record<string, number> = {
  RO: 498, LA: 500, LG: 501, DA: 512, DU: 513, DG: 514, DC: 515, DD: 516, CA: 517, SA: 518, EA: 519, PA: 520,
  CN: 522, AP: 525, KA: 526, EK: 527, RS: 553,
};

/**
 * The domain part of a user's security id (`S-1-5-21-a-b-c` of `S-1-5-21-a-b-c-1001`): the domain of a domain
 * account, the computer for a local one. The domain short names in an access list are read against it. It is
 * a best guess for a local account on a computer in a domain (its short names refer to the domain); a wrong
 * guess only means an entry cannot be removed, and the path is then refused or warned about.
 */
export function domainOf(userSid: string): string | null {
  return /^(S-1-5-21-\d+-\d+-\d+)-\d+$/.exec(userSid)?.[1] ?? null;
}

/** English names of the accounts a message may name. Any other is shown by its security id. */
export const WINDOWS_ACCOUNT_NAMES: Record<string, string> = {
  'S-1-1-0': 'Everyone', 'S-1-5-7': 'Anonymous', 'S-1-5-4': 'Interactive', 'S-1-5-11': 'Authenticated Users', 'S-1-5-32-545': 'Users',
  'S-1-5-32-546': 'Guests', 'S-1-3-0': 'Creator Owner', 'S-1-5-32-547': 'Power Users', 'S-1-5-2': 'Network', 'S-1-15-2-1': 'All app packages',
};
const DOMAIN_GROUP_NAMES: Record<number, string> = { 512: 'Domain Admins', 513: 'Domain Users', 514: 'Domain Guests', 515: 'Domain Computers' };

/** A name for an account in a message: its English name, else "account <sid>". */
export function windowsAccountName(sid: string): string {
  const known = WINDOWS_ACCOUNT_NAMES[sid];
  if (known) return known;
  const rid = /^S-1-5-21-\d+-\d+-\d+-(\d+)$/.exec(sid)?.[1];
  const group = rid ? DOMAIN_GROUP_NAMES[Number(rid)] : undefined;
  return group ?? `account ${sid}`;
}

/**
 * A path whose privacy Soldeck could not establish. `known_open`: others can read it and it could not be
 * changed. `cannot_tell`: who can read it could not be found out (a drive without access lists or modes,
 * icacls or whoami that do not answer). `detail` says why (no secrets).
 */
export class PathNotPrivateError extends Error {
  constructor(readonly detail: string, readonly kind: 'known_open' | 'cannot_tell' = 'known_open') {
    super(detail);
    this.name = 'PathNotPrivateError';
  }
}

/**
 * The access entries of the DACL of an SDDL string, each as its text between the brackets. A conditional entry
 * (`XA`, `XD`, ...) ends with an expression in brackets of its own, which may hold quoted strings: the brackets
 * are counted, so no entry after it is missed.
 */
function daclEntries(sddl: string): string[] {
  const start = /D:[A-Z]*/.exec(sddl);
  if (!start) return [];
  const entries: string[] = [];
  let i = start.index + start[0].length;
  while (sddl[i] === '(') {
    let depth = 0;
    let quoted = false;
    let j = i;
    for (; j < sddl.length; j++) {
      const c = sddl[j];
      if (quoted) {
        if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') quoted = true;
      else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) break;
    }
    if (depth !== 0) break; // Not closed: the rest is not read.
    entries.push(sddl.slice(i + 1, j));
    i = j + 1;
  }
  return entries;
}

/**
 * The security ids an access list (SDDL, as `icacls /save` writes it) gives any access to: every "allow" entry,
 * also one that only passes on to what is created in a folder, and one with a condition. `domainSid`: the domain
 * the domain short names (DU, DA, ...) refer to (`domainOf`); without it they stay as their short name.
 */
export function allowedSids(sddl: string, domainSid: string | null = null): string[] {
  const sids = new Set<string>();
  for (const entry of daclEntries(sddl)) {
    const fields = entry.split(';');
    const [type, , , , , account] = fields;
    if (!type || !account || !/^(A|OA|XA|ZA)$/.test(type)) continue;
    const rid = SDDL_DOMAIN_ACCOUNTS[account];
    sids.add(SDDL_ACCOUNTS[account] ?? (rid !== undefined && domainSid ? `${domainSid}-${rid}` : account));
  }
  return [...sids];
}

function firstLine(result: { stdout: string; stderr: string }): string {
  return (result.stderr || result.stdout).trim().split(/\r?\n/)[0] ?? '';
}

/** This user's security id (`whoami /user`). */
async function currentUserSid(commands: PrivacyCommands): Promise<string> {
  const user = await commands.run('whoami', ['/user', '/fo', 'csv', '/nh']);
  const sid = /"(S-1-[0-9-]+)"/.exec(user.stdout)?.[1];
  if (!user.ok || !sid) throw new PathNotPrivateError('whoami did not give this user\'s security id', 'cannot_tell');
  return sid;
}

/** The security id of `path`'s owner, or null when it cannot be read. icacls does not show it; PowerShell does. */
export async function windowsOwnerSid(path: string, commands: PrivacyCommands): Promise<string | null> {
  const literal = path.replaceAll("'", "''");
  const result = await commands.run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-Acl -LiteralPath '${literal}').GetOwner([System.Security.Principal.SecurityIdentifier]).Value`]);
  const sid = result.stdout.trim();
  return result.ok && /^S-1-[0-9-]+$/.test(sid) ? sid : null;
}

/** The accounts `path`'s access list lets in, as security ids. Throws PathNotPrivateError (cannot_tell). */
async function windowsAllowed(path: string, me: string, commands: PrivacyCommands): Promise<string[]> {
  const folder = mkdtempSync(join(tmpdir(), 'soldeck-acl-'));
  try {
    const saved = join(folder, 'acl.txt');
    const result = await commands.run('icacls', [path, '/save', saved, '/q']);
    let text = '';
    try {
      // icacls writes the file in UTF-16: the name of the path on the first line, its access list on the second.
      text = readFileSync(saved).toString('utf16le');
    } catch {
      text = '';
    }
    if (!result.ok || !text.includes('D:')) {
      throw new PathNotPrivateError(`icacls could not read the access list${result.ok ? '' : `: ${firstLine(result)}`}`, 'cannot_tell');
    }
    return allowedSids(text, domainOf(me));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

interface WindowsView {
  me: string;
  /** Set only when someone besides this user, SYSTEM and Administrators is in the list (it costs a PowerShell start). */
  owner: string | null;
  /** Everyone else in the list: not this user, the owner, SYSTEM or Administrators. */
  others: string[];
}

async function windowsView(path: string, commands: PrivacyCommands, me?: string, knownOwner?: string | null): Promise<WindowsView> {
  const user = me ?? await currentUserSid(commands);
  const keep = new Set([user, ...WINDOWS_KEEP]);
  const beyond = (await windowsAllowed(path, user, commands)).filter(sid => !keep.has(sid));
  if (!beyond.length) return { me: user, owner: knownOwner ?? null, others: [] };
  const owner = knownOwner !== undefined ? knownOwner : await windowsOwnerSid(path, commands);
  return { me: user, owner, others: beyond.filter(sid => sid !== owner) };
}

/**
 * Who else can read `path`, without changing anything: on Windows the security ids of every other account in
 * its access list (not this user, the path's owner, SYSTEM or Administrators), on macOS/Linux `group`/`others`
 * when its mode lets them in. Empty when it is private. Throws PathNotPrivateError (cannot_tell) when it cannot
 * be told.
 */
export async function othersWhoCanRead(path: string, commands: PrivacyCommands = systemPrivacyCommands()): Promise<string[]> {
  if (commands.platform === 'win32') return (await windowsView(path, commands)).others;
  const mode = statSync(path).mode;
  return [...(mode & 0o070 ? ['group'] : []), ...(mode & 0o007 ? ['others'] : [])];
}

/**
 * Makes an existing `path` readable by this user only (see the top of this file). `directory`: a folder, whose
 * access list on Windows also applies to what is and will be in it. Throws PathNotPrivateError: `known_open` when
 * it stays open to others, `cannot_tell` when that cannot be found out.
 */
export async function makePathPrivate(path: string, options: { directory: boolean }, commands: PrivacyCommands = systemPrivacyCommands()): Promise<void> {
  if (commands.platform !== 'win32') {
    const mode = options.directory ? 0o700 : 0o600;
    if ((statSync(path).mode & 0o077) === 0) return;
    try {
      chmodSync(path, mode);
    } catch (error) {
      throw new PathNotPrivateError((error as Error).message);
    }
    // chmod worked but the mode did not change: the drive keeps no modes (exFAT, FAT32, some network mounts).
    if ((statSync(path).mode & 0o077) !== 0) throw new PathNotPrivateError('this drive does not keep file modes, so it cannot be made private', 'cannot_tell');
    return;
  }
  const view = await windowsView(path, commands);
  if (!view.others.length) return;
  const { me, owner } = view;
  const inherit = options.directory ? '(OI)(CI)' : '';
  const keep = [me, ...(owner && owner !== me && !WINDOWS_KEEP.includes(owner) ? [owner] : []), ...WINDOWS_KEEP];
  const set = await commands.run('icacls', [path, '/inheritance:r', '/grant:r', ...keep.map(id => `*${id}:${inherit}F`)]);
  if (!set.ok) throw new PathNotPrivateError(`icacls: ${firstLine(set) || 'failed'}`);
  // What was set on the path itself (not inherited) is still there: remove it.
  let still = (await windowsView(path, commands, me, owner)).others;
  if (still.length) {
    const removed = await commands.run('icacls', [path, '/remove:g', ...still.map(sid => `*${sid}`)]);
    if (!removed.ok) throw new PathNotPrivateError(`icacls: ${firstLine(removed) || 'failed'}`);
    still = (await windowsView(path, commands, me, owner)).others;
  }
  if (still.length) throw new PathNotPrivateError(`still open to ${still.map(windowsAccountName).join(', ')}`);
}
