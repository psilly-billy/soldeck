# Releasing Soldeck

Maintainer guide for cutting a Soldeck release, verifying the draft release, and configuring GitHub repository protections once public.

> **In short**
> - Open a release pull request that bumps the version in `package.json` and updates `CHANGELOG.md`, then merge it to `main` via squash PR after CI passes.
> - The release workflow does the rest by itself: it waits for CI on that commit, creates and signs the `vX` tag, checks the signature, pushes the tag and creates a draft GitHub release. You never tag by hand.
> - Rehearse the update on Windows and one POSIX system (macOS or Linux) before publishing the draft release.
> - Never reuse, delete or re-point a published release tag.

## Before you start

- The `release` environment secret `RELEASE_SIGNING_KEY` holds the private SSH key the workflow signs with, and [`.github/allowed_signers`](../.github/allowed_signers) lists the public keys Soldeck accepts. Both are set up once; see [Signing keys](#signing-keys).
- Ensure your local `main` branch is clean and up to date with `origin/main`.
- Confirm all intended changes are already on `main` and CI is green. Features get there through [a promotion of `nightly`](#promoting-nightly-to-main).

## Promoting nightly to main

Features are merged into `nightly` first ([Branches and pull requests](../CONTRIBUTING.md#branches-and-pull-requests)). When you have tried what is on `nightly` and want it on `main`:

1. **Open a pull request from `nightly` into `main`.** Title it for what it brings, and list the features in the description. Do not delete the `nightly` branch when it merges.

   ```sh
   gh pr create --base main --head nightly
   ```

2. **Wait for CI, then merge it using Squash and merge.** `main` gets one commit that holds everything `nightly` had.

3. **Move `nightly` to that commit.** After a squash, `nightly` and `main` hold the same files but different commits. Check that the files are the same, then move `nightly`:

   ```sh
   git fetch origin
   git diff --quiet origin/main origin/nightly && git push --force-with-lease=nightly:origin/nightly origin origin/main:nightly
   ```

   If `git diff` finds a difference, something was merged into `nightly` after the promotion: nothing is pushed. Promote again first, so that no work is lost.

   CI does not run again for this push: the commit was already checked on `main`, and a second run could only add a failure of its own to the commit's status (the `gate` job in `.github/workflows/ci.yml`).

4. **Bring open pull requests up to date.** A pull request against `nightly` that was opened before the promotion shows the promoted changes as its own until its branch is updated: choose **Update branch** on it, or merge `origin/nightly` into the branch.

Moving `nightly` is the only force push in this repository, and only a repository admin can make it ([`nightly` branch ruleset](#nightly-branch-ruleset)).

## Cutting a release

1. **Create a release branch from `main`:**

   ```sh
   git checkout main
   git pull --ff-only origin main
   git checkout -b feat/release-X.Y.Z
   ```

2. **Bump the version and update the changelog:**
   - Update `"version"` in root `package.json` to the new version `X` (for example `0.1.0-alpha.2` or `0.1.0`).
   - In [CHANGELOG.md](../CHANGELOG.md), move the entries under `## Unreleased` into a new dated heading `## X — YYYY-MM-DD`, leaving an empty `## Unreleased` heading at the top.
   - Change the tag in the install steps of `README.md` and `docs/getting-started.md` to `vX` (a test fails until you do).
   - Run `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build`.

3. **Open and merge the release pull request:**
   - Open a pull request against `main`.
   - Wait for all CI checks in `.github/workflows/ci.yml` to pass and review the diff.
   - Merge the pull request to `main` using **Squash and merge**. Never push directly to `main`.

4. **Let the release workflow tag and draft the release:**
   - Merging a change to `version` in `package.json` starts `.github/workflows/release.yml` (it can also be started by hand from the Actions tab for the current `main`).
   - It checks that the version is valid and that `CHANGELOG.md` has a non-empty `## X` section, then waits (up to 40 minutes) for the CI run on that exact commit and stops if CI did not pass.
   - It creates the annotated tag `vX`, signed with `RELEASE_SIGNING_KEY` as "Soldeck Release", verifies it against `.github/allowed_signers`, and pushes it. It never makes an unsigned tag: a missing secret or an empty `allowed_signers` stops it.
   - It creates a **draft** GitHub release from the changelog section. Versions containing a hyphen (such as `0.1.0-alpha.2`) are marked as prereleases.
   - It is safe to run again by hand. If an earlier run pushed the tag but stopped before the release, a new run makes no tag: it checks the existing tag's signature against `.github/allowed_signers` and drafts the release from it. If the tag and its release both exist, it does nothing.

5. **Rehearse the upgrade:**
   - Test upgrading an existing Soldeck install to `vX` on Windows and on one POSIX system (macOS or Linux), following [Upgrade Soldeck](upgrading.md).
   - Verify `pnpm doctor`, `pnpm start`, database migrations (if any), and **Soldeck settings → Updates** after the upgrade.

6. **Publish the release:**
   - Review the draft release notes on GitHub and click **Publish release**.
   - Once published, the tag is permanent and Soldeck installs will see it on their next update check.

## Rehearse the Update button against a draft release

The Update button offers only releases in the kept update check, and GitHub does not list a draft to anyone who is not signed in. To try the button before you publish, use a throwaway install: a clean clone of the official repository on the previous release, started with `pnpm start`.

1. Stop that install (Ctrl-C).
2. Read GitHub's current ETag of the release list. Send the same request Soldeck sends, without signing in:

   ```sh
   curl -sI -H "Accept: application/vnd.github+json" -H "User-Agent: soldeck-update-check" "https://api.github.com/repos/psilly-billy/soldeck/releases?per_page=20" | grep -i '^etag'
   ```

3. Open `.local/update/check.json` in that install. Set `etag` to the value from step 2, exactly as printed. In JSON its inner quotes need a backslash, for example `"etag": "W/\"0a1b...\""`. Keep `checkedAt`: Soldeck sends the ETag only when both are there. Add the draft to `releases`, in the same form as the entries already there: `tag` (`vX`), `version` (`X`), `prerelease` (`true` for a version with a hyphen), `publishedAt` (any ISO time) and `notes` (paste the draft's notes, including a `soldeck.minAutoUpdateFrom` line if it has one). Leave out `draft`, or set it to `false`: a draft entry is dropped.
4. Run `pnpm start` and open **Soldeck settings → Updates**. Click **Update to X**.

Why the ETag matters: when you click the button, `pnpm start` asks GitHub for the list again before it starts. Without the ETag, GitHub sends the list without the draft, Soldeck keeps that list, and the update is refused. With the ETag, GitHub answers "not changed" (HTTP 304) and Soldeck keeps the list with your entry. If the list on GitHub changes in between (a release is published or edited), the ETag no longer matches: read it again and repeat step 3.

The updater fetches the signed tag `vX`, which the release workflow pushed before it made the draft, so the rest of the update runs as it will for everyone. Delete the throwaway install afterwards.

## Releases that must be installed by hand

When a release cannot be reached by the **Update** button from older versions (for example, it needs a manual step between versions), set the oldest version that may update to it from the app in the release's `package.json`:

```json
"soldeck": { "minAutoUpdateFrom": "0.3.0" }
```

That one setting is enough. The release workflow copies it into the top of the draft release notes as a hidden line, `<!-- soldeck.minAutoUpdateFrom: 0.3.0 -->`, which installs read before they offer the button; installs older than that version show **Update by hand** instead. Do not remove the line when you edit the draft. The updater checks `package.json` again at the signed tag before it changes anything, so an install that missed the line still refuses.

## Version and changelog rules

| Rule | Details |
|---|---|
| Semver format | Use `MAJOR.MINOR.PATCH` for stable releases and `MAJOR.MINOR.PATCH-<prerelease>` (such as `0.1.0-alpha.2`) for prereleases. |
| Tag format | Tags must be `v<version>` matching `^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$` and must match `"version"` in root `package.json`. Other tags are ignored by the update check. |
| Channels | Versions with a hyphen are marked as GitHub prereleases and reach installs on the `prerelease` channel (`SOLDECK_UPDATE_CHANNEL=prerelease`, the default on prerelease builds). Stable versions reach both `stable` and `prerelease` installs. |
| Changelog heading | Every release must have a matching `## <version> — <YYYY-MM-DD>` section in [CHANGELOG.md](../CHANGELOG.md) summarizing user-facing changes and any manual upgrade steps. |
| Immutability | Never move or delete a published tag. If a problem is found after publishing, cut a new patch or prerelease version. |

## GitHub repository rulesets (enable once public)

Before making the repository public, configure the following rulesets and repository settings in GitHub:

### `main` branch ruleset

- **Require a pull request before merging** (0 required approvals while there is a single maintainer; raise to 1+ when additional maintainers join).
- **Require status checks to pass** (up to date before merging) for all six CI checks from `.github/workflows/ci.yml`:
  1. `Decide whether to check` (the `gate` job: runs on every pull request so the five checks below always run before a merge, and skips duplicate runs only when `nightly` is moved to `main`'s already-checked commit)
  2. `Typecheck, build and test (Node 22)`
  3. `Typecheck, build and test (Node 24)`
  4. `Typecheck, build and test on Windows (Node 24)`
  5. `Dependency audit`
  6. `OpenTofu modules`
- **Require linear history** (pairs with squash-only merges).
- **Block force pushes** and **block branch deletion**.
- **No bypass actors** (even repository admins go through pull requests and CI).

### `nightly` branch ruleset

- **Require a pull request before merging**, squash only, 0 required approvals.
- **Require status checks to pass**: the same six CI checks as `main`.
- **Block force pushes** and **block branch deletion**.
- **Bypass: the repository admin role only.** The bypass exists for one thing: moving `nightly` to `main` after a promotion ([Promoting nightly to main](#promoting-nightly-to-main)). A bypass applies to every rule of a ruleset, so the rule that an admin still merges features by pull request is a rule for people here, not one GitHub enforces.
- Turn off **Automatically delete head branches** in the repository settings, or GitHub deletes `nightly` when a promotion merges. Feature branches are then deleted by hand, or with `gh pr merge --delete-branch`.

### `v*` tag ruleset

- **Restrict updates** and **restrict deletions** of `v*` tags, with no bypass actors. Do **not** restrict creation.
- Why not creation: the release workflow pushes its signed tag with the default `GITHUB_TOKEN`, and that token cannot be added as a bypass actor. A bypass also applies to every rule of the ruleset, so there is no way to let it create tags but not move or delete them. Leaving creation open is safe enough: a tag only counts once it is signed by a key in `.github/allowed_signers`, and once made it cannot be moved or deleted.

### Repository settings

- **Pull requests:** allow **Squash merging** only; leave **Automatically delete head branches** off (otherwise GitHub deletes `nightly` when a promotion merges).
- **Actions:** set default `GITHUB_TOKEN` permissions to **Read repository contents and packages permissions**; require approval for workflows from first-time or outside-fork contributors.
- **Code security:** enable **Secret scanning** with **Push protection**, **Dependabot alerts** and security updates, and **Private vulnerability reporting** (matching [SECURITY.md](../SECURITY.md)).

## Signing keys

Release tags are signed so that Soldeck's updater can verify them: Soldeck's in-app updater installs only tags signed by a key in `.github/allowed_signers` (each line `soldeck-release@users.noreply.github.com namespaces="git" ssh-ed25519 AAAA...`).

- **CI key:** its private half is the `release` environment secret `RELEASE_SIGNING_KEY`; it exists nowhere else.
- **Backup key:** a second key, kept offline by the maintainer, is also listed. If the CI key is lost or exposed, put the backup key in the secret, remove the old public key from `allowed_signers` in a pull request, and make a new backup key. Installs trust the `allowed_signers` of the version they run, so keep the backup key listed in every release.
- **The key lives in the `release` environment.** The release job runs in the GitHub environment `release`, whose deployment branch rule allows `main` only, and `RELEASE_SIGNING_KEY` is an environment secret there (not a repository secret). A workflow on any other branch cannot read the key. When you replace the CI key, set the new one with `gh secret set RELEASE_SIGNING_KEY --env release` and change its line in `.github/allowed_signers` in the same pull request, before the next release.
- Signing protects installs from tags or downloads that did not come from the release workflow. It does not protect against someone who takes over the maintainer's GitHub account, since the key is stored there.

## Related pages

- [Contributing](../CONTRIBUTING.md): branch rules, development setup and CI checks.
- [Upgrade Soldeck to a newer version](upgrading.md): how users move to a tagged release or roll back.
- [Changelog](../CHANGELOG.md): release history and `Unreleased` entries.
- [Security](../SECURITY.md): update-check disclosure and vulnerability reporting.
