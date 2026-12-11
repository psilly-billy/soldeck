/**
 * Windows' icacls, whoami and PowerShell for tests of scripts/soldeck/private-path.ts, answering as the real ones
 * do on Windows 11 (checked on a real file and folder):
 * - `whoami /user /fo csv /nh` prints `"<computer>\<user>","<SID>"`.
 * - `powershell ... (Get-Acl -LiteralPath '<path>').GetOwner([...SecurityIdentifier]).Value` prints the owner's
 *   SID and a line break (icacls /save does not write the owner).
 * - `icacls <path> /save <file> /q` writes <file> in UTF-16LE: the path's name, CRLF, its access list in SDDL
 *   (`D:AI(A;ID;FA;;;SY)...`: well-known accounts by SDDL short name such as BU, SY, BA, others by SID; `ID` marks
 *   an inherited entry, `OICI` one passed on to a folder's contents), CRLF.
 * - `/inheritance:r` drops the inherited entries; `/grant:r *<sid>:<perm>` replaces that account's explicit
 *   entries; `/remove:g *<sid>...` removes that account's allow entries. Each prints "processed file: <path>"
 *   and "Successfully processed 1 files; Failed processing 0 files".
 */
import { writeFileSync } from 'node:fs';
import type { PrivacyCommands } from '../scripts/soldeck/private-path';

export const FAKE_USER_SID = 'S-1-5-21-1-2-3-1001';
const SHORT: Record<string, string> = { 'S-1-5-32-545': 'BU', 'S-1-5-18': 'SY', 'S-1-5-32-544': 'BA', 'S-1-1-0': 'WD', 'S-1-5-11': 'AU' };
const LONG = Object.fromEntries(Object.entries(SHORT).map(([sid, short]) => [short, sid]));

/** A folder or file in a checkout that inherits "Users: read", as on a second drive. */
export const INHERITS_USERS_READ = `(A;ID;FA;;;${FAKE_USER_SID})(A;ID;0x1200a9;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;BA)`;
/** Already private: only this user, SYSTEM and Administrators. */
export const PRIVATE = `(A;;FA;;;${FAKE_USER_SID})(A;;FA;;;SY)(A;;FA;;;BA)`;

export interface FakeWindows {
  commands: PrivacyCommands;
  calls: string[][];
  /** The access list of `path` (default: the last path icacls was run on) as `icacls /save` would write it now. */
  acl(path?: string): string;
}

export function fakeWindows(options: {
  acl?: string; refuse?: '/grant:r' | '/remove:g';
  /** The account running (whoami); default FAKE_USER_SID. */
  me?: string;
  /** The path's owner (PowerShell Get-Acl); default the account running. Null: PowerShell fails. */
  owner?: string | null;
  /**
   * A drive without access lists (exFAT, FAT32): modelled as an icacls that fails and writes no file. Not checked
   * on a real exFAT drive; private-path.ts treats a failure and a saved file without `D:` alike.
   */
  noAccessLists?: boolean;
} = {}): FakeWindows {
  const calls: string[][] = [];
  const me = options.me ?? FAKE_USER_SID;
  const owner = options.owner === undefined ? me : options.owner;
  const domain = /^(S-1-5-21-\d+-\d+-\d+)-\d+$/.exec(me)?.[1];
  // Domain groups of the account's own domain are written by short name too.
  const domainLong: Record<string, string> = domain ? { DU: `${domain}-513`, DA: `${domain}-512` } : {};
  // One access list per path, each starting as `options.acl`.
  const initial = [...(options.acl ?? INHERITS_USERS_READ).matchAll(/\([^)]*\)/g)].map(match => match[0]);
  const lists = new Map<string, string[]>();
  let last = '';
  const listOf = (path: string) => { last = path; if (!lists.has(path)) lists.set(path, [...initial]); return lists.get(path)!; };
  const sidOf = (ace: string) => { const account = ace.slice(1, -1).split(';')[5]!; return LONG[account] ?? domainLong[account] ?? account; };
  const processed = (path: string) => ({ ok: true, stdout: `processed file: ${path}\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`, stderr: '' });
  const commands: PrivacyCommands = {
    platform: 'win32',
    run: async (program, args) => {
      calls.push([program, ...args]);
      if (program === 'whoami') return { ok: true, stdout: `"pc\\someone","${me}"\r\n`, stderr: '' };
      if (program === 'powershell') {
        return owner ? { ok: true, stdout: `${owner}\r\n`, stderr: '' } : { ok: false, stdout: '', stderr: 'Get-Acl : Attempted to perform an unauthorized operation.' };
      }
      const [path, operation, ...rest] = args;
      let aces = listOf(path!);
      if (options.noAccessLists) return { ok: false, stdout: '', stderr: `${path}: The parameter is incorrect.\r\nSuccessfully processed 0 files; Failed processing 1 files` };
      if (operation === '/save') {
        writeFileSync(rest[0]!, Buffer.from(`${path!.replace(/^.*[\\/]/, '')}\r\nD:AI${aces.join('')}\r\n`, 'utf16le'));
        return { ok: true, stdout: '', stderr: '' };
      }
      if (options.refuse && args.includes(options.refuse)) return { ok: false, stdout: '', stderr: `${path}: Access is denied.` };
      if (operation === '/inheritance:r') {
        aces = aces.filter(ace => !/^\([A-Z]+;[A-Z]*ID/.test(ace));
        const grants = rest[0] === '/grant:r' ? rest.slice(1) : [];
        for (const grant of grants) {
          const [, sid, inherit] = /^\*(S-1-[0-9-]+):((?:\(OI\)\(CI\))?)F$/.exec(grant)!;
          aces = aces.filter(ace => sidOf(ace) !== sid);
          aces.push(`(A;${inherit ? 'OICI' : ''};FA;;;${SHORT[sid!] ?? sid})`);
        }
        lists.set(path!, aces);
        return processed(path!);
      }
      if (operation === '/remove:g') {
        const sids = new Set(rest.map(item => item.replace(/^\*/, '')));
        lists.set(path!, aces.filter(ace => !sids.has(sidOf(ace))));
        return processed(path!);
      }
      return { ok: false, stdout: '', stderr: `Invalid parameter "${operation}"` };
    },
  };
  return { commands, calls, acl: (path = last) => `D:AI${(lists.get(path) ?? initial).join('')}` };
}
