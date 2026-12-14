# Troubleshooting

This page lists the problems you are most likely to see, the message Soldeck shows, and how to fix each one. Start with `pnpm doctor`.

## In short

- Run the doctor command first to check your tools, Google sign-in, database, web app and worker without changing anything.
- Startup errors usually mean a port is already in use or Docker is not running.
- Sign-in and permission errors come from Google Cloud and clear once you sign in again or get the needed role.
- Soldeck prints its output to the terminal where you started it. The only log file is the output of the web app's build.

## Start with `pnpm doctor`

Running `pnpm doctor` changes nothing. It prints one line per check, marked `[ ok ]`, `[warn]`, `[FAIL]` or `[skip]`, with the fix under each line that needs one. At the end it prints a summary such as "9 ok, 1 warning, 0 failed", and exits with an error if any check fails.

| Section | What it checks |
|---|---|
| Tools | Node.js (24, or 22.13 or later in the Node 22 line), pnpm (11), Docker with Compose v2 and a running daemon (a Docker that does not answer within 90 seconds is reported as such, not as stopped), the Google Cloud CLI, and OpenTofu. Warnings and failures say whether the tool is required to run Soldeck, needed before connecting a GCP project, or needed only to deploy. |
| Google sign-in | Which Google account Soldeck acts as, or that you are not signed in yet. |
| Database | Whether the database answers, its schema version compared with what this checkout expects, the install id, and whether the database looks restored or copied. For the bundled database also whether it still has the password of older versions, and that its container listens on this computer only. |
| Web app and worker | Whether the web app answers on its port, and whether the worker has reported in recently. |
| GCP project | Runs only with `pnpm doctor --project <project-id>`. Checks what your Google account can do in that project. Read-only. |

**System health** at the bottom of the sidebar shows part of the same in the app: **PostgreSQL**, **Schema version**, **Background worker**, **Authentication** and **Google sign-in**. It refreshes every 30 seconds.

## Starting Soldeck

