// A small world for the updater's git tests: an "official" bare repository with signed release tags, made with
// real git and real ssh-keygen, and an installed clone of it. Nothing is fetched from the network.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findSshKeygen, RELEASE_PRINCIPAL } from '../scripts/soldeck/updater/git-release.mjs';

export const sshKeygen = findSshKeygen();
/** Why the tests that sign and check tags are skipped, or null when they run. */
export const skipReason = sshKeygen ? null : 'ssh-keygen (OpenSSH) is not installed on this computer, so signed tags cannot be made or checked';

/** git for the fixture only: no user or system settings, a fixed identity. */
function gitEnv(home: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  return Object.assign(env, {
    GIT_CONFIG_GLOBAL: join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Release', GIT_AUTHOR_EMAIL: 'release@example.com', GIT_COMMITTER_NAME: 'Release', GIT_COMMITTER_EMAIL: 'release@example.com',
  });
}

export interface Key { name: string; private: string; public: string }

export class GitWorld {
  readonly dir = mkdtempSync(join(tmpdir(), 'soldeck-updater-git-'));
  readonly remote = join(this.dir, 'official.git');
  readonly maker = join(this.dir, 'maker');
  readonly install = join(this.dir, 'install');
  readonly keys: Record<string, Key> = {};
  private readonly env = gitEnv(this.dir);

  constructor() {
    writeFileSync(join(this.dir, 'gitconfig'), '[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
  }

  git(cwd: string, args: string[], input?: string): string {
    const result = spawnSync('git', args, { cwd, env: this.env, encoding: 'utf8', input, windowsHide: true });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout.trim();
  }

  key(name: string): Key {
    if (this.keys[name]) return this.keys[name];
    const file = join(this.dir, `key-${name}`);
    const made = spawnSync(sshKeygen!, ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', file], { encoding: 'utf8', windowsHide: true });
    if (made.status !== 0) throw new Error(`ssh-keygen failed: ${made.stderr}`);
    this.keys[name] = { name, private: file, public: readFileSync(`${file}.pub`, 'utf8').trim() };
    return this.keys[name];
  }

  /**
   * Copies an already set-up world (bare remote, maker, install) and shares its read-only SSH keys.
   * Avoids spawning ssh-keygen and git init/commit/tag/clone in every test while giving each test
   * its own isolated repositories to mutate freely.
   */
  static cloneFrom(template: GitWorld): GitWorld {
    const world = new GitWorld();
    cpSync(template.remote, world.remote, { recursive: true });
    cpSync(template.maker, world.maker, { recursive: true });
    cpSync(template.install, world.install, { recursive: true });
    Object.assign(world.keys, template.keys);
    const remoteUrl = world.remote.replaceAll('\\', '/');
    for (const repo of [world.maker, world.install]) {
      const configPath = join(repo, '.git', 'config');
      const config = readFileSync(configPath, 'utf8');
      writeFileSync(configPath, config.replace(/^(\s*url\s*=\s*).*$/m, `$1${remoteUrl}`));
    }
    return world;
  }

  /** The official repository with its first release, `version`, signed with key `a`; and the installed clone of it. */
  setUp(version: string, signers: { key: string; principal?: string }[] = [{ key: 'a' }, { key: 'b', principal: 'someone-else@example.com' }]): void {
    this.git(this.dir, ['init', '--bare', this.remote]);
    mkdirSync(this.maker);
    this.git(this.maker, ['init']);
    mkdirSync(join(this.maker, '.github'));
    writeFileSync(join(this.maker, '.github', 'allowed_signers'), `# release keys\n${signers
      .map(entry => `${entry.principal ?? RELEASE_PRINCIPAL} namespaces="git" ${this.key(entry.key).public}`).join('\n')}\n`);
    this.commitVersion(version);
    this.git(this.maker, ['remote', 'add', 'origin', this.remote]);
    this.git(this.maker, ['push', 'origin', 'main']);
    this.tag(version, { key: 'a' });
    this.git(this.dir, ['clone', '--quiet', this.remote, this.install]);
  }

  commitVersion(version: string, extra: Record<string, unknown> = {}): string {
    writeFileSync(join(this.maker, 'package.json'), `${JSON.stringify({
      name: 'soldeck', version, packageManager: 'pnpm@11.2.2', engines: { node: '^22.13.0 || ^24.0.0' }, ...extra,
    }, null, 2)}\n`);
    writeFileSync(join(this.maker, 'version.txt'), `${version}\n`);
    this.git(this.maker, ['add', '-A']);
    this.git(this.maker, ['commit', '-q', '-m', `Soldeck ${version}`]);
    return this.git(this.maker, ['rev-parse', 'HEAD']);
  }

  /**
   * Tags HEAD of the maker as `v<version>` and pushes it. `key`: sign with that key (none: an unsigned annotated tag);
   * `lightweight`: a lightweight tag; `pushAs`: the name it is pushed under in the official repository.
   */
  tag(version: string, options: { key?: string; lightweight?: boolean; pushAs?: string; commit?: string } = {}): void {
    const name = `v${version}`;
    const commit = options.commit ?? 'HEAD';
    if (options.lightweight) {
      this.git(this.maker, ['tag', name, commit]);
    } else if (options.key) {
      this.git(this.maker, ['-c', 'gpg.format=ssh', '-c', `gpg.ssh.program=${sshKeygen}`, '-c', `user.signingkey=${this.key(options.key).private}`,
        'tag', '-s', '-m', `Soldeck ${version}`, name, commit]);
    } else {
      this.git(this.maker, ['tag', '-a', '-m', `Soldeck ${version}`, name, commit]);
    }
    this.git(this.maker, ['push', '-q', 'origin', `refs/tags/${name}:refs/tags/${options.pushAs ?? name}`]);
  }

  /** A new release on main: a commit with that version, tagged (see `tag`). Answers the commit. */
  release(version: string, options: { key?: string; lightweight?: boolean; pushAs?: string; packageVersion?: string; extra?: Record<string, unknown> } = { key: 'a' }): string {
    const commit = this.commitVersion(options.packageVersion ?? version, options.extra);
    this.git(this.maker, ['push', '-q', 'origin', 'main']);
    this.tag(version, options);
    return commit;
  }

  head(cwd = this.install): string {
    return this.git(cwd, ['rev-parse', 'HEAD']);
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}
