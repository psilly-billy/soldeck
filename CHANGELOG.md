# Changelog

## Unreleased: an access key for the local port, changes reviewed before they apply, and fixes from reviews

Outside reviews of Soldeck found many of the points below. Each is fixed at its cause, with a test that fails without the fix. The database schema moves to version 58 (migrations 057 and 058 are new); Soldeck applies them itself at the next start. Stop every running Soldeck process before you upgrade: an older worker does not know the new review setting and would apply changes without waiting.

### What you will notice

- **Each browser is linked once, and the first one links itself.** Soldeck now answers only a browser or program that carries its access key, a random secret that only your user account on this computer can read. The first time, `pnpm start` opens a one-time link in your default browser, which links it; the link is also printed in the "Soldeck is ready" line. After that `http://127.0.0.1:3000` is enough, also after restarts and updates, and a restart opens no new tab. Any other browser gets a page with one button, **Link this browser**, and a field to paste a link from the terminal into; once linked it goes on to the page you asked for. `SOLDECK_OPEN_BROWSER=0` or `pnpm start --no-open` stops Soldeck from opening a browser. `pnpm access-link` prints a new link, `--cookie` prints the header for scripts, `--reset` replaces the key. See [Link your browser once](docs/signing-in.md#link-your-browser-once).
- **Start Soldeck with `pnpm start` or `pnpm dev`.** Started any other way (for example `next dev` by hand) it answers every request with HTTP 503 and says why.
- **Changes to resources wait for you by default.** New environments have **Review changes to resources before they are applied** on. A change stops at its preview with **Awaiting approval**, and nothing changes in Google Cloud until you click **Apply change** (in a Protected environment you also type its name). You can also click **Discard this change**. Environments you already have keep what they did: a Standard one applies at once until you turn the setting on in its **Settings**; a Protected one always waits.
- **A settings change rolls out like a deploy of the same image.** Once the service's new revision is ready it gets the traffic, so the running service has the new settings. The preview says what happens to each service's traffic, and when it stays where it is.
- **Changes made outside Soldeck are named and wait for you.** When a change would set back or remove something changed in the Cloud Console or with gcloud, the preview names each setting, and the change waits for your approval in every environment.
- **Connect GitHub once per Google account.** A GitHub connection made before this version belongs to no account. Click **Connect GitHub** once; Git sources that already deploy keep deploying meanwhile. See [docs/github-app.md](docs/github-app.md).

### Added

- **An access key for the local port** ([ADR 0008](docs/adr/0008-access-key-for-the-local-port.md)). Before, anything that could reach `127.0.0.1:<port>` acted as the signed-in Google account: another user of the computer, or a program under another account. Now every request needs the key, as an `HttpOnly`, `SameSite=Strict` cookie. The key is checked in front of the web server itself, so the development server's own addresses (hot reload, its debugging helpers) are covered too. For those addresses the key is not enough: they answer only Soldeck's own pages, never an address opened in a tab, and the server's helpers that start the Node debugger or a code editor are off unless `SOLDECK_DEV_TOOLS=1` is set. The one address that needs no key, where a browser gets it, is answered by that same check and never reaches the web server, so nothing behind the check can be reached without the key. If the key cannot be read, Soldeck refuses every request.
- **Only Soldeck's own pages can send it requests.** A request started by any other page, including one served from another port of this computer, is refused even when it carries the key, whether it reads or changes something. That includes one-time links: a link that a web page leads to is used only after you choose **Continue** on Soldeck's own page, which says where the link leads. The `Host` must be exactly `127.0.0.1`, `localhost` or `[::1]`.
- **`pnpm start` and `pnpm doctor` never send the key.** Whatever listens on the web port must first prove it holds the same key, with an answer that is valid only on the connection it was asked on, so a program that passes the question on to the real Soldeck gains nothing. The tools then sign their one request instead of showing the key. Tools and a running Soldeck must be the same version: after an update, restart Soldeck. `pnpm doctor` says so when it meets a Soldeck that does not recognise it.
- **The "Link this browser" button gives nothing to whoever presses it.** It asks Soldeck to open a one-time link in the default browser of the user account that runs Soldeck. Somebody else who can reach the port only causes tabs on your desktop, each after a longer wait (20 seconds, doubling up to 15 minutes). Nothing they do shortens the wait, and it never stops you from linking a browser with a pasted link. A page on another site cannot press the button.
- **A one-time link stays out of sight.** No page is shown at an address that holds a link, apart from the "Continue to Soldeck" page: a link that is used, wrong or too old is answered with a redirect. The address is not passed on to another page, and Soldeck writes a link to the terminal only when it makes one for you.
- **`pnpm start` says "Soldeck is ready" once and opens one tab**, also when the first start is slow.
- **Security headers on every answer**: pages, API answers, errors and redirects carry `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, a `Referrer-Policy` and a Content-Security-Policy with `frame-ancestors 'none'`, so no other site can show Soldeck inside a frame.
- **A size limit on every request body**, in one place: 64 KiB unless an address asks for more, and never more than 1 MiB. A larger body is refused with HTTP 413 before anything reads it.
- **A request id for failures.** When something fails that Soldeck did not foresee, the answer ends "The terminal where Soldeck runs shows why (request `<id>`)", the terminal has one line `Request <id> failed (...)` with the cause, and API answers carry the id as `requestId` and in `X-Request-Id`. Before, most such failures were answered with a fixed sentence and logged nowhere.
- **GitHub connections belong to the Google account that made them** ([ADR 0007](docs/adr/0007-github-connections-belong-to-a-google-account.md)). Another account on the same install does not see the connection in the repository picker, cannot list its repositories or branches, and cannot wire it to anything or change a Git source that uses it. It sees why, with a **Connect GitHub** link.
- **A per-environment setting to review changes to resources** ([ADR 0009](docs/adr/0009-nothing-changes-before-approval.md)), on by default for new environments and always on for Protected ones. In a Standard environment you approve a change with one click; Protected still asks you to type the name. Turning it off asks first, and Activity records who changed it. The new-environment dialog explains Standard and Protected and shows the choice.
- **Discard a waiting change or teardown.** Nothing changes in Google Cloud, and the environment is free for other changes. A discarded change puts the resource back to what was last applied, and a resource it would have created is removed from Soldeck. A discarded teardown destroys nothing. Activity records the discard.
- **Plain environment variables on services.** Set, change and remove them under **Edit configuration**, or add them when Deploy creates a new service from a container image or from GitHub. The change preview names each variable, never its value.
- **Services that may call a service.** Under **Services that may call it** in a service's **Edit configuration**, choose other services Soldeck created in the same environment. Each one's own service account gets the Cloud Run invoker role on that one service, and gets the service's address in `SOLDECK_SERVICE_URL_<NAME>`; it sends a Google ID token for that address. The preview names each permission and each variable. Choosing callers needs `run.services.setIamPolicy`, as **Public** does, and is not offered for an Internal service. The Service page says a caller may call the service only once the change is applied, and shows a caller that is not applied yet as pending. When a caller is deleted, Soldeck takes its name off every list in the environment, so a new service that later takes the name gets no permission. See [Services that may call it](docs/services.md#services-that-may-call-it).

### Changed

- **A change that waits for your approval changes nothing in Google Cloud before you approve it.** Its preview only reads: it names the APIs Soldeck will turn on, and Soldeck turns them on when you apply. A project's records bucket is created as its own approved step (**Create records bucket and preview**). Adoption previews, claim checks and waiting teardown previews no longer create the records bucket either. In a Standard environment that does not review changes, your request is the approval, as before, and the preview lists what Soldeck did.
- **Each approval names what it approves.** The page sends the step it shows (the records bucket step or the change) and the preview it showed. A second tab, a repeated click or an old page is refused and asked to refresh, so approving the bucket step can no longer approve a change nobody has seen.
- **A preview that waited is checked again before it is used.** One approved more than a minute after it was made is compared with Google Cloud first, for a change and for a teardown. If something changed in between, or the preview is more than 7 days old, nothing is applied or destroyed: Soldeck makes a new preview, says why at its top, and waits for you again.
- **A change that would undo something changed outside Soldeck waits in every environment**, also a Standard one that does not review its changes. Its preview starts by saying why it waits.
- **Lowering a Protected environment to Standard keeps reviewing on** unless you turn it off in the same step, and the question says which. Changing the tier and the review setting together asks every question before saving either.
- **Setting or rotating a secret value asks first** in a Protected environment and in one that reviews changes, because Secret Manager stores the new value right away, before the change that follows it is reviewed.
- **Deleting an application counts the typed application name as the approval** of each environment's teardown, also in an environment that reviews changes; the preview says so. A Protected environment is named in a question of its own.
- Deploy, the resource form and the delete dialog say that a change waits for your approval in an environment that reviews changes, not only in a Protected one.
- **Delete project shows everything that goes.** Opening the dialog reads the project again from Google Cloud as your account, read-only, and lists what other Soldeck installs made there (their Cloud Scheduler jobs included), every bucket holding Soldeck's records (also ones this install did not create), Soldeck's own resources, and what was made outside Soldeck. It says plainly that all of it is deleted. When Google cannot be read (no network, a refused request, or a sign-in Google no longer accepts), it shows what the latest sync found, labelled with its time, and says why; a signed-out account is asked to sign in again. When Google shows a kind only in part, it also lists what the latest sync knew of that kind. It says it found nothing only when Google answered every listing ([ADR 0010](docs/adr/0010-show-what-goes-and-what-stays.md)).
- **Disconnecting a project with running resources asks for the project ID, on the server.** `DELETE /api/cloud-targets/{id}` answers `409 disconnect_confirmation_required` with what keeps running and billing until the request carries `{"confirmProjectId": "<project ID>"}`. Activity records what was left running. Scripts that disconnect such projects must send the project ID. A deletion still running that also covers a project your account cannot reach counts among the waiting changes.
- **"API with async worker" and "Webhook receiver" let the main service call the second one.** The second service is Authenticated with no public access. The main service may call it (its service account gets the Cloud Run invoker role on that one service) and finds its address in `SOLDECK_SERVICE_URL_<PREFIX>_<SERVICE>`; anyone else needs a Google account allowed to invoke it. Launching them now also checks `run.services.setIamPolicy`. Before, the second service was Internal and the main service could not reach it.
- **The Internal admin tool blueprint creates an Authenticated service.** Only signed-in callers allowed to invoke it get through. As Internal, nobody could open it from a browser.
- **A blueprint's bucket name ends in five characters chosen for each launch,** so the same blueprint and prefix can be launched again in another project. The preview shows the exact names the launch creates.
- **Blueprints check the permission for each kind of resource they create:** Scheduled ETL checks the permission to create a job, and every blueprint with a secret checks the permission to create a secret.
- **Bucket names Google does not accept are refused before anything is created,** for buckets added by hand and for blueprint prefixes: names that start with "goog" or contain "google".
- **A new secret may not have a name whose environment variable Cloud Run or Soldeck sets** (`PORT`, or starting with `K_`, `CLOUD_RUN_`, `SOLDECK_` or `X_GOOGLE_`), the same rule as for plain variables. Blueprints refuse a prefix that would give their secret such a name. Existing secrets keep their names and variables.

### Fixed

- **Every database store, and every place in the web app that reads a project's row by id, now refuses ids of projects the account cannot reach on its own**, not only the request check in front of it. A hidden id gets the same answer as a missing one, also when it is written in capitals, in braces or without dashes, and Google is not asked about it.
- **Restoring a Database from a recorded backup of a project the account cannot reach** is now answered like a backup that does not exist. Before, the answer could name that project and its database, and Soldeck asked Google about it.
- **GitHub setup** answers an Environment or Managed Service that does not exist with "Not found.", the same answer it gives for one in a project the account cannot reach.
- **A Managed Service domain request with a malformed id** now answers "not found" instead of a database error.
- **A change previewed while Soldeck signed in with a sign-in file**, then applied after Soldeck switched to signing in without one, could make OpenTofu use another account found on the computer. OpenTofu now stops and asks for a new preview.
- **Messages of failed changes** no longer contain people's email addresses, proxy passwords, secrets in escaped JSON, lower-case signed-URL parameters, more kinds of private keys, or local paths with spaces. They are cut at 1,000 characters without breaking a marker or a character.
- **When OpenTofu's records requests fail because of the quota project in your gcloud sign-in file**, the message says so and how to change it.
- **Every OpenTofu command has a time limit** (90 minutes, or 5 minutes for "Add to an Environment"). A command that hangs is stopped with everything it started, also when Windows' `taskkill` cannot run. The same applies to the Google sign-in.
- **Cancelling a preview** now stops OpenTofu and saves no plan, and a cancelled run asks Google for no new token.
- **An ownership change that went stale after its import began keeps its reason.** A defect in Soldeck is no longer shown as a Google or records problem.
- **After a cancel, a time limit or a hard stop, Soldeck removes the OpenTofu lock its own command took on the records.** A lock Soldeck did not take is never removed; the message says who took it, when, its lock ID and how to release it.
- **A lock on an Environment's records that Soldeck could not remove** (a lost connection) is now removed by the same worker's next preview, apply or check. A command is no longer considered ended while OpenTofu may still be running. Lock options are read exactly as OpenTofu reads them.
- **Hiding secrets in messages is fast on any input**, and text over 1 MiB is cut. It keeps "password: must be…" messages, `git@` addresses, `group:` members and Google API paths, and now also removes URL-encoded and non-ASCII email addresses and the computer user name in lock details. The Activity log's own hiding is fast too, and now also removes `client_secret`, `access_token` and `DB_PASSWORD` values.
- **OpenTofu working folders left behind by a crash** are deleted after a day. Only the standard locale variables reach OpenTofu.
- **"Sign in with Google" no longer waits forever on Windows** when an earlier sign-in is still waiting for Google's reply on port 8085: Soldeck says so and how to find it. Soldeck also stops its own sign-in when it exits.
- **An account could still learn of projects it cannot reach** in a number of places: answers of the GitHub setup addresses, finished and running deletions of a grouping with Environments in several projects, the count of waiting background work, the records-bucket notes, bucket and billing answers, Activity filters, lookups by request id, the question a copied database asks, detail pages that remembered a result without the account's hidden projects, and ownership previews that named a dependency in another project. All answer now as if the hidden project did not exist. The check that reads every id a request names now also reads ids written without dashes, in capitals, as object keys, or deep inside a body, whatever the body's type. What is known and kept is listed in [SECURITY.md](SECURITY.md#what-another-google-account-sees-on-the-same-computer).
- **Deleting a grouping with Environments in several projects** removes only the Environments in projects your account can reach, and the grouping stays for the accounts that reach the others. An Environment added while the deletion runs still stops it.
- **Deleting a project is no longer blocked** by a running deletion that only concerns another project's Environments, or by an incomplete multi-project grouping deletion whose part in this project has already finished.
- **Copied-database answers and take-overs stay scoped to each account's projects.** Activity records one entry per project so accounts that cannot reach those projects see no counts or install ids. Taking over an install id that also covers Environments out of reach always asks first (for both one-click and typed take-overs) and shows a notice to each other account that reaches those Environments, including when an earlier copy answer was ended. The notice is kept per account on the server: it shows in every browser until that account closes it, closing it is recorded in Activity, and the account that took over does not get it. A later take-over of something else, even in a project the account cannot see, no longer removes a notice the account has not seen yet. Before, it was remembered in the browser, so one account closing it hid it from the next account in that browser. Clearing a copy answer with nothing reachable is refused, and a take-over or a new database copy clears earlier copy answers.
- **One answer is one Activity entry.** An account that reaches several projects saw one entry per project for a single click. It now sees one, counting only what it reaches, in the list and when it opens the entry. The entries of one click carry one time, so a list narrowed to a time has the click or does not, and the one entry says what is true of all its projects, whichever was written last. The time another install was last seen is written only on the entry of the project where it was seen. An answer recorded by an earlier version, which named no project, is no longer shown to an account that has a hidden project.
- **An id that does not exist is answered like one in a hidden project, in one place.** The check that runs before every API route and page decides it, and it tells an address from a filter. An id that addresses a stored thing (an id in the path, or the thing a request acts on) gets the same `404 Not found.` when it names nothing and when it names something hidden, with the same headers, after the same lookups. An id that only filters a list is never refused: the list is answered, and it holds nothing hidden, so a hidden id and an id of nothing get the same empty list or default view. One table in the code says for each parameter which it is and why, and the test reads that table. Before, this held on fewer than two thirds of the addresses, and the test for it skipped the rest. The test now covers every address and method, every query parameter and body field, and every page, and it reads the parameter names from the source so a new one cannot be missed. A hidden id placed somewhere that neither addresses nor filters, such as a free-text field, is still refused while an unknown id is not; [SECURITY.md](SECURITY.md#what-another-google-account-sees-on-the-same-computer) says why that is kept.
- **Pages filtered to something deleted keep working.** Activity for a deleted Environment or grouping, the operations list, a project's settings tab for an Environment that is gone, and the status poll of a database deleted a moment ago answer with what is left. Only the address of a page or request answers "Not found" for something that no longer exists. Error sentences such as "Environment not found." are back for requests the check lets through.
- **An address that cannot be read is refused.** The path of a request is split first and each piece decoded by itself. A piece with a broken `%` code is answered `400`, the same for every account. Before, the check read such a path undecoded, and an encoded `/` could move an id to another position.
- **What Google answered to one account about a dependency is not shown to another.** A secret or database that an existing service refers to keeps "found" or "missing" for another account only when it is in a project that account reaches. One named by project number, or in a project Soldeck does not store, reads "unread". A dependency in a reachable project no longer reads "unread" because its inventory entry was removed or its id was stored in capitals.
- **A project blocked from deletion by a deletion you cannot see** now says what to do: sign in with an account that reaches every project of that deletion. It names nothing of the hidden project. A stored deletion plan with a damaged entry no longer stops the check with an error, and a plan with no usable entry blocks as an unfinished deletion should.
- **Database services and detail pages refuse hidden projects by themselves.** Groupings and Environments, resource adoption, project deletion, connected projects, buckets, jobs, database administration and the other managed resources no longer rely on the address check alone: for something in a hidden project each answers as for an id that names nothing. A test calls every such function with a hidden id and lists by name the parts that still rely on the one check (deployments, services, operations, existing resources, access, billing and some smaller ones).
- **The check before each request does less work.** It looks an id up only in the tables its parameter can name, by primary key, in one statement. Before, it planned a lookup in nineteen tables for every id.
- **Every API address goes through one wrapper** that makes the checks above, reads the body once and answers errors the same way. It replaces more than thirty copies of the error handling. A test fails when a route file does not use it.
- **A body that is not JSON** is answered `400 Invalid JSON body.` from one place. Before, each module recognised it by itself, and an internal error of the same kind could be mistaken for a bad request. Code that reads a request body a second time is now reported as an error of Soldeck, with a line in the terminal, instead of as bad JSON from the caller; and bytes that are not UTF-8 are refused the same way wherever a body is read.
- **A replaced access key is noticed at once.** A running Soldeck remembers the key so it need not read the file for every request. A key read at the very moment `pnpm access-link --reset` replaced the file could be remembered as the new one, and the old key went on working. The file is now read again whenever it changed during a read, and again every two seconds whatever the file system says.
- **Adding an existing Cloud Run service to an Environment, and "This is mine":**
  - A failure now shows what Google or OpenTofu said (the missing permission and the resource, the API that is off, a service that is gone) instead of a fixed sentence. Tokens, signed-URL parameters and local paths are removed from stored messages.
  - OpenTofu is given a short list of environment variables instead of the worker's whole environment, so database addresses, GitHub secrets and stray Google or Terraform settings no longer reach it or the provider.
  - OpenTofu reads and writes the records bucket as the signed-in account in every step. Before, the plan and apply steps could fall back to whatever credentials OpenTofu found on the computer, or to none. The token is no longer saved in OpenTofu's settings or in a saved preview.
  - `SOLDECK_TOFU_BIN` is read in one place, by the worker and by `pnpm doctor`: spaces and quotes around the value are fine, a relative path is read from the Soldeck folder, and a program that cannot be started says so instead of blaming Google permissions. On Windows a path that starts with a slash but names no drive is read on the drive of the Soldeck folder, a drive without a folder (`C:tofu.exe`) is refused with what to set instead, and a `.cmd` or `.bat` file is refused also when dots or spaces follow its name. `pnpm doctor` reports a program that Windows refuses to start instead of stopping with an error.
  - On Windows, a command that runs out of time or is cancelled is stopped together with everything it started.
- **The web app's configuration file loads nothing of the app** (`apps/web/next.config.ts`). Before, updating Soldeck's files while it ran could stop the web server, because the configuration was loaded before a file it needed was in place.
- The Cloud SQL client of the worker no longer follows a redirect with the account's token.
- **Soldeck no longer removes environment variables set on a service outside Soldeck** (Cloud Console, gcloud). It changes only the variables listed in Soldeck and the ones it injects for secrets bound to that service and for external databases. A variable named like a secret that is bound to another service is kept. The preview says which variables set outside Soldeck it keeps, and names a variable Soldeck injects from a secret that was changed outside Soldeck.
- **The change preview names every setting changed outside Soldeck that a change would set back**, on every kind of resource: for example a service's runtime service account or CPU allocation, a job's timeout, a database flag, a bucket lifecycle rule, or a schedule's target address. Before, only some service settings were named, and a runtime service account set in the console was set back without a word.
- **The change preview names resources by their names**: a deleted service, job or bucket by its name, not by an internal id, and each service's or job's own service account and access grants after that service or job.
- **Soldeck refuses to bind a secret to a service or job that already has a plain variable of the secret's name**, as it already refused the reverse. A plain variable named like a secret no longer blocks saving the service or job while a database password cleanup runs, or blocks that cleanup.
- **A brief Google Cloud quota or server error (429, 5xx) on a read** no longer fails the step after an apply or the read before a plan. Soldeck tries the read again a few times within about 20 seconds.
- **A database password or user change whose app update waits for approval** now says so, in every environment, instead of "Rollout queued".
- **Deleting an application with a Standard environment that reviews changes** no longer stops with a message that called the environment protected.
- The adoption sheet shows what confirming sets up first. The message about OpenTofu's lock names the lock object with its full `gs://` address. The documentation index lists every decision record.
- **A change to a service's settings reaches the running service.** Memory, CPU, scaling, variables, secrets, the address of a service it may call and the runtime account are part of the service's revision, so changing them gives it a new revision. Before, that revision got no traffic: the service kept running the earlier settings until the next deploy, also after a change that set back settings changed outside Soldeck, and a service whose traffic followed its latest revision (one never deployed through Soldeck, or a caller added under **Services that may call it**) was refused with "Pin Service traffic to explicit serving revisions in Traffic controls". Now the change rolls out like a deploy of the same image: once Cloud Run reports the new revision ready, it gets the traffic of the revisions that run that image. The refusal is gone.
- **Traffic stays where it is when moving it is not safe, and the preview says so:** when automatic promotion is paused, when the revisions serving now run another image (a staged or rolled-back one), when the image is a tag rather than a digest, when the move would need more than Cloud Run's 10 traffic entries, when the traffic changed after the preview, when Cloud Run does not finish updating the service in time, or when the new revision does not become ready. The first change after a deploy keeps the deployed revision's name when nothing else in the service changes, so Cloud Run no longer makes an extra, identical revision and the preview no longer shows an unexplained "Update Service". A never-deployed service (the placeholder image, which Cloud Run reports as a digest) now gets its new settings, such as the address of a service it may call. A new revision that fails once it gets traffic (for example a disabled secret version) has its traffic put back and ends the change as failed with Cloud Run's reason; the next preview names a failed revision that traffic is set to instead of calling it serving, and a corrected change applies, also on a service that followed the latest revision. The Service page says whether a newest revision without traffic is ready (with how to send it traffic), still being prepared, or failed. With split traffic only the share of the revisions with the same image moves. A new revision that does not become ready ends the change as failed with its settings applied, naming the revision, Cloud Run's reason and where traffic is. Activity records where each service's traffic went, and the Service page shows which revision serves and whether it has the latest settings.

### Removed

- The address `POST /api/webhooks/github`. GitHub could never reach it, because Soldeck listens on this computer only. Pushes arrive through the Pub/Sub receiver described in [docs/github-app.md](docs/github-app.md), as before.
- **The WordPress blueprint.** WordPress needs MySQL or MariaDB, and Soldeck creates PostgreSQL only.

### Known and not closed

- The access key is a cookie, and browsers send cookies to every port of `127.0.0.1`. A web server that another user or program runs on a local port receives the key if you open its address in a linked browser. See [Known limits](docs/known-limits.md#local-access).
- OpenTofu sends your sign-in file's quota project with its reads and writes of the records bucket. See [Known limits](docs/known-limits.md#running-it).

## Unreleased: a short README and a documentation set

No change to Soldeck itself: this only touches documentation and images.

### Added

- A documentation set in `docs/`, with an index in [docs/README.md](docs/README.md): getting started, how it works, safety and permissions, known limits, settings and commands, troubleshooting, backup and restore, and one guide per area (projects, services, jobs and schedules, databases, buckets, secrets, access, APIs, billing and cost, deploys from GitHub, the project map, blueprints, existing resources).
- Screenshots in `docs/images/`, taken from a throw-away copy of Soldeck with made-up data.

### Changed

- The README is now a short overview: what Soldeck is, who it is for, what it does, how to install it, and what is not there yet. The reference sections it had moved to `docs/`.
- Older pages no longer use internal working names for versions. `docs/upgrading.md` shows the current schema version in its example and has a working command where a line break was written as text. `CONTRIBUTING.md` no longer points to a file that is not in the repository.

## Unreleased: a smaller, faster test suite

No change to Soldeck itself: this change only touches tests, test helpers, the test configuration and docs.

### Changed

- The test suite takes about 6 minutes instead of about 18 on the same computer, and protects the same behaviour: 251 test files and 2962 tests instead of 285 and 3016, with the same share of the code run by tests (86% of lines, 77% of branches).
- Tests for things that no longer exist, tests that only repeated the source text, and tests that said the same thing in several files were removed or merged. Many small UI test files that covered one page were merged into one file per page.
- Tests that need a database copy one that was migrated once per run instead of migrating a new one each time (`tests/test-database.ts`), and the test harness asks the job queue for work twice a second.
- `pnpm test` runs three groups one after another: `unit`, `ui` and `database`. New quicker commands: `pnpm test:unit`, `pnpm test:ui`, `pnpm test:db`, and `pnpm test:coverage` for a coverage report. See [CONTRIBUTING.md](CONTRIBUTING.md#tests). The checks on every pull request still run everything.

### Added

- Tests for three things that had none: two starts at the same moment (web app and worker) setting up one empty database, what a bucket's row says about it on the Resources tab, and an old project link without an environment.

## Unreleased: delete and restore a project, each account sees only its own projects

### Added

- Delete a Google Cloud project from Soldeck. **Project settings → Danger zone** has **Delete project**, next to **Disconnect project**. Disconnect only removes the project from Soldeck and changes nothing in Google Cloud; Delete asks Google to delete the project itself (Resource Manager `projects.delete`), as you. The dialog says plainly what Google does: the project and everything in it stops working at once, including what Soldeck did not create and Soldeck's records bucket; Google keeps the project for 30 days and then deletes it for good; the project ID can never be used again; the project counts against your project quota during those 30 days; billing for it stops. It lists what Soldeck found in the project that it did not create, by kind, as of the last sync, and you type the project ID to confirm. The button is disabled only when Google would refuse ("Your Google account doesn't have `resourcemanager.projects.delete` in `<project>`."), or while Soldeck still manages something in the project.
- Soldeck refuses to delete a project that still has things it manages, or work that is running or queued there. The row says what to remove first, with links to each environment's Danger zone and to Activity. This protects Soldeck's records, so it cannot be confirmed away, and the server and the worker refuse it as well as the page.
- Deleted projects, and **Restore**. A deleted project moves to **Deleted projects** on the Projects page: "Deleted, restorable until `<date>`", with who deleted it and a link to its history. Background work for it stops. **Restore** asks Google to restore it (`projects.undelete`), as you, and Soldeck manages it again with its environments and history. The button is disabled only when Google would refuse ("Your Google account doesn't have `resourcemanager.projects.undelete` in `<project>`."). The dialog says what Google says: some data may be gone sooner than 30 days (Cloud Storage buckets and Pub/Sub, for example), it can take up to 36 hours until everything works again, and billing is not switched back on. After 30 days, or when Google no longer shows the project, it is listed as "Permanently deleted" and can be removed from the list. Its Activity history stays.
- A project deleted outside Soldeck (in the Google Cloud console or with gcloud) is found at the next connection check or sync and lands in the same list. One that somebody restored outside Soldeck is offered as **Add back to Soldeck**.
- Activity records who deleted and who restored a project, and Google's reason when it refused.

### Changed

- **Each Google account sees only the projects it can reach.** Before, a project added while signed in as one Google account stayed visible after signing in as another, even when that account had no access to it. Now Soldeck shows a project only while the signed-in account can reach it in Google Cloud (Google answers `projects.get` for it; an account that can only view a project still sees it, with the controls it cannot use disabled as before). Everything about a project the account cannot reach is hidden: the project list and switcher, its groupings, environments, resources, map, access, billing, deployments, operations, Activity entries, deleted projects and the counts on the start page. Its name and ID appear nowhere, also not in page titles, links or error messages. An account that can reach none of the stored projects sees the normal "choose projects" start.
- The server enforces this, not only the pages. Every API route answers `404 Not found.` for anything in a project the signed-in account cannot reach, the same answer for every route, and every list leaves such projects out. A test walks the whole route table as an account without access and fails if any route answers with something from the hidden project.
- Nothing is deleted. Soldeck's own records of a hidden project stay in its database: when an account that can reach the project signs in (the same account again, or another one with access), the project is there with its history. Nothing changes in Google Cloud. This is not protection against somebody who can use this computer: the database on it still holds the data. See [SECURITY.md](SECURITY.md#what-another-google-account-sees-on-the-same-computer).
- Background work follows the same rule. The worker acts as the signed-in account, so it does not sync, check for outside changes, poll GitHub, deploy or run queued changes in a project that account cannot reach. Queued work for such a project waits, untouched, and runs when an account that can reach the project is signed in. A change one account queued is never run with another account's sign-in on a project that other account cannot reach.
- Soldeck asks Google which projects the account can reach once per account and project, and again after 15 minutes, after signing out and in, and at once when a request names a hidden project (at most once a minute). So access you were just given shows up within a minute, and access you lost disappears within 15 minutes.
- Signing in or out clears what the browser remembered about a project (dismissed notices). The theme, the default region and "Hide sensitive details" stay.
- The checks on every pull request use current versions of the GitHub Actions they run (`actions/checkout@v7`, `pnpm/action-setup@v6`, `actions/setup-node@v7`, `actions/cache@v6`), which run on Node 24.
- Database schema version 55 (see [docs/upgrading.md](docs/upgrading.md)).

### Fixed

- Signing out, and signing in as another account, now take effect on the very next page. Before, pages could go on showing the previous account's projects for up to 30 seconds, because pages and API routes each kept their own copy of "who is signed in". The confirmed sign-in is now read from the database on every request, and only "which account gcloud is signed in as" is remembered, for 2 seconds.
- The sign-in screen's notice about queued work now says that work for projects the new account cannot reach keeps waiting.
- Test data no longer uses a project name that looks like a real one.

## Unreleased: create a project, privacy on screen, waiting explained

### Added

- Create a Google Cloud project from Soldeck. **Add projects** on the start page now has **Create project**: a name, a project ID (suggested from the name, editable, checked against Google's rules; it cannot be changed later), where it goes (an organisation, a folder, or "No organisation") and an optional billing account ("None for now" by default; most resources need billing). Soldeck shows what it will create, creates the project as your Google account, links the billing account if you chose one, adds the project to Soldeck and opens it. It creates nothing else: no bucket, and no APIs are turned on. An organisation or folder cannot be chosen when your account lacks `resourcemanager.projects.create` there, and a billing account when it lacks `billing.resourceAssociate` on it. When Google refuses (the ID is taken, a project limit, an organisation policy, a missing permission), the dialog shows Google's reason and keeps what you entered. If the project is created but billing is not linked, the project stays and Soldeck says so. Activity records it as "Create project" with who started it. New API: `GET /api/account/project-creation/options`, `POST` and `GET /api/account/project-creation`. Deleting a project is not part of Soldeck.
- Privacy on screen. Email addresses, the project part of service account emails, project numbers, billing account, organisation and folder IDs and names, the credentials file path, the install ID, database addresses, connection names and user names, webhook URLs and GitHub account names are blurred by default. Click a blurred value, or press Enter or Space on it, to show that one value; again to hide it. While hidden, the value is not painted, selectable, searchable or read out, and it is not in a tooltip or a link; a screen reader hears "Hidden email address. Press Enter to show." Copy buttons still copy the real value. **Settings → Privacy on screen** has **Hide sensitive details** (on by default) and **Also hide project IDs** (off by default; it also takes project IDs out of the browser tab title). The account menu switches hiding on and off at once. The choices are kept in your browser only. This is for screenshots and people looking at your screen, not a security feature: see [SECURITY.md](SECURITY.md).
- Soldeck says why an action is waiting. A change to a project's access, APIs, billing or settings that has to wait for a change still running in the same project now says "Waiting for <that change> to finish in <project>." with a link to it, instead of a spinner with no reason. It goes ahead by itself when the other change has finished, still asks "Are you sure?" where it would have, and **Stop waiting** leaves everything as it was. For API clients this is HTTP 409 with `code: "waiting_for_change"`, `retryAfterSeconds` and `waitingFor`; nothing has been changed when it is returned.

### Changed

- `compute.networks.removePeering` is now one of the permissions Soldeck checks in each project. Removing the last database Soldeck created in an environment, tearing down an environment that has one, and deleting an application that has one are disabled, with the reason, when your account lacks it. Before, Google's refusal only showed up after the database was gone. A database made outside Soldeck is deleted without any network cleanup and needs no such permission.
- `install.sh` is executable in git, so `./install.sh` works straight after a clone. A test fails if that is lost.

### Fixed

- The Settings page no longer scrolls sideways on a narrow screen (the "Sign out and revoke" button now wraps).

## Unreleased: schedules from outside, checks on every pull request

### Added

- Schedules made outside Soldeck. A Cloud Scheduler job that Soldeck did not create is now listed as a **Schedule** ("Existing in GCP") on the project's Map tab, under "Not in any environment", and on an environment's Resources tab when it starts one of that environment's jobs. The row shows when it runs (the cron text and time zone), whether it is enabled or paused, and what it starts. **Delete from Google Cloud** in its row menu works like for the other resources Soldeck did not create: the same warning, the typed name, a tracked operation in Activity. It is disabled only when your Google account lacks `cloudscheduler.jobs.delete`. The schedule of a job you created in Soldeck is not listed here: it stays on that job. From a schedule that calls a web address, Soldeck stores the address without its query string, user or password, and never its headers or body. Soldeck now also asks Google about `cloudscheduler.jobs.delete` when it checks what your account can do (database schema version 54).
- The Access page asks before it gives access to a workload identity, a workforce identity or a Kubernetes service account (`principal://`, `principalSet://`, `serviceAccount:<project>.svc.id.goog[...]`). These are identities from outside Google (GitHub Actions, AWS, Azure, another identity provider), not Google accounts. Soldeck says who gets the access in plain words (one identity, a group, everyone with an attribute value, or the whole pool) and asks "Are you sure?" (`external_identity`); the answer is kept in Activity. Taking such access away is not asked. Before this change these grants went through without a question. API clients: `POST /api/cloud-targets/{id}/iam/bindings` and `/iam/members` now answer `409 confirmation_required` for these members until the request carries `confirmOverrides: ["external_identity"]`.
- Checks on every pull request. A GitHub Actions workflow (`.github/workflows/ci.yml`) installs, typechecks, builds and runs the whole test suite on every pull request and every push to `main`, against a throw-away PostgreSQL. It needs no Google credentials and no secrets. See [CONTRIBUTING.md](CONTRIBUTING.md#continuous-integration).
- The "Background work is paused" notice on the sign-in screen says what happens to GitHub pushes when a webhook receiver is set up: they wait in Google Cloud, for 7 days unless you set the queue up differently, and are lost after that. [docs/github-app.md](docs/github-app.md#pushes-while-you-are-signed-out) and [SECURITY.md](SECURITY.md#sign-out-and-revoke) explain it for both ways of receiving pushes.

### Changed

- Turning off the Cloud Scheduler API asks first when the project has schedules made outside Soldeck.
- A sync now also reads Cloud Scheduler in every location. If the Cloud Scheduler API is off, that counts as "no schedules". If Google refuses the listing, the sync is marked as incomplete.
- **Delete application** lists `cloudscheduler.jobs.delete` among the permissions it needs when the application has a scheduled job, and is disabled when your account lacks it. Before, Google's refusal only showed up half way through the deletion. Its list of what is deleted now names the private network Soldeck created for the environment's databases.
- A deletion that stopped half way ("Deletion incomplete") says once why an environment stopped, instead of repeating the reason on every resource, and marks its unfinished resources "Not finished" instead of "Not deleted": some of them may already be gone from Google Cloud, and Retry deletes what is left.

### Fixed

- Deleting a database that has a private address (every database Soldeck creates) no longer leaves its network behind. For hours after a Cloud SQL instance is deleted, Google refuses to delete the private service connection it used ("Producer services ... are still using this connection"), so a teardown, a database removal or **Delete application** stopped half way with the network, its address range and its connection still in the project. Soldeck now removes the connection's peering from the network itself, as you (`compute.networks.removePeering`), right after the database is deleted, and then deletes the rest. Found and proven against real Google Cloud.
- The first change in a newly chosen project no longer hangs. Recording the project's records bucket waited for the change that needed it, which waited for the recording. The bucket is now used at once and recorded when the change lets go.
- **Delete from Google Cloud** on the project's Map tab ("Not in any environment") opens its dialog. It did nothing there before; it worked only on an environment's Resources tab and on detail pages.
- The delete dialog for a resource Soldeck did not create keeps the typed name and the progress of the deletion while the page refreshes behind it. Before, a refresh could empty the name, and a finished deletion could show "External Resource not found." instead of "Deleted".
- Dialogs keep the keyboard focus when the button that was pressed goes away (Delete, Retry, Cancel what remains). A long message from Google no longer makes the delete-application dialog scroll sideways.
- "1 day" instead of "1 days" for a final backup kept for one day. "Google Cloud refused this change:" is no longer said twice in front of Google's reason.

## Unreleased: Google sign-in is the only way in

### Removed

- The operator token and Google OIDC sign-in modes. Soldeck has one way in: **Sign in with Google**, on the computer it runs on. It refuses requests that do not come from that computer, and no setting changes this. See [docs/signing-in.md](docs/signing-in.md).
- The project allowlist (`SOLDECK_ORG_ALLOWED_PROJECTS`). You can connect exactly the projects your Google account can see.
- Settings, all ignored now: `SOLDECK_AUTH_MODE`, `SOLDECK_OPERATOR_TOKENS`, `SOLDECK_SESSION_SECRET`, `SOLDECK_OIDC_GOOGLE_CLIENT_ID`, `SOLDECK_OIDC_GOOGLE_CLIENT_SECRET`, `SOLDECK_OIDC_IDENTITIES`, `SOLDECK_PUBLIC_ORIGIN`, `SOLDECK_ORGANIZATION_ID`, `SOLDECK_WEBHOOK_ORGANIZATION_ID`, `SOLDECK_ORG_ALLOWED_PROJECTS`, `SOLDECK_WORKER_HEARTBEAT_FILE`.
- The VM guide and the server packaging that depended on those modes: `docs/production-deployment.md`, `docs/operator-auth.md`, `docker-compose.prod.yml`, `Dockerfile.web`, `Dockerfile.worker`, `.env.prod.example`, `scripts/migrate.ts`. Run Soldeck on your own computer with `pnpm start`. `docker-compose.yml` (the local database) stays.
- `GET /api/auth/options`, the `/api/auth/oidc/*` routes, and the `mode`, `authMethod` and `organizationId` fields of `GET /api/auth/session`. An `Authorization` header is ignored.
- The `jose` dependency.
- `POST /api/buckets/external/{id}/delete`. Delete a bucket Soldeck did not create with `POST /api/external-resources/{id}/delete`, which asks every warning in one confirmation.

### Added

- Delete what Soldeck did not create. A Cloud Run service or job, a database, a secret or a bucket that Soldeck only found in the project ("Existing in GCP") now has **Delete from Google Cloud** in its row menu and on its page. Soldeck warns that it did not create the resource, lists anything else that could go wrong (part of Soldeck, in use, a Protected Environment, managed by another Soldeck install), and asks for the typed name. A database also asks what happens to the data (keep a final backup for 30 days by default), and a bucket with objects needs "also delete the objects" ticked. Soldeck then deletes it through the Google API as your account and records it in Activity. The control is turned off only when your account lacks the Google delete permission. Google's deletion protection is shown, never switched off. `POST /api/external-resources/{id}/delete` (database schema migration 052).
- Delete an application with everything in it. The project's Danger zone has **Delete application**. Soldeck first shows exactly what will be deleted, grouped by environment and type, and what is not (the connected project, the shared records bucket, the image repository, enabled APIs, the GitHub connection, other applications). It asks once for the typed application name, what happens to database data (keep a final backup for 30 days by default) and whether the objects in its buckets go too. It then deletes the resources in Google Cloud as your account, shows progress per resource, and removes the application from Soldeck. If something cannot be deleted, the application stays, marked **Deletion incomplete**, with Retry and Cancel. Resources that were added from Google Cloud are deleted from Google Cloud too: the dialog lists them and says so, and a bare request is asked first (`not_created_by_soldeck`). If Google refuses one, it stays, with Google's reason, and Retry tries it again. An application with nothing in Google Cloud deletes after a simple confirmation. `GET` and `POST /api/applications/{id}/deletion`, `POST .../deletion/retry`, `POST .../deletion/cancel`, `GET /api/application-deletions/{id}` (database schema migration 053).

### Changed

- Traffic and domain changes on a service Soldeck did not create no longer need a switch turned on first. Soldeck asks "Are you sure?" (`not_created_by_soldeck`) and makes the change when you continue; the answer is kept with the operation. The switch on the service's Overview is now **Change without asking**: turn it on and Soldeck stops asking for that service. A domain change on a service that is part of more than one protected environment asks once (`protected_environment`) instead of being refused.
- After deleting a service, job, database, secret or bucket that Soldeck did not create from its own page, Soldeck goes back to the Resources tab.

### Fixed

- **Remove it for me** (the old `soldeck-operator` account) now also removes the account's access on the shared records bucket of older installs (`SOLDECK_STATE_BUCKET`), and removes what Google leaves behind after the account is deleted (`deleted:serviceAccount:...` entries) from the project and from every records bucket. The note stays until those are gone, also when the account itself no longer exists.

## Unreleased: your own Google login

Soldeck uses your own Google login and nothing more. It acts as the Google account you sign in with, and can do exactly what that account can do in Google Cloud.

### Changed

- The first screen is **Sign in with Google**. Soldeck starts gcloud's browser sign-in for you (`gcloud auth application-default login`), or continues as the account gcloud is already signed in as. Sign out, switch account, and sign out and revoke are in the account menu.
- After sign-in, Soldeck lists your organisations, folders and every project your account can see, with what the account can do in each (full control, partial, read-only). Choosing a project to manage changes nothing in Google Cloud, and read-only projects can be chosen too.
- Every call to Google Cloud, from the web app, the worker and OpenTofu, is made as your account. Cloud Audit Logs and Activity show your account.
- Google Cloud IAM is the only permission system. A control is turned off only when your account lacks the Google permission, with the reason "Your Google account doesn't have `<permission>` in `<project>`." When Google refuses an action, its reason is shown in plain words.
- Safety checks are now confirmations you can override. Actions that used to be refused (deleting or emptying Soldeck's records bucket or another Soldeck resource, changes in a Protected Environment, turning off an API that something uses, deleting something still in use, granting Owner or Editor, changing your own access, deleting a database without a final backup, working on environments from a copied database) now ask "Are you sure?", list what could go wrong, and go ahead when you confirm. The confirmation is recorded. Typed-name confirmations stay. State locks and one-change-at-a-time stay hard refusals.
- An environment from a copy of another install's database (or one another install was seen working on) asks "Are you sure?" before every change instead of refusing it. Your answer is kept with the change, teardown, deployment or operation it started (database schema version 51), so the worker does not refuse it later. Two installs still never run OpenTofu on one environment's state at the same moment.
- Deleting a service, a secret or a job, and tearing down an environment, now need an explicit confirmation on the server too (`confirmOverrides: ["permanent_delete"]`; the delete dialogs send it). A bare API request is asked "Are you sure?" and deletes nothing. Buckets and databases keep their typed-name confirmation.
- The Billing capability is read from the project's cost permission (`billing.resourceCosts.get`), so a project you can merely see no longer shows Billing as available.
- Deleting an environment that still has resources asks first instead of being blocked; the resources keep running in Google Cloud. Naming a service or a Blueprint's service like Soldeck's GitHub webhook receiver asks first instead of being refused.
- The Access page is a front-end to Google Cloud IAM with no restrictions of its own. Owner and Editor can be granted (with a warning).
- Connecting a project is read-only. Soldeck's private records bucket is created, as you, the first time a change in the project needs it, and the operation's log says so. APIs a deploy turns on are named in the operation's log.
- `pnpm setup:local` writes no settings for your identity. `pnpm doctor` reports the signed-in Google account, and `pnpm doctor --project <id>` what it can do there.
- On a VM, Soldeck acts as the VM's own Google identity (its attached service account, or a mounted credential file). Operator tokens and Google sign-in remain only as a door in front of the page, with no roles. (The VM guide and both sign-in modes were removed in round 18.)

### Removed

- The `soldeck-operator` service account model: no impersonation, no Token Creator grant, no service account or role grants when you connect a project, no setup command, no "Set this up for me".
- Soldeck's own roles (viewer, operator, admin) and every role check. The `role` field in `SOLDECK_OPERATOR_TOKENS` and `SOLDECK_OIDC_IDENTITIES` is accepted and ignored.
- "Grant missing roles", "Grant storage access" and the other capability grants for Soldeck's own account.
- Settings: `SOLDECK_PRINCIPAL_EMAIL` and `SOLDECK_RUNTIME_TOKEN`.
- The `gcloud auth print-access-token` fallback. Soldeck reads Application Default Credentials only.

### Upgrade notes

- Sign in with Google once after upgrading. Your connected projects keep working and switch to your identity automatically.
- If your account relied on the operator account's roles, ask for those roles on your own account. On a VM, grant the VM's service account the project roles it needs.
- Existing `soldeck-operator` service accounts and their role bindings are left in place and never removed automatically. Each project that still has one shows a note with **Remove it for me** and the gcloud commands. See [upgrading from the service-account model](docs/upgrading.md#upgrading-from-the-service-account-model).
- Delete `SOLDECK_PRINCIPAL_EMAIL` and `SOLDECK_RUNTIME_TOKEN` from `.env`; they are ignored.

## 0.1.0 (unreleased)

The first release. This summarises what changed during development rounds 3 to 16.

### Getting started

- One-command local setup: `pnpm setup:local` checks your tools and prints the fix for anything missing, creates `.env`, and starts PostgreSQL in Docker. `pnpm start` runs the web app and the worker in one terminal and stops both cleanly with Ctrl-C (Windows and Linux). `pnpm doctor` re-checks everything without changing anything.
- One `.env` file for every setting, with configurable database and web ports, so you can run a second copy side by side.
- The Connect dialog lists exactly what connecting changes in your project before you click. Soldeck can set the project up for you with your gcloud login (adding only what is missing, never removing anything), or give you the command to run yourself.
- Reconnecting a disconnected project works in place and resumes scheduled syncs.
- An upgrade guide: [docs/upgrading.md](docs/upgrading.md).

### Deploying and changing resources

- One Deploy flow: pick a new or existing Service, deploy and send it traffic, or deploy without traffic and promote later. Each step is numbered with a plain summary.
- Services, Jobs and Buckets can be edited in place. Soldeck shows a preview of the change and applies it; it never recreates a bucket.
- Services can be made Public (admin only, with explicit confirmation). The default is Authenticated, also for blueprints.
- In Protected environments, deploys roll out without traffic and promotion is always a separate, confirmed traffic change. The server enforces this.
- Services Soldeck creates use request-based CPU.
- Applies no longer touch stopped databases, so a change elsewhere in the environment does not fail because a database is stopped.
- Short Google Cloud errors (rate limits, temporary Scheduler errors) are retried automatically.

### Databases

- Delete on-demand Cloud SQL backups (role-gated, with typed confirmation).
- Deleting a database is guarded: you choose whether Soldeck keeps a final backup that outlives the database (and for how long), and you type the database name to confirm. The server refuses a delete without both.
- Starting a stopped database asks for confirmation, because billing resumes. Backing up asks for confirmation and is disabled while the database is stopped.
- The backup list matches what Cloud SQL really has.

### Seeing what is going on

- The workspace is split into an environment level (Overview, Resources, Deployments, Activity, Environment settings) and a project level (Map, Cost & Billing, Access & setup, APIs, Project settings). Old links redirect.
- One status vocabulary across every screen, including "Live", "Staged · not serving", "Superseded", "Removed", "Rolled back" and "Needs value".
- One inspector for operations, deployments and Activity entries, with the cause, the next step, and the technical details folded away. Browser Back closes it.
- Operations and deployments record who or what started them (a person, a GitHub branch update, or Soldeck itself), and Activity shows it.
- Changes made outside Soldeck are listed for review. Changes Soldeck made itself are recognised and resolved automatically.
- When a change stops part-way, a plain-language recovery panel explains what broke, by resource name, and what you can do.
- Error and status messages use plain language, including messages recorded by earlier versions.
- Pages have titles, the header shows how many things are running, and the layout adapts to phone screens.

### Access and roles

- Access & setup shows people first, with Viewer, Developer and Admin presets (never Owner or Editor). Raw role bindings are under Advanced.
- One-click "Grant missing roles" for Soldeck's own service account, admin only, with a live permission check.
- Controls your role cannot use are shown disabled with the reason instead of being hidden.
- The Viewer and Developer roles were reviewed across the UI and the server, so what each role can do matches everywhere.

### Safety

- Soldeck's own resources (its records bucket, GitHub source bucket, image repository, service accounts and webhook service) are listed as "Soldeck system" and cannot be deleted, emptied, adopted or revoked from Soldeck.
- Soldeck keeps its records in a private, versioned bucket inside each connected project. Projects on the older shared bucket can move with "Move records to this project" (each file is copied and checked; the originals are kept).
- APIs that Soldeck or your resources need cannot be disabled from Soldeck.
- Two Soldeck installs can share a project safely: each changes only what it made, and shows the other's resources read-only.
- Each install has its own id. A copied or restored database is detected, and its environments are locked until an admin confirms that this install replaces the original (one click in the UI, or `pnpm doctor --take-over`). A copied environment can also be forgotten without changing anything in GCP.
- An admin can claim an orphaned Cloud Run service left by an install that is gone for good ("This is mine"). Soldeck first checks that no other install still manages it.
- Tearing down an environment also removes the images, source archives and records Soldeck made for it, and lists anything it could not remove.
- Database guard refusals return a clear message instead of a server error.

### Project files

- Added [LICENSE](LICENSE) (Apache 2.0), [SECURITY.md](SECURITY.md) (what Soldeck can access, what it stores, how to revoke it), and [CONTRIBUTING.md](CONTRIBUTING.md).
- Tests always use their own throw-away databases and can never touch your dev database.
