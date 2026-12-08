# Show Only the Projects the Signed-in Account Can Reach

Soldeck shows, and works on, a stored project only while the signed-in Google account can reach it in Google Cloud (decided 2026-12-07; builds on [ADR 0005](0005-act-as-the-signed-in-google-account.md)).

Projects a user chose to manage (Cloud Targets) are stored without any tie to an account. Before this decision, signing out and signing in as another Google account showed every stored project, whatever the new account could reach. That broke the rule of ADR 0005: the signed-in account sees exactly what Google lets it see, and nothing more.

## Decision

- **Reach is asked from Google, per account.** A stored project is reachable when Google answers `projects.get` for it, asked as the signed-in account (an active project, or a deleted one Google still keeps). The answer is kept per account and project in `account_project_reach` for 15 minutes, shared by the web app and the worker. It is asked again after 15 minutes, after signing out and in, and at once (at most once a minute) when a request names a hidden project.
- **One guard on the server.** `authenticateRequest` (apps/web/src/auth.ts), which every API route and every page goes through, resolves the hidden projects and checks every id the request names (path, query, JSON body) against them (apps/web/src/project-scope.ts). A request that names anything in a hidden project is answered `404 Not found.`, the same body on every route, before the handler runs. Pages go through the same check with their own address and render the "not found" page.
- **Lists filter by the same set.** The actor carries `hiddenCloudTargetIds`; the list queries (projects, groupings, environments, operations, Activity, existing resources, deleted projects, install conflicts) leave those projects out.
- **Pages keep the hidden set when they remember a result.** A page that loads the same thing twice in one render (once for its title, once for its body) remembers the result through `cacheForActor` (apps/web/src/lib/cached-actor.ts), which makes the whole actor, hidden projects included, part of what is remembered. A test fails when a page uses React's `cache()` directly or builds an actor without the hidden set.
- **The worker follows the same rule.** A queued job that names anything in a hidden project is put back in the queue untouched (same attempt count, no failure) and looked at again later; sweeps and polling loops skip hidden projects. It runs when an account that can reach the project is signed in.
- **Who is signed in is never served from memory.** The confirmed sign-in is read from the database on every request. Only "which account gcloud is signed in as" is remembered, for 2 seconds, and that memory is shared by every copy of the module in the process (Next.js loads pages and API routes as separate bundles). Before, each bundle kept its own 30-second copy, so pages went on showing the previous account after a sign-out.
- **Nothing is deleted.** Hidden projects stay in the database with their history and are shown again to an account that can reach them. Nothing changes in Google Cloud.
- **A route-table test keeps it true.** `tests/project-visibility-routes.test.ts` calls every route under `app/api` as an account that cannot reach a stored project, with every kind of id from that project, and fails when a route answers anything but the 404 or a list names the project. A second check fails when a new table with rows of a project is not known to the id lookup.

## Considered Options

- **Tie each project to the account that added it:** Rejected. Access in Google changes without Soldeck knowing; a second account with access to the same project should see it, and an account that lost its access should not.
- **Filter in every route and query:** Rejected as the only mechanism. More than a hundred routes and several hundred queries make a missed one likely. The guard in the request authoriser covers every route that names an id; only the list queries filter by themselves, and the route-table test finds a list that forgets to.
- **PostgreSQL row-level security:** Rejected. The bundled database role is a superuser, which bypasses row-level security, and the worker and migrations share that role.
- **Delete or archive the other account's projects on sign-in:** Rejected. It destroys history and breaks the case of two people with overlapping access sharing one install.
- **Use the account's project list (`projects.search`) as the reachable set:** Rejected. It lists active projects only and lags behind new projects; `projects.get` per stored project is exact and also answers for deleted projects.

## Consequences

- An account that lost its access can still see what Soldeck stored about the project for up to 15 minutes. Google refuses every call to the project in that time.
- An account switched in gcloud outside Soldeck is noticed within 2 seconds. Until then the earlier account still counts as signed in.
- The first request after sign-in waits for Google's answers about the stored projects (one small read each, a few at a time).
- When Google cannot be asked, the last answer for the account stands; with no earlier answer the project stays hidden. Soldeck offline shows the projects it last knew the account could reach.
- A change queued by one account runs as another account when that account can reach the project and is the one signed in. Google authorises the call as the new account; Cloud Audit Logs show the new account and Activity keeps who asked for the change.
- A deleted project stays listed, as deleted, for the account that deleted it and for accounts that could reach it before, also after Google has removed it for good.
- A grouping that has Environments in several projects is shown with the reachable ones only. Deleting it removes only those, and it stays for the accounts that reach the others.
- Names are unique in the whole install. A grouping, Environment or bucket name taken by something in a hidden project is refused with "already exists", without saying where. This tells an account that the name is taken, and nothing else.
- The question a copied database asks ("does this install replace the original?") is shown and counted for reachable Environments only, and an install id whose Environments are all in hidden projects is not offered. "No, this is a copy" is recorded per Environment, so it answers only for the ones the account could see. "Yes, take over" is a statement about the install: the install id is what the marker in each Environment's records bucket names, so it applies to every Environment of that id, also one in a hidden project, which is neither named nor counted in the answer or in Activity. Soldeck asks first when another install was seen recently on any of them.
- The count of changes waiting in the background that the sign-in screen shows while nobody is signed in is the total, because there is no account to filter by. It is a number only.
- This is not a security boundary against somebody with access to the computer: the database holds every project's records. SECURITY.md says so.
