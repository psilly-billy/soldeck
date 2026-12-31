# Warnings and refusals: reference

Every warning Soldeck asks you to confirm before a risky action, and every check you cannot confirm past.

> **In short**
> - A warning means Google allows the action but it is risky. You can go ahead; **Activity** records what you confirmed.
> - A hard refusal protects data and Soldeck's own records. No confirmation gets past it.
> - API clients get HTTP `409` with code `confirmation_required` until the request names the warnings it accepts.

How changes wait for approval, and Protected environments, are explained in [Safety and permissions](safety-and-permissions.md).

## Warnings you can confirm

When an action is allowed but risky, Soldeck asks "Are you sure?" and lists what could go wrong. You can still go ahead; **Activity** records the warnings you confirmed.

| Warning | When you see it |
|---|---|
| Protected Environment | You turn protection off, delete an application that has Protected environments, or make a project-wide change in a project with a Protected environment. Project-wide changes include access, APIs, or deleting a bucket or an existing resource. Also when you write a new secret value, deploy an image that takes traffic at once, deploy from a Git source never confirmed for that environment, or change custom domains on a service used by more than one Protected environment. |
| Soldeck's own resources | You delete or change a bucket holding Soldeck's records or GitHub build sources, the `soldeck` image repository, the webhook receiver or its service account, a resource labelled as part of Soldeck, or the built-in database or user of a Cloud SQL instance. Not the service accounts of your own services and jobs. |
| API in use | You turn off an API that something in the project uses, or that Soldeck needs. |
| Basic role | You grant or revoke Owner or Editor. |
| Raises own access | You grant a role that lets the member make themselves Owner or act as a service account, such as Project IAM Admin, Security Admin or Service Account Token Creator. The full list is in [Access](access.md). |
| Public access | You give access to everyone, to every signed-in Google account, or to a whole domain. |
| Identity from outside Google | You grant a role to a workload or workforce identity, or to a Kubernetes service account. |
| Your own access | You remove a role from your own account, or remove the last Owner. |
| Google service agent | You remove access from an account that Google manages for one of its services. |
| Still in use | You delete something still in use: an existing bucket or schedule managed by an environment or another install, an existing database used by a managed service or job, an environment that still has resources, or a kept backup of a database that still exists. |
| Not empty | You delete a bucket together with the files in it (or a bucket Soldeck could not list). Asked again when you approve a deletion that waited, if the bucket holds more files by then. It has its own code (`not_empty`), so confirming that something else uses a bucket never also confirms deleting its files. |
| Not created by Soldeck | You delete an existing resource, change traffic or domains on a Cloud Run service Soldeck did not create, or delete an application that holds adopted resources. |
| Skipping a safety step | You delete a database without a final backup. |
| Permanent delete | A request deletes a managed service, job or secret, tears down an environment or deletes an application without another confirmation. The delete dialogs in the app confirm it for you; a bare API request is asked. |
| Only environment | You delete the only environment of a connected project. |
| Expensive change | A change adds more than $100 a month to Soldeck's cost estimate (you can change the amount in **Soldeck settings → Expensive changes**), lets a database's storage grow with no limit, or adds a fixed charge Soldeck has no price for. Asked in every environment. See [Billing and cost](billing-and-cost.md#asking-before-an-expensive-change). |
| Review changes off | You turn off **Review changes to resources before they are applied**, or create a Standard environment with it off. |
| Takes effect before review | You write a new secret value in an environment that reviews changes (the value goes straight to Secret Manager before the follow-up change preview is reviewed; `runs_before_review`). |
| Pull-through image repository | The first deploy of a `ghcr.io` or `quay.io` image in a project and region creates the remote repository `soldeck-ghcr` or `soldeck-quay` (`pull_through_repository`). |
| Copied database | Soldeck sees another install working on the same environment, usually after a database was copied or restored. See [After a restore or copy of Soldeck's database](copied-database.md). |

API clients get HTTP `409` with code `confirmation_required`; see [Answers for API clients](internals-records-and-reach.md#answers-for-api-clients).

## Hard refusals

A few checks protect data and Soldeck's own records. You cannot confirm past them.

- **One change at a time.** While a change is planning, waiting for approval, applying or waiting for your decision, Soldeck refuses a second one: "This environment already has a change in progress. Finish or discard it first."
- **The OpenTofu state lock.** Two installs never apply the same state at the same moment.
- **Another install's resources.** "This resource is managed by another Soldeck install. Soldeck shows it read-only here and will not change it." Soldeck also refuses background work on an environment with an unresolved install conflict.
- **Input checks.** Names, roles, members, regions and sizes must be valid before Soldeck sends anything to Google.
- **Domain firewall rules.** Firewall rules require at least one domain on the service, and removing the last domain while firewall rules are stored is refused unless the same save removes the firewall rules (the form clears them for you). Choosing **Everything else: Block** requires at least one **Allow** rule. Firewall rules cannot be combined with caching on the same service. Limits are enforced: up to 10 rules per service, 1 to 10 valid IPv4/IPv6 addresses or ranges per address rule, 1 to 5 countries per country rule, and a rate limit between `10` and `10,000` requests a minute.
- **Domain caching.** Caching requires at least one domain and a **Public** service. Removing the last domain or making the service not **Public** while caching is stored is refused unless the same save turns caching off (the form turns it off for you). Caching and firewall rules cannot both be on for the same service, because Google serves cached copies without checking backend firewall rules. For **Files, and what the service marks**, the lifetime must be a whole number of seconds from `60` (1 minute) to `86,400` (1 day).
- **Database engine, version and MySQL limits.** A database's engine cannot be changed after creation ("A database keeps the engine it was created with. Create a new database to use the other engine."), versions cannot be downgraded ("MySQL version cannot be downgraded."), and PostgreSQL-only settings are refused for MySQL ("`<Label>` is a PostgreSQL setting. MySQL databases do not have it."). MySQL also checks its versions ("Choose MySQL version 8.0 or 8.4."), connection limit ("Enter a whole connection limit from 1 to 100000."), and user name length ("Use a MySQL user name of up to 32 characters.").
- **Delete project.** Allowed only when nothing Soldeck manages remains in the project and no work is running or queued there: "This project still has things Soldeck manages. Remove them first, then delete the project."
- **Typed names.** Deleting an existing resource requires its exact name. Disconnecting a project where Soldeck still manages resources, or has changes running or waiting, requires the project ID, because those resources keep running and keep costing money. Turning off an API requires its service name.
- **Database deletion protection.** Deleting a database with deletion protection on, alone or in a teardown, needs one more tick naming it ("Database orders-db has deletion protection on. Turn it off and delete orders-db."). The server checks it too; an API request sends `turnOffDeletionProtection` (`true` for one database, a list of names for a teardown). Without it: "Database orders-db has deletion protection on. Nothing was deleted. Confirm that Soldeck turns deletion protection off and deletes it …". Only then does Soldeck turn protection off, just before it deletes that database, and only for the databases the preview names. In a Protected environment Soldeck never deletes such a database: "production is a Protected environment: deletion protection is always on for its databases, and Soldeck never deletes the database orders-db there. Switch the environment to Standard (Settings, Change protection) and wait for that change to apply first."
- **AI agent proposals and keys.** Protected environments refuse proposals ("This environment is Protected: agents may read it but not leave proposals. The person makes changes here themselves."). Protected environments refuse proposals for their services only; a proposal to turn on an API is for the whole project. A proposal to delete a service needs a note ("Say in note why this service should be deleted. The person reads it before deciding."), and a new image or a deletion is refused for an adopted service. Each key is limited to 5 waiting proposals ("This agent already has 5 waiting proposals. Withdraw one or update an existing proposal before adding another.") and 20 proposals per hour ("This agent has reached the limit of 20 proposals per hour. Wait before leaving another proposal."). An agent key opens only `/api/agent/mcp`, refuses browser headers and cookies, and is refused on every other address ("This address does not take an Authorization header. An agent key opens the agent address only."). Every refusal code and message is in [Connect an AI agent to Soldeck](ai-agents.md#if-it-does-not-connect).

## Related pages

- [Safety and permissions](safety-and-permissions.md): reviewing and approving changes, Protected environments.
- [Security: what Soldeck changes](security-changes.md#confirmations-stop-mistakes-not-people): why confirmations stop mistakes, not people.
- [Access](access.md): the roles that raise access.
- [Connect an AI agent to Soldeck](ai-agents.md): experimental agent keys, proposal limits and connection refusals.
