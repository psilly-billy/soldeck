# Pinned OpenTofu Provider and a Shared Provider Cache

**Status:** Accepted (2026-12-11).

Every OpenTofu run of the worker installs the Google provider only if its checksum is one the repository names, and the provider is downloaded once per Soldeck folder instead of once per run (decided 2026-12-11; builds on [ADR 0002](0002-hybrid-opentofu-and-gcp-apis.md)).

Before this decision, the provider version was pinned (`hashicorp/google` 7.21.0) but its checksums were not: the lock file was ignored by git, so the first `tofu init` of each preview trusted whatever the registry served and wrote the lock file from it. That provider then runs with an access token of the signed-in account. Each preview and each apply also ran in a new working folder with no provider cache, and the worker removes every `TF_*` variable from OpenTofu's environment, so even a cache a user set up was not used: every change downloaded about 38 MB at least twice and unpacked it to about 137 MB each time.

## Decision

- **Committed lock files.** `infra/opentofu/serverless-core/.terraform.lock.hcl` and `infra/opentofu/adopted-service/.terraform.lock.hcl` are in the repository. They hold the `h1:` checksum of the unpacked provider for every platform the registry publishes (Linux, macOS and Windows on Intel and ARM included) and the registry's `zh:` zip checksums.
- **Read-only init.** Every `tofu init` of the worker, for a change and for **This is mine**, runs with `-lockfile=readonly`. OpenTofu installs a provider only if its checksum is in the lock file and never changes the file. A working folder gets the module's lock file; a folder for a module without one is refused before anything runs.
- **A plan is applied with the lock file it was made with.** OpenTofu stores the lock file of the planning folder inside the saved plan file and applies a plan only when the folder's lock file names exactly the same checksums: a lock file with more checksums (the committed one, against a plan an older Soldeck made with a lock file of one platform) is refused as "Inconsistent dependency lock file", and so is one with fewer. So the worker reads the lock file out of the saved plan (a zip archive) and writes it into the apply folder before `init`, for a change and for **This is mine**. The lock file is also saved in every plan bundle; it is used only if the plan file holds none, and the committed one only if neither does.

  Measured with OpenTofu 1.13.9 (`tofu apply` of a saved plan, `init -lockfile=readonly` before it):

  | Plan made with | Applied with | Result |
  | --- | --- | --- |
  | a lock file of one platform (an older Soldeck) | the committed lock file (all platforms) | refused: Inconsistent dependency lock file |
  | a lock file of one platform | the lock file read from the plan | applied |
  | the committed lock file | a lock file of one platform | refused: Inconsistent dependency lock file |
  | the committed lock file | the committed lock file | applied |
  | the committed lock file | the same checksums without the header comment | applied |

  A plan an older Soldeck made is therefore applied with the lock file it was made with, whose checksums OpenTofu recorded from the registry at that time, not with the committed one. A new plan is made with the committed lock file.
- **One cache per Soldeck folder.** `init` gets `TF_PLUGIN_CACHE_DIR=<Soldeck folder>/.local/opentofu-providers`, set by Soldeck. The user's own `TF_PLUGIN_CACHE_DIR` is still never passed. No other command gets it: they use what `init` linked into the working folder.
- **One `init` at a time.** OpenTofu does not make writes to its cache safe for parallel use. The worker runs one `init` per cache folder at a time: inside the process by a queue, and between processes by a lock folder `.soldeck-init.lock` made with `mkdir` (which either creates it or fails, atomically). The owner file in it records the process id, a random id of the worker process and a time, and the holder rewrites the time every 5 seconds while its `init` (and a repair with a second `init`) runs. A waiter takes the lock over when its process has ended, when its process id is the waiter's own (a crashed worker whose id came back), or when its time is more than 60 seconds old (a process id another program now uses). A take-over happens while holding a second folder, `.soldeck-init.takeover`, made with `mkdir` too, and checks again inside it, so of two waiters only one removes the lock. A holder removes the lock only while its own id is in it. A waiter says once, after 5 seconds, which process it waits for, and a stopped change stops waiting at once. `plan` and `apply` still run in parallel.

  Not chosen: an operating-system file lock that ends with the process. Node.js has no portable exclusive file lock without a native module, and the lease above bounds the wait after a crash to about a minute.
- **A damaged cache repairs itself.** OpenTofu checks a cached provider against the lock file and refuses one that does not match, but does not fix it. When `init` fails, the worker hashes each cached provider the lock file names, removes the ones that match no checksum, and runs `init` once more if it removed any. Otherwise the first error stands.

Not chosen: a read-only provider mirror (`-plugin-dir`, or a mirror in the OpenTofu settings file). It must be filled by a separate download step, makes every `init` fail when it lacks a provider, and would replace the user's own OpenTofu settings file, which the worker leaves alone.

## Consequences

- After a worker crash in the middle of an `init`, another Soldeck process on the same folder waits up to about a minute before it takes the lock over.
- A provider download that does not match is refused and nothing runs; the message names the lock file. Changing the provider version means running `tofu providers lock` for all platforms in both modules (see CONTRIBUTING.md).
- Measured with OpenTofu 1.13.9 on Windows: `tofu init` took 5.6 to 6 seconds with the download and 0.7 seconds with the cache, and works without network once the cache holds the provider.
- `.local/opentofu-providers` holds about 137 MB per platform and provider version. It can be deleted while no change is running; the next change downloads again. A running preview or apply uses the provider through a link OpenTofu made into it, and the `init` lock is in it, so deleting it then makes that change fail.
- After a repair, a command of another run that linked to the removed copy (the working folder links to the cache) can fail once with OpenTofu's own message. This happens only after a cached copy was damaged.