| What you see | Cause and fix |
|---|---|
| `Port 3000 is already in use. Set SOLDECK_WEB_PORT to a free port in .env, or run pnpm start --port <free port>.` (from `pnpm start`) | Another program uses the web port. Follow the steps in the message. |
| `Soldeck is already running at http://127.0.0.1:3000.` | Another `pnpm start` of Soldeck already answers on that port. Use it, or stop it first. |
| `Soldeck could not be built (exit code N)` (from `pnpm start`) | The build of the web app failed. The lines above the message and `.local/logs/web-build.log` say why. Run `pnpm install`, then `pnpm start`. If you changed files in the Soldeck folder, undo the change. |
| `Soldeck listens on …, which other computers can reach.` | The web app was started with another `--hostname`. Stop it and start it with `pnpm start`. Until then it closes every connection that does not come to `127.0.0.1` or `::1`. |
| Docker reports that port 5439 is already allocated, or `pnpm doctor` says the database port is "already in use by another program or another Soldeck checkout" | Another program uses the database port, and this folder's settings do not sign in to it. If it is the database this folder should use, fix its password in `.env` (`SOLDECK_DB_PASSWORD`, or `DATABASE_URL`). Only if this folder should get a separate, new and empty database, add `SOLDECK_DB_PORT=<free port>` to `.env`, then run `pnpm setup:local` and `pnpm start` again. |
| "Database port 5439: in use by the PostgreSQL container of the Compose project "..." in <folder>" or "Compose project: the Compose project "..." belongs to <folder>" | This folder uses the database container of another Soldeck folder. When this folder's settings sign in to it, that is fine: `pnpm setup:local` here neither starts nor changes it. Change its password from the folder that owns it (stop every Soldeck that uses it, then `pnpm setup:local` there), then copy the `SOLDECK_DB_PASSWORD` line from that folder's `.env` into this one's (or the new password into `DATABASE_URL`). When the settings do not sign in, copy that line first. Do not move to another port for this: that gives this folder a new, empty database. |
| "Database port 5439: in use; Docker did not answer within 90 seconds, so it is not known whose database that is" | Docker is busy or starting. Run the command again once Docker answers. Do not change `SOLDECK_DB_PORT` for this. `pnpm setup:local` then says "Setup is not complete" and leaves the database as it is; Soldeck can run. |
| "DATABASE_URL: is set but empty" | `.env` (or your shell) has `DATABASE_URL=` with nothing after it. Delete the whole line to use the bundled database, or give it a full `postgres://` address. |
| `PostgreSQL is not running on 127.0.0.1:5439. Run pnpm setup:local first.` | The database container is not up. Start Docker, then run `pnpm setup:local`. |
| "installed but the Docker daemon is not running" | Start Docker Desktop (Linux: `sudo systemctl start docker`), then run the command again. |
| "`docker info` did not answer within 90 seconds" or "`docker compose version` did not answer within 90 seconds" | Docker is running but busy, or still starting. This is not the same as stopped. While the database already answers on its port, `pnpm doctor` shows it as a warning and Soldeck can run. If it lasts, restart Docker Desktop (Linux: `sudo systemctl restart docker`). |
| `pnpm doctor`: "Database password: the bundled database still has the password of older versions" | Your install is from before each install had its own database password, so its database still has the password that is the same on every computer. Run `pnpm setup:local`: it changes the database's password to a random one, writes it to `.env` as `SOLDECK_DB_PASSWORD`, and keeps your data. Restart Soldeck afterwards. If `DATABASE_URL` in `.env` names the bundled database with that old password, remove `DATABASE_URL` first. |
| `pnpm doctor`: "cannot connect to 127.0.0.1:5439/soldeck (password authentication failed for user "soldeck")" | The password in `.env` (`SOLDECK_DB_PASSWORD`) is not the database's password, for example after a `pnpm setup:local` that was stopped half way, or after `SOLDECK_DB_PASSWORD` was changed by hand. Run `pnpm setup:local`: when the database still has the old shared password, it gives it the one in `.env`. |
| `pnpm setup:local`: "Database password: the database takes neither the password of older versions nor a new one" or "the database does not take the password in .env" | The database's password was changed outside Soldeck. Nothing was changed. If you know it, set `SOLDECK_DB_PASSWORD=<that password>` in `.env`; otherwise change it from inside the container (`docker compose exec postgres psql -U soldeck -d soldeck`, then `\password soldeck`) to the value of `SOLDECK_DB_PASSWORD`. Then run `pnpm setup:local` again. |
| `pnpm setup:local`: "could not change the database password (...); nothing was changed" or "could not sign in to the database to check its password (...)" | Nothing was changed: `.env` is as it was and Soldeck keeps working with the old password. Setup writes the new password to `.env` only after the database has it. Fix the cause it names, then run `pnpm setup:local` again. |
| `pnpm setup:local`: "Database password: not changed while Soldeck is running" | The password changes only while Soldeck is stopped, because its open connections hold the old one. Stop Soldeck (Ctrl+C where `pnpm start` runs), run `pnpm setup:local` again, then start Soldeck. |
| `pnpm setup:local`: "... putting the old one back failed ..." or "... signing in with it could not be tried ..." | The database was given the new password and `.env` holds it, so the two agree. Run `pnpm doctor` to check that Soldeck signs in. |
| `pnpm doctor`: "Database address: this checkout's PostgreSQL container listens on 0.0.0.0:..." | The container was created by hand or from an edited `docker-compose.yml`, and other computers on your network may reach it. Run `pnpm setup:local` to recreate it on 127.0.0.1 only; the data stays. |
| "permission denied on the Docker socket" (Linux) | Run `sudo usermod -aG docker $USER`, log out and back in (or run `newgrp docker`), then run `pnpm setup:local` again. Or skip Docker and set `DATABASE_URL` to a PostgreSQL you already have. |
| `the Compose project "..." belongs to another checkout` | Two copies of Soldeck share a Compose project name. Give this copy its own `COMPOSE_PROJECT_NAME`, `SOLDECK_DB_PORT` and `SOLDECK_WEB_PORT` in `.env`. See [Settings](settings.md#running-a-second-copy). |
| `Soldeck is up at ... but reports "...". Run pnpm doctor to see why.` | The web app answers, but the database, schema or worker has a problem. Run `pnpm doctor`. |

## Signing in

| What you see | Cause and fix |
|---|---|
| "The gcloud command is not installed on this computer, or it is not on the PATH. Install the Google Cloud CLI, then try again." | Install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install), then click **Sign in with Google** again. |
| `Soldeck is not signed in to Google. Open Soldeck and click "Sign in with Google".` | Nobody is signed in. Open Soldeck and click **Sign in with Google**. |
| `Your Google sign-in has expired or was revoked. Open Soldeck and click "Sign in with Google" again.` | Sign in again. Some organisations require a fresh Google sign-in every few hours; the fix is the same. |
| "Soldeck could not reach Google to refresh your sign-in. Check the internet connection and try again." | Soldeck could not reach Google. Check your internet connection. |
| "Google is now signed in as ... Check the account and try again." | gcloud on this computer switched to another account. Confirm the account in Soldeck, or sign in with the one you want. |
| Soldeck signs in as the wrong account | Check whether `GOOGLE_APPLICATION_CREDENTIALS` is set in your environment or `.env`. When set, Soldeck uses that file instead of your gcloud sign-in. Otherwise click **Use a different account** on the sign-in screen. |
| "GOOGLE_APPLICATION_CREDENTIALS points to ..., which does not exist." | Fix or remove that setting, then sign in with Google in Soldeck. |
| A project you added is missing | Soldeck shows a project only while the signed-in account can reach it. See [Signing in](signing-in.md#each-account-sees-its-own-projects). |
| "Google Cloud does not show the project ... to your Google account." when adding a project | Google gives this same answer for a misspelled project ID, a project that does not exist (or was deleted for good) and a project your account has no role in, so Soldeck cannot tell which. Check the spelling, and that your account has a role in the project (Viewer is enough to add it). Nothing was added. |
| A project you can no longer reach still counts in **Settings → Projects you can no longer reach** | Ask the project's owner for access again, or type its project ID there and choose **Disconnect**. Projects your account reached before are listed there by ID. See [Projects](projects.md#projects-you-can-no-longer-reach). |
| "Soldeck could not ask Google Cloud about the project ... just now, so nothing was disconnected." | Soldeck disconnects only on an answer Google gives right then. Check the internet connection and that you are still signed in, then try again. |

While nobody is signed in, the app shows "Background work is paused until you sign in." and queued work waits. It starts on its own once you sign in.

## Making changes

| What you see | Cause and fix |
|---|---|
| "Your Google account doesn't have `<permission>` in `<project>`." | Google refused the action for your account. Ask someone who manages the project's access to grant you a role with that permission, then click **Check my access again**. |
| "Soldeck needs OpenTofu to make changes, and the worker cannot find it. Install OpenTofu or set SOLDECK_TOFU_BIN, then restart the worker." (in the worker's output: `The OpenTofu CLI is unavailable on this worker.`) | Install OpenTofu with `winget install OpenTofu.Tofu`, `brew install opentofu`, or on Linux use the .deb or .rpm repository or `snap install --classic opentofu` (see the [install guide](https://opentofu.org/docs/intro/install/)). Or set `SOLDECK_TOFU_BIN`. Then restart Soldeck. |
| "SOLDECK_TOFU_BIN names a program that does not exist. …", "… names a program that could not be started (`<code>`). …", "… names a .cmd or .bat file. …" or "… names a drive without a folder on it (for example C:tofu.exe). …" | The setting does not point at the OpenTofu program. Set it to the full path of the program itself (`tofu.exe` on Windows, for example `C:\tools\tofu.exe`), or remove it to use `tofu` from `PATH`, then restart Soldeck. A path that starts with a slash and names no drive is read on the drive of the Soldeck folder. `pnpm doctor` shows the same sentence. |
| "OpenTofu could not be started (`<code>`). …" | The `tofu` found on `PATH` cannot be run. Reinstall OpenTofu, or set `SOLDECK_TOFU_BIN` to the full path of the program. |
| **Add to an Environment** or **This is mine** failed with "… The worker log has the details." | Something failed that Soldeck did not foresee. The terminal where Soldeck runs has one line for that change with the cause. When Google or OpenTofu refused the change, the message itself says what they said (for example the missing permission and the resource). |
| "OpenTofu `<step>` timed out: it ran longer than 90 minutes and was stopped, together with the programs it started. …" | An OpenTofu command did not finish. A command that can still succeed always ends well within 90 minutes (the access token it is given lasts one hour at most), so this one was stuck. Soldeck stopped it and the programs it started, and removed the lock it had taken on the records. Look at the resource in the Google Cloud console, then try again. A change that had started applying waits for recovery, as any interrupted apply does. |
| "OpenTofu init failed: … the current package for registry.opentofu.org/hashicorp/google … doesn't match any of the checksums previously recorded in the dependency lock file" | The provider OpenTofu downloaded is not the one the repository names in `infra/opentofu/*/.terraform.lock.hcl`, so OpenTofu refused it and nothing ran. Do not edit the lock file. The usual cause is a proxy or security product that replaces downloads; check it, then, while no change is running, delete `.local/opentofu-providers` in the Soldeck folder and try again. If you changed the provider version in the module yourself, see "Changing the OpenTofu provider version" in [CONTRIBUTING.md](../CONTRIBUTING.md#changing-the-opentofu-provider-version). |
| "The OpenTofu module has no provider lock file (.terraform.lock.hcl) …" | A file of the Soldeck folder is missing. Get it back with `git checkout -- infra/opentofu`, or download Soldeck again. |
| Worker output: "Waiting for another Soldeck process (process 1234) to finish preparing OpenTofu with the provider cache (…/.local/opentofu-providers/.soldeck-init.lock). A lock its process no longer renews is taken over after 60 seconds." | Another Soldeck worker that uses the same Soldeck folder is running `tofu init`, and only one may use the provider cache at a time. Usually it finishes within seconds and the change goes on. If that worker crashed or was stopped by force, this one takes over within about a minute. If it waits longer, another Soldeck worker of this folder is still running and busy: look for it (process 1234 in the message) and let it finish or stop it. Do not delete the lock folder by hand. |
| "OpenTofu … Inconsistent dependency lock file" when a change is applied | OpenTofu applies a saved preview only with the lock file the preview was made with, and Soldeck reads that one out of the saved preview. Seeing this means the saved preview has no readable lock file in it, so it cannot be applied. Discard the change and make a new preview. |
| Worker output: "Removed 1 damaged provider download(s) from Soldeck's OpenTofu provider cache; downloading again." | Information only. A copy of the provider in `.local/opentofu-providers` no longer matched the lock file (for example a download cut off when the computer stopped). The worker removed it and downloaded it again; the change goes on. |
| "The OpenTofu backend lock is held. … its lock ID is `<ID>`. …" (in the app: "The lock on this environment's records is still held. …", followed by the same details) | Somebody holds OpenTofu's lock on this Environment's records. See [OpenTofu's lock on the records is held](#opentofus-lock-on-the-records-is-held) below. |
| "This plan was made while Soldeck signed in to Google Cloud with a sign-in file, and Soldeck now signs in without one. …" | The sign-in changed between the preview and the apply (for example the gcloud sign-in file was removed and Soldeck now uses the machine's own identity). Nothing was read or changed. Preview the change again, then apply the new preview. |
| "Your Google account can't use `<project>` for API quota … OpenTofu sends the quota project named in your sign-in file (quota_project_id …" | Your gcloud sign-in file names a quota project your account may not use, or that no longer exists. Pick another one with `gcloud auth application-default set-quota-project <project>`, or ask for `serviceusage.services.use` on that project. See [Known limits](known-limits.md). |
| "Soldeck could not read `<what>` (`<product>`): Google Cloud is limiting requests from your account right now (HTTP 429, a per-minute quota) …" or "… was briefly unavailable (HTTP 503) …" | Google Cloud still answered "busy" after Soldeck tried the read again for a while. The step stopped there and did nothing based on that read. Wait a minute, then try again. If it keeps happening, many things are reading the same project at once (for example several open pages or a sync); see [How it works](how-it-works.md#when-google-cloud-is-busy). |
| A dialog titled "Waiting for another change" | Another change is running in the same project. Soldeck sends your request again every 3 seconds and carries on by itself. Click **Stop waiting** to give up; nothing changes until then. See [How it works](how-it-works.md#one-change-at-a-time). |
| "A change to your GCP resources is waiting for your approval." | The environment is Protected and has a change waiting for you. Apply it first. See [How it works](how-it-works.md#approval). |
| A change stays where it is and nothing happens | The worker is not running. **System health** shows **Background worker** as Missing or Stale, and `pnpm doctor` says the worker "has never reported in" or its "heartbeat is stale". Start Soldeck with `pnpm start`, or run `pnpm worker` in a second terminal. The worker counts as running if it reported in during the last 60 seconds. |
| `[worker] Worker heartbeat could not be updated: <reason>` | The worker could not tell the database it is alive, for the reason shown (for example `connect ECONNREFUSED 127.0.0.1:5439` when the database is down, or a timeout). While it keeps failing, the line is repeated at most once a minute with how long it has failed; `Worker heartbeat is updated again` follows when it works again. A single line right after a start or a busy moment is harmless. If it keeps repeating, fix the reason, then run `pnpm doctor`. |
| `pnpm backup`: "Soldeck's database is 127.0.0.1:5439/soldeck, but this checkout's database container ..." | The database address uses the bundled port, but neither this folder's own container nor exactly one PostgreSQL container started by another Soldeck folder serves it. When another folder's container publishes that port and runs the same server that `DATABASE_URL` reaches, Soldeck backs up through it by itself; this message means none does, or more than one does, or the one that does is not the official PostgreSQL image, or Soldeck could not show it is the same server (the message says which). For a PostgreSQL image with extensions (pgvector, PostGIS and similar), install the PostgreSQL client tools: `pg_dump` on this computer backs it up through `DATABASE_URL`. Follow the lines under it: start Docker and the container (`pnpm setup:local` in the folder that owns it), or install the PostgreSQL client tools so `pg_dump` is on this computer, then run `pnpm backup` again. See [Multiple installs](multiple-installs.md). |

### OpenTofu's lock on the records is held

Before OpenTofu changes or plans an Environment, Soldeck puts a lock object next to that Environment's records in the records bucket: `default.tflock`. While it is there, no other Soldeck run and no OpenTofu run by hand can change those records.

Soldeck removes its own lock as soon as its OpenTofu command has ended, also when Soldeck had to stop the command (a cancel, the 90-minute limit, or any stop on Windows). It removes only a lock that this command took, and only if nobody has replaced it since. A lock stays in three cases:

- Another program holds it: another Soldeck worker that works on the same Environment, or OpenTofu run by hand against the same records. Wait until that program has finished, then try again.
- Soldeck itself could not remove it: the worker was stopped while the command ran, or the computer lost its connection at that moment. If the worker is still running, its next preview, apply or check of these records removes the lock (only that exact lock, by its lock ID). After a restart it does not know the lock any more, and you release it by hand.
- OpenTofu's own lock while there are no records yet: OpenTofu takes the lock itself for the moment it writes the first, empty records of a new Environment (in `tofu init`, or in a later command if the records object was removed meanwhile), and Soldeck leaves the lock to OpenTofu then. If Soldeck stopped OpenTofu in exactly that moment, that lock stays.

When an Environment's records are removed (after its teardown, or when its Application is deleted), the lock object is removed with them, whoever took it. Do not run OpenTofu by hand against an Environment you are removing.

The message says who took the lock (a Soldeck worker or an OpenTofu command, on this computer or another), when, its lock ID, and the full address of the lock object (`gs://<bucket>/<folder>/default.tflock`). To release it by hand:

1. Make sure nothing is working on this Environment: no other Soldeck worker running a change on it (check **System health** and the Environment's changes) and no OpenTofu that you or a script started. Releasing a lock that a running program holds can damage the records.
2. Release exactly the lock the message names. Either:
   - In the Google Cloud console, open the records bucket of the project (**Cloud Storage → Buckets**), go to the folder the message names, open `default.tflock`, and check that its generation is the lock ID from the message. Then delete that object. If the generation is different, somebody took a new lock meanwhile: start again at step 1.
   - Or with the Cloud Storage command line, which checks the generation for you: `gcloud storage rm gs://<bucket>/<folder>/default.tflock --if-generation-match=<lock ID>`.
   - Or, if you use OpenTofu with these records yourself, `tofu force-unlock -force <lock ID>` in a folder set up for that bucket and prefix. OpenTofu deletes the object only if its generation is still that lock ID.
3. In Soldeck, choose **Check again and continue** on the change that waits, or start the change again.

## The database

| What you see | Cause and fix |
|---|---|
| "This database was last used by a newer version of Soldeck (database schema version N; this version of Soldeck knows versions up to M). An older Soldeck cannot run on a newer database. ..." | Your code is older than the database, so the worker and `pnpm start` stop at startup. Update this copy (`git pull`, then `pnpm install`), or restore the backup you took before upgrading and run the version that made it. `pnpm doctor` reports this as "schema version N is newer than this checkout (M)". See [Upgrading](upgrading.md). |
| `pnpm doctor`: "schema version N; this checkout expects M" | The database is older than the code, which is normal after an update. Start Soldeck with `pnpm start`, and the web app and worker will bring the database up to date. |
| "This database already has 12 tables but was never set up by Soldeck, so Soldeck will not add its own tables to it. ..." | `DATABASE_URL` points at a database holding something else. Point it at an empty database, remove `DATABASE_URL` to use the bundled one, or restore a Soldeck backup into it. |
| "This database was restored or copied. Is this install replacing the original?" at the top of every page | Soldeck found that its database was restored from a backup or copied. Click **Yes, this install replaces the original** only when the original no longer runs; otherwise click **No, this is a copy**. See [Multiple installs](multiple-installs.md#after-a-restore-or-copy-one-question). |
| "Made by another Soldeck install" on an environment | Same cause, or the environment was rebuilt from another install's records copy. Every change to that environment asks you to confirm first until you answer the question above. |
| "Soldeck stopped changing … until you decide" at the top of every page | The records copy of an environment in its bucket is newer than this database (a restore from an older backup), or another running copy of this install writes it. Nothing in that environment changes until you answer the notice. See [Multiple installs](multiple-installs.md#when-soldeck-stops-changing-an-environment-until-you-decide). |

## Refused requests

These answers come from Soldeck's own web server. They protect it from other machines, other websites and other users of this computer; see [Signing in](signing-in.md#only-this-computer-and-only-you-can-reach-soldeck).

| Answer | Cause and fix |
|---|---|
| A page titled "Link this browser to Soldeck", or 401 with `code: "access_link_required"` | This browser (or script) does not carry Soldeck's access key. Press **Link this browser** and carry on in the tab Soldeck opens. Or run `pnpm access-link` in the Soldeck folder, paste the link it prints into the field on the page and choose **Use this link**. It happens once per browser, and again in a private window, after clearing cookies, or when you use `localhost` where you linked `127.0.0.1`. A script sends `-H "Cookie: $(pnpm --silent access-link --cookie)"`. See [Link your browser once](signing-in.md#link-your-browser-once). |
| "That link was already used, or it is older than 10 minutes." | A link works once and for 10 minutes. Press **Link this browser**, or run `pnpm access-link` for a new link. |
| The button opened no tab, or opened it in another browser | The tab opens in the default browser of the user account that runs Soldeck, at `127.0.0.1`. For another browser, a private window, another profile or the name `localhost`, paste a link from the terminal into the field. "Soldeck opened a tab a short while ago…" means the button has to wait before it opens another tab: 20 seconds after the first, longer after each further one, up to 15 minutes. Look for the tab that was opened, or use the field, which has no wait. |
| The page has no **Link this browser** button, or says "Soldeck could not open a browser on this computer." | Soldeck opens no browser when `SOLDECK_OPEN_BROWSER=0` is set, when it runs over SSH, in CI or on Linux without a display (as in most containers), or when the system has no program to open a link with. Use the field. On Linux, a browser installed as a snap or flatpak may show an error about a file it cannot read instead of Soldeck: use the link from the terminal. |
| `pnpm start` opened no browser | It opens one only while no browser is linked with your key: the first start, and the first start after `pnpm access-link --reset`. `pnpm start --open` opens a tab anyway. The link is always in the "Soldeck is ready" line. |
| A page titled "Continue to Soldeck" | You came to Soldeck from a link on another web page. Soldeck answers only what starts in Soldeck itself. The page says where the link leads: choose **Continue** if that is where you meant to go, or close the tab. Nothing has happened before you choose. |
| 403 "This address belongs to the web server behind Soldeck. Only Soldeck's own pages use it." | An address that begins with `/_next` or `/__next` was opened in a tab, from a link or with a command-line client. Soldeck's pages use these addresses while they run; they are not for anything else. Nothing was done. Open the start page instead. |
| 403 "Soldeck keeps this developer tool of its web server switched off. …" | Something asked the web server to start the Node debugger or a code editor, as the "open in editor" links of its error overlay do. Both are off. To work on Soldeck's own code, set `SOLDECK_DEV_TOOLS=1` in `.env` and restart Soldeck; see [settings](settings.md). |
| `pnpm start` says the port is already in use, or `pnpm doctor` does not recognise the web app, although Soldeck runs there | The Soldeck on that port was started before an update, or runs as another user account or with another `SOLDECK_ACCESS_DIR`. The tools recognise only a Soldeck of the same version that holds the same key. Stop it and start it again. `pnpm doctor` names both causes next to "HTTP 401". |
| 503 "Soldeck was started without its request check. Stop it and start it with pnpm start." | The web app was started some other way, for example with `next start` or `next dev` by hand. Stop it and use `pnpm start` (or `pnpm dev`). |
| 503 "Soldeck cannot read its access key, so it refuses every request. The terminal where Soldeck runs says why." | Soldeck cannot use its settings folder. The terminal where Soldeck runs names the folder and the cause. Check that you can write to that folder, or run `pnpm access-link --reset`. `SOLDECK_ACCESS_DIR` moves the folder. |
| 413 | The request body is larger than that address accepts (64 KiB unless the address allows more). Soldeck's own pages never send this much. |
| A message that ends "The terminal where Soldeck runs shows why (request `<id>`)." | Something failed that Soldeck did not foresee. The terminal where Soldeck runs has a line `Request <id> failed (...)` with the cause; quote that line when you report the problem. API answers carry the same id as `requestId` and in the `X-Request-Id` header. |
| 403 "Open Soldeck at http://127.0.0.1 or http://localhost on this computer." | The request named another host, or wrote the name another way (capitals, a trailing dot). Open Soldeck with `127.0.0.1` or `localhost` in the address, on the computer it runs on. |
| 400 "Soldeck did not understand this request." | The request had no `Host` header. Browsers and `curl` always send one; a hand-written client must too. |
| 403 "Cross-site request rejected." | A page other than Soldeck's own started the request: a page on another site, or one served from another port of this computer. It is refused whether it reads or changes something. Use Soldeck's own pages. Scripts on this computer should send no `Origin` header. |
| 401 with `code: "sign_in_required"` | Nobody is signed in. Sign in with Google. |

## Worker startup lines and logs

When the worker starts, it prints what it uses. Check these lines first when something does not work:

```text
[worker] Soldeck worker starting
[worker]   database: 127.0.0.1:5439/soldeck (local default; set DATABASE_URL to change)
[worker]   Google identity: your own Google account (Application Default Credentials); Soldeck adds no permissions of its own
[worker]   OpenTofu state: a private bucket in each project, created the first time a change there needs it (<project-id>-soldeck-state)
[worker] Soldeck install <install id>
[worker]   Google account: you@example.com (gcloud sign-in file <path>)
```

- **database** names the host, port and database, never the user or password. "(local default ...)" means `DATABASE_URL` is not set.
- **OpenTofu state** changes to "per-project buckets; projects connected before SOLDECK_STATE_BUCKET was set keep gs://..." when `SOLDECK_STATE_BUCKET` is set.
- **Google account** names the account and where the sign-in came from: the gcloud sign-in file, `GOOGLE_APPLICATION_CREDENTIALS`, or a Google Cloud machine's own identity. When nobody is signed in, it reads `Google account: not signed in. Open Soldeck and click "Sign in with Google".`.
- "Background work is paused: nobody is signed in to Soldeck. Queued work waits. Jobs already running finish." and later "Background work resumed." appear when you sign out and in.

Soldeck writes one log file: the output of the web app's build, in `.local/logs/web-build.log`, written when `pnpm start` builds. Otherwise both the web app and the worker print to the terminal running `pnpm start`, with each line prefixed `[web]` or `[worker]`. To keep the output, redirect it yourself. You can also see what happened to a change in its own log and in **Activity**.
