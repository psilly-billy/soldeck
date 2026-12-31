# Soldeck internals: records copy, reads and which projects you see

The detailed rules for the records copy, for reads and resends to Google Cloud, for how an open workspace stays current, for which projects an account sees, and for answers to API clients. Read it when you debug Soldeck or change its code; you do not need it to use Soldeck.

> **In short**
> - The records copy is never written over a newer copy, and stops when two copies of one install run.
> - Reads from Google Cloud are tried again for up to 45 seconds; changes are sent once, except the few Google guards against doubles.
> - An open workspace asks one address for what changed, instead of every list.
> - Each account sees only the projects Google shows it, checked on the server for every request.

The provider cache, locks and recovery after a stopped worker are in [Soldeck internals: provider cache, locks and recovery](internals.md).

## The records copy in detail

[How Soldeck works](how-it-works.md#records-copy) says what the records copy is. These are the rules for writing it. The decision record is [ADR 0016](adr/0016-records-copy-in-project.md).

- **Where.** `soldeck/<organisation id>/<environment id>/records.json` in the bucket that holds the environment's OpenTofu state, next to the state.
- **Format.** Currently format 11 (covering services with domains, firewall rules and caching, jobs with schedule time zones, PostgreSQL and MySQL databases, buckets, secrets, Pub/Sub topics and alerts). An older Soldeck refuses to rebuild from a newer format and asks you to update.
- **What is in it.** The application, the environment and its settings, every resource's settings (the saved ones and the ones last applied, including alert recipient email addresses), deployment sources (repository and branch), plain environment variables, which services have their traffic paused, and the project, region and instance name of each database added from Google Cloud that a workload uses. It also says which install and which database wrote it, when the last change was applied, and which version of the OpenTofu state it was written against, so a rebuild can tell when the state changed after the copy. Soldeck adds only fields on a fixed list; a value of the wrong type is left out and named in the worker's log.
- **What is never in it.** Secret values, tokens, access keys, sessions, users, Activity or any personal data other than the email addresses of alert recipients. It is not encrypted by Soldeck: the bucket is private and already holds the state, which says more.
- **When it is written.** The worker looks every 15 seconds and writes an environment's copy only when its records changed: after an edit, a saved setting, a new deployment source or an apply. Each time the worker starts, its first look checks every copy in its bucket and writes the ones that are missing or out of date, so after an upgrade every environment gets its copy.
- **When it is not written.**
  - For an environment that came from a copy of another install's database, or whose state another install applies. Take over with **This install replaces the original** in **Soldeck settings → Install** first.
  - For a project where Soldeck has not used a records bucket yet. The first change you apply finds or creates the bucket, and the copy is saved then. Until then the line says **Not yet**, never that the project has no bucket, because Soldeck does not know before that change. In fake cloud mode, which keeps no bucket, the line says so.
  - After a teardown removed the environment's resources, until the next apply.
- **Never over a newer copy.** Soldeck replaces a copy only when this database wrote that very version. After a restore from a backup, the copy in the bucket can be newer than the database: it may name resources the restored database does not know, and replacing it would lose them. Soldeck then leaves the copy alone, says "the records copy ... is newer than this database", and waits for you to decide. The same happens when another database wrote the copy since this one took over.
- **Another running copy.** Each database has its own random instance id, which a take-over does not move. The marker and the copy carry it next to the install id. When they show another database under the same install id that wrote since this one became that install, two copies of the install are running. Soldeck stops writing for that environment and says so. Stop the copy that should not run, then say in Settings that it is stopped.
- **A sign of life.** Every 3 hours the worker rewrites the small install file (`install.json`) of each environment it holds with the time (`lastSeenAt`), even when nothing changed. Another install can then tell a running install from one that stopped: a running one was seen within the last 24 hours.
- **A failure** is tried again later and never holds up other work. The environment's **Records copy** line says why it could not be saved and what to do.
- **What removes it.** Tearing an environment down deletes it with the state.

## Reads and resends to Google Cloud

[How Soldeck works](how-it-works.md#when-google-cloud-is-busy) gives the user's view. The detail:

- **Every read is tried again** when Google answers "quota used up" (HTTP 429, or a 403 that says the rate limit was exceeded) or "briefly unavailable" (408 or 5xx). The waits are 2, 5 and 10 seconds, longer when Google asks for it.
- **One read takes at most 45 seconds** in all, every try and every wait included. Each try is cut to the time that is left, and a re-send after Soldeck refreshes your sign-in counts against the same 45 seconds.
- **This covers every read:** IAM policies of projects, buckets, secrets and service accounts, permission checks, listings, the reads before a preview and the checks after an apply, including the Cloud SQL access check of each service and job after an apply.
- **A change preview** is made in the background, so it waits longer: when Google is still busy after a read's own tries, Soldeck makes the preview again a minute later, up to three more times, before the change fails.

**Changes are sent once**, because a change that got no clear answer may have been made. The exceptions are changes Google itself guards against being made twice:

| Change | What guards it |
|---|---|
| Uploads and deletes in Soldeck's records bucket | Made only if the object is still the version Soldeck read |
| IAM policy changes and Cloud Run traffic changes | They carry the version tag (etag, a value that changes each time the policy or service changes) of what Soldeck just read; Google makes them only while it still matches |

For the last row, Soldeck sends one again only when Google answered 429 or 503 (it did not make the change), never after a timeout or another error. If the tag no longer matches (HTTP 409 or 412), Soldeck does not send it again. After a resend, a 409 or 412 can mean that the first try did land behind its 503, so Soldeck reads the policy or service back:

- it already holds what Soldeck sent: the change succeeded;
- it holds something else: Soldeck says it changed, as it always has;
- it cannot be read: the outcome is unknown and Soldeck checks again later instead of calling it rejected.

## How the workspace stays current

An open workspace asks one address, `/api/environments/{id}/workspace`:

| When | How often |
|---|---|
| Anything is in flight | Every 2 seconds |
| Nothing is in flight | Every 12 seconds |
| The browser tab is hidden | Every 30 seconds |

The page sends back what it already holds, so an unchanged answer is "not modified" with no body, and while a change applies only that change is sent. The found resources are refreshed every minute the same way. The architecture map is loaded only while the map diagram is open. See [ADR 0014](adr/0014-one-workspace-request-per-poll.md).

## Which projects you see: the detailed rules

[Safety and permissions](safety-and-permissions.md#which-projects-you-see) gives the rule. The detail:

- An id that addresses something in a hidden project (in the path of a link or request, or as the thing a request acts on) gets `404 Not found.`, like an id that does not exist.
- An id that only filters a list is never refused. Activity for one environment, the operations of one grouping, or a project's settings tab for one environment open for any id. For an id in a hidden project, or one that no longer exists, they show an empty list or the default view, the same for both. So history stays readable after something is deleted.
- A hidden id placed anywhere else in a request, such as free text, is refused, while an unknown id there is not; [Known limits](known-limits.md#more-than-one-google-account-on-the-same-computer) says what that gives away.
- Soldeck checks reach again after 15 minutes, after you sign out and in, and at once (at most once a minute) when a request names a hidden project or addresses something that does not exist.
- On a copied database, "No, this is a copy" applies only to projects your account can reach and is recorded per project.
- Taking over an install id that also covers hidden projects always asks first, without naming or counting them. It records an Activity entry per covered project, and shows a notice to each other account that reaches those projects. The notice is kept per account on the server, so it shows in every browser until that account closes it. A later take-over of something else does not remove it; it ends by itself only when the same project is taken over again or the install gets a new id.
- One answer shows as one Activity entry, counting only what your account can reach, in the list and when you open it. Activity narrowed to one project shows that project's part.
- A project cannot be deleted while an unfinished deletion still has work in it. When that deletion also covers a project you cannot reach, Soldeck names nothing of it and tells you to sign in with an account that reaches all of it.

The decision record is [ADR 0006](adr/0006-show-only-reachable-projects.md).

## Answers for API clients

| Situation | Answer | What to do |
|---|---|---|
| A risky action | HTTP `409`, code `confirmation_required`, a `warnings` list | Send the same request again with the warning codes in `confirmOverrides` |
| Waiting for a running change | HTTP `409`, code `waiting_for_change`, a `Retry-After` header of 3 seconds, and a `waitingFor` object (`kind`, `id`, `label`, `href`, `projectName`); `waitingFor` is `null` when Soldeck cannot identify the running change | Send the same request again; you cannot confirm past it |
| Not signed in | HTTP `401`, code `sign_in_required` | Sign in |
| No access key | HTTP `401`, code `access_link_required` | Link the browser or send the key; see [Signing in](signing-in.md#link-your-browser-once) |

## Related pages

- [Soldeck internals: provider cache, locks and recovery](internals.md).
- [How Soldeck works](how-it-works.md): the parts and the path of a change.
- [Security: what another account sees](security-access.md#what-another-google-account-sees-on-the-same-computer): the reach rules as a security model.
- [Rebuild an environment from its records copy](rebuild-from-records.md): using the records copy.
