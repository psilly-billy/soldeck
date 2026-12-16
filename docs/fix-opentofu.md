# Fix OpenTofu problems

Find what a message about OpenTofu means, and how to release OpenTofu's lock on an environment's records safely.

> **In short**
> - Soldeck needs OpenTofu only to make changes. Install it, or set `SOLDECK_TOFU_BIN` to the full path of the program.
> - A provider that does not match the lock file stops everything before it runs. Do not edit the lock file.
> - Soldeck removes its own lock on the records when its command ends, and a stopped worker's lock once it can prove nothing still runs.
> - Release a lock by hand only after making sure nothing else works on the environment.

## OpenTofu itself

OpenTofu is the program Soldeck uses to preview and apply changes. Soldeck needs it only to make changes.

| What you see | Cause and fix |
|---|---|
| "Soldeck needs OpenTofu to make changes, and the worker cannot find it. Install OpenTofu or set SOLDECK_TOFU_BIN, then restart the worker." (worker output: `The OpenTofu CLI is unavailable on this worker.`) | Install OpenTofu with `winget install OpenTofu.Tofu`, `brew install opentofu`, or on Linux the .deb or .rpm repository or `snap install --classic opentofu` (see the [install guide](https://opentofu.org/docs/intro/install/)). Or set `SOLDECK_TOFU_BIN`. Then restart Soldeck. |
| "SOLDECK_TOFU_BIN names a program that does not exist. …", "… names a program that could not be started (`<code>`). …", "… names a .cmd or .bat file. …" or "… names a drive without a folder on it (for example C:tofu.exe). …" | Set it to the full path of the program itself (`tofu.exe` on Windows, for example `C:\tools\tofu.exe`), or remove it to use `tofu` from `PATH`, then restart Soldeck. A path that starts with a slash and names no drive is read on the drive of the Soldeck folder. `pnpm doctor` shows the same sentence. |
| "OpenTofu could not be started (`<code>`). …" | The `tofu` found on `PATH` cannot be run. Reinstall OpenTofu, or set `SOLDECK_TOFU_BIN` to the full path of the program. |
| "OpenTofu `<step>` timed out: it ran longer than 90 minutes and was stopped, together with the programs it started. …" | A command that can still succeed always ends well within 90 minutes (its access token lasts one hour at most), so this one was stuck. Soldeck stopped it and removed the lock it had taken on the records. Look at the resource in the Google Cloud console, then try again. A change that had started applying waits for recovery. |
| "OpenTofu init failed: … the current package for registry.opentofu.org/hashicorp/google … doesn't match any of the checksums previously recorded in the dependency lock file" | The provider OpenTofu downloaded is not the one `infra/opentofu/*/.terraform.lock.hcl` names, so nothing ran. Do not edit the lock file. The usual cause is a proxy or security product that replaces downloads; check it, then, while no change is running, delete `.local/opentofu-providers` in the Soldeck folder and try again. If you changed the provider version yourself, see [CONTRIBUTING.md](../CONTRIBUTING.md#changing-the-opentofu-provider-version). |
| "The OpenTofu module has no provider lock file (.terraform.lock.hcl) …" | A file of the Soldeck folder is missing. Get it back with `git checkout -- infra/opentofu`, or download Soldeck again. |
| "OpenTofu … Inconsistent dependency lock file" when a change is applied | The saved preview has no readable lock file in it, so it cannot be applied. Discard the change and make a new preview. |
| Worker output: "Waiting for another Soldeck process (process 1234) to finish preparing OpenTofu with the provider cache (…/.local/opentofu-providers/.soldeck-init.lock). A lock its process no longer renews is taken over after 60 seconds." | Another worker of this Soldeck folder is running `tofu init`, and only one may use the provider cache at a time. Usually it finishes within seconds. If that worker crashed, this one takes over within about a minute. If it waits longer, find process 1234 and let it finish or stop it. Do not delete the lock folder by hand. |
| Worker output: "Removed 1 damaged provider download(s) from Soldeck's OpenTofu provider cache; downloading again." | Information only. A cached provider no longer matched the lock file (for example a download cut off). The worker downloaded it again; the change goes on. |
| "This plan was made while Soldeck signed in to Google Cloud with a sign-in file, and Soldeck now signs in without one. …" | The sign-in changed between the preview and the apply. Nothing was read or changed. Preview the change again, then apply the new preview. |
| "The OpenTofu backend lock is held. … its lock ID is `<ID>`. …" (in the app: "The lock on this environment's records is still held. …") | Somebody holds OpenTofu's lock on this environment's records. See [the next section](#opentofus-lock-on-the-records-is-held). |

## OpenTofu's lock on the records is held

Before OpenTofu previews or changes an environment, it puts a lock object, `default.tflock`, next to that environment's records in the records bucket. While it is there, no other Soldeck run and no OpenTofu run by hand can change those records.

Soldeck removes its own lock as soon as its OpenTofu command ends, also when Soldeck had to stop the command (a cancel, the 90-minute limit). It removes only a lock that this command took, and only if nobody replaced it since.

When the worker itself was stopped (a crash, a power cut, Task Manager), the next worker of the same install on the same computer removes the lock it left, once it can prove nothing of that command still runs. For this Soldeck keeps a note of each lock it holds in `.local/tofu-lock-holders`, with the process numbers of the worker and of OpenTofu. The proof is either:

- the computer was restarted since the note was written (Soldeck compares the system's boot ID, never the clock), and no process with a number from the note runs now; or
- neither the stopped worker nor its OpenTofu runs any more.

When Soldeck cannot write that note, it does not start OpenTofu at all. After a removal the worker log says "Soldeck removed the lock (lock ID …) a stopped Soldeck worker of this install left on its records".

A lock stays in these cases:

- **Another program holds it**: another Soldeck worker on the same environment, or OpenTofu run by hand against the same records. Wait until it has finished.
- **Soldeck cannot prove its program has stopped**: the lock was taken by another install or on another computer, by an older Soldeck version, or the worker stopped in the very moment it started OpenTofu. While the OpenTofu a stopped worker started still runs, the message says "Soldeck's own record on this computer says that OpenTofu (process N) … is still running". Wait until it has ended (within 90 minutes), or restart the computer.
- **`tofu` is a launcher**: Soldeck notes the number of the program `tofu` names. When that is a launcher that starts the real OpenTofu as a child (a Scoop or Chocolatey shim on Windows), ending the launcher may leave OpenTofu running. The installers use winget and Homebrew, which start OpenTofu directly.
- **The connection dropped** while Soldeck removed its lock. If the worker still runs, its next preview, apply or check of these records removes that exact lock.
- **OpenTofu's own lock while there are no records yet**: OpenTofu takes it for the moment it writes the first, empty records of a new environment. If Soldeck stopped OpenTofu in exactly that moment, that lock stays.

When an environment's records are removed (after its teardown, or when its application is deleted), the lock object goes with them. Do not run OpenTofu by hand against an environment you are removing.

The message says who took the lock (a Soldeck worker or an OpenTofu command, on this computer or another), when, its lock ID, and the lock object's address (`gs://<bucket>/<folder>/default.tflock`). To release it:

1. Make sure nothing is working on this environment: no other Soldeck worker running a change on it (check **System health** and the environment's changes) and no OpenTofu that you or a script started. Releasing a lock that a running program holds can damage the records.
2. On the change or teardown that waits for recovery, tick "Nothing else is working on this environment right now." and choose **Release the lock and check again**. When Soldeck's note says the OpenTofu of a stopped worker may still run, the box says so first. Soldeck releases exactly the lock the message names, only if nobody took a new one meanwhile, and then checks the change again.
3. Without a change or teardown that waits (for example when a preview or a **This is mine** claim stopped on the lock), release it by hand, then start again. Use one of:
   - The Google Cloud console: open the project's records bucket (**Cloud Storage → Buckets**), go to the folder the message names, open `default.tflock` and check that its generation is the lock ID from the message. Then delete it. If the generation differs, somebody took a new lock: start again at step 1.
   - The command line, which checks the generation for you: `gcloud storage rm gs://<bucket>/<folder>/default.tflock --if-generation-match=<lock ID>`.
   - `tofu force-unlock -force <lock ID>` in a folder set up for that bucket and prefix. OpenTofu deletes the object only if its generation is still that lock ID.

## Related pages

- [Fix a problem](troubleshooting.md): find your message, and `pnpm doctor`.
- [Fix a change that waits or failed](fix-changes.md): changes that stopped in the middle, and teardowns.
- [Soldeck internals](internals.md): the provider cache and the locks in detail.
- [Contributing](../CONTRIBUTING.md#changing-the-opentofu-provider-version): changing the provider version.
