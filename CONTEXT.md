# Soldeck glossary

The words Soldeck uses in its screens, docs and code, and what each means. Use the **bold** word in anything a person reads; use the name on the _In code_ line in code and data.

Soldeck is a control panel for one person on their own computer. It runs locally, acts as that person's own Google account, and deploys and looks after resources in their own Google Cloud projects ("bring your own cloud": nothing runs on a server of ours). There is no hosted version and no team mode.

> **In short**
> - The UI says **Project**; the code says Cloud Target. The UI says **Outside change**; the code says drift. The UI says **Change preview**; the code and OpenTofu say plan.
> - A **Change** reshapes managed resources through OpenTofu and can wait for approval; an **Operation** is a day-to-day action sent straight to Google.
> - Words to avoid are listed under each entry. Engine words (OpenTofu, plan, state, drift, lock) do not appear in screen text, apart from the change preview's own summary line ("Plan: 4 to add, 0 to change, 0 to destroy.").

## Screen word and code name

| Screen and docs | In code and data |
|---|---|
| Project | Cloud Target (`CloudTarget`, `cloud_targets`, `cloudTargetId`) |
| Change | structural change (`structural_changes`) |
| Change preview | OpenTofu plan (`plan_ref`) |
| Outside change | drift (`drift_review_items`) |
| Sync | discovery (`discovery_runs`, `target_discovery_schedules`) |
| Records bucket | state bucket |
| Review changes to resources before they are applied | `reviewChanges` |
| Protected environment | `protectionTier: 'protected'` |
| Existing in GCP | external resource (`origin: 'external'`) |
| Needs your decision (a change), Needs recovery (other work) | `recovery_required` |
| Awaiting approval | `awaiting_confirmation` |
| Topic | `topic` (`managed_resources` kind `'topic'`) |
| Alert, Uptime check | `alert` (`managed_resources` kind `'alert'`, condition `'uptime_check'` and others) |
| Domains (on the load balancer), Only answer on these domains | `domains`, `domainsOnly`, `dnsZone` on `ServiceSpec` |
| Firewall rules | `firewall` on `ServiceSpec` (Cloud Armor security policy) |
| Caching | `cdn` on `ServiceSpec` (Cloud CDN backend bucket/service policy) |
| Services that may call it | `invokers` on `ServiceSpec` |
| Budget alert | `budget-alerts.ts` (Cloud Billing Budget for one project) |
| AI agent proposal | `agent_proposals` |

## Language

**Organization**:
The owner of settings and connected projects in the data model. Every install has one fixed Organization, the same constant everywhere. It is not a tenant and nothing selects it: there is one user, the signed-in Google account. It never appears on screen.
_Avoid_: Account, workspace, tenant, company

**Project**:
A Google Cloud project the user chose to manage with Soldeck, with its default region. Choosing it changes nothing in Google Cloud. The sidebar link, the list and the buttons say **Projects**, **Add projects** and **Choose your projects**.
_In code_: Cloud Target (`CloudTarget`)
_Avoid_: GCP Project, cloud account, connection, target project; "Cloud Target" in screen text

**Application**:
A grouping of one or more environments in a project, usually one software product. When a project is added, Soldeck creates one named after the project ID. The screens mostly show environments; the word appears in actions such as **Delete application**.
_Avoid_: Stack, repo; "Project" for an application

**Environment**:
An isolated stage of an Application (such as `default`, `staging` or `prod`) in a single project, with its own OpenTofu state. It is Standard or Protected.
_Avoid_: Stage, namespace, deployment target

**Worker**:
The background process (`apps/worker`) that takes work from the queue, runs OpenTofu and calls Google Cloud as the signed-in account. It starts new work only while someone is signed in.
_Avoid_: Daemon, agent, runner (for the worker as a whole)

**Install**:
One copy of Soldeck with its own local database. Its **install id** is written into the records bucket next to each environment it manages (`install.json`), so another install can tell whose environment it is. A copied or restored database keeps the id until one install takes over.
_In code_: `soldeck_install`, `install_id`
_Avoid_: Instance, deployment, tenant

### Identity and safety

**Signed-in account**:
The Google account Soldeck acts as: the Application Default Credentials of the computer it runs on, confirmed once in Soldeck (**Sign in with Google** or **Continue as**). It is the actor in every Audit Log entry and in Cloud Audit Logs. Soldeck has no roles of its own: Google Cloud IAM alone decides what the account may do.
_Avoid_: User role, viewer/operator/admin, operator account, principal, runtime identity

**Access key**:
A random secret in a file only the user's own computer account can read. Every request to the local port must carry it, usually as a browser cookie set once by a one-time link. It keeps out other users of the computer; it is not a password and there is nothing to remember.
_Avoid_: Token, password, API key, session

**Project access**:
What the Signed-in account can do in one project, read with `testIamPermissions` (read-only) and summarised per capability as full, partial, view or none. A control is disabled only when the account lacks the permission: "Your Google account doesn't have <permission> in <project>."
_Avoid_: Capability grant, role check

**Reachable project**:
A project the Signed-in account can reach in Google Cloud right now: Google answers `projects.get` for it when asked as that account. Soldeck shows, and works on, only reachable projects. A project the account cannot reach is hidden everywhere and its queued work waits; nothing is deleted, and it is back when an account that can reach it signs in.
_Avoid_: Owned project, my projects, tenant, visible project (for anything but this rule)

**Deleted project**:
A project that was deleted in Google Cloud, from Soldeck or outside it. Google keeps it for 30 days ("Deleted, restorable until <date>"), during which **Restore** brings it back; after that it is "Permanently deleted" and can only be removed from the list. Not the same as a disconnected project, where nothing changed in Google Cloud.
_Avoid_: Removed project, archived project, disconnected project

**Overridable warning**:
An "Are you sure?" check for an action Google allows but that is risky (a Protected environment, a Soldeck system resource, an API in use, access for an identity from outside Google, a copied database, skipping a final backup). The server answers `409 confirmation_required` with the warnings; the same request proceeds once it confirms them, and the confirmation is recorded. Data-integrity guards (state locks, one change at a time) are not warnings: they stay hard refusals.
_Avoid_: Block, lock, guard (for something the user can confirm), protected/refused

**Protected environment**:
An environment that always reviews changes, asks for its name to be typed to apply a change or deploy, sends Git deploys in without traffic, and keeps database deletion protection on. The other kind is Standard. Choosing it only changes Soldeck's records.
_In code_: `protectionTier: 'protected'`
_Avoid_: Production mode, locked environment

**Soldeck system resource**:
A resource Soldeck itself needs in a project: the records bucket, the GitHub source bucket, the `soldeck` image repository, the pull-through repositories `soldeck-ghcr` and `soldeck-quay`, the webhook receiver and its service accounts, and anything labelled `soldeck-system`. The screens badge it "Soldeck system". Deleting or changing one shows a warning; nothing is refused because of it.
_In code_: `SystemResource` in `packages/core/src/system-resources.ts`; warning codes `state_bucket` and `system_resource`
_Avoid_: Internal resource, platform resource

### Changes and their records

**Change**:
One request to create, change or delete managed resources in an environment, carried out by the worker through OpenTofu. Its statuses on screen are Queued, Planning, Awaiting approval, Applying, Succeeded, Failed, Needs your decision and Discarded. An environment runs one active change at a time.
_In code_: structural change (`structural_changes`); statuses `draft`, `planning`, `awaiting_confirmation`, `applying`, `succeeded`, `failed`, `recovery_required`, `discarded`
_Avoid_: Plan, apply, run, job (for the change as a whole)

**Change preview**:
What a Change will do, in plain words, made before anything happens and saved in the records bucket: each resource, each setting with its value before and after, the APIs to turn on. What is applied is exactly what the preview showed.
_In code_: OpenTofu plan (`plan_ref`)
_Avoid_: Plan, diff (in screen text)

**Review changes**:
The environment setting **Review changes to resources before they are applied**. On for every new environment and always on for Protected ones: each Change waits with **Awaiting approval** until the user clicks **Apply change** or **Discard this change**.
_In code_: `reviewChanges`
_Avoid_: Approval mode, manual mode

**Outside change**:
A setting of a managed resource that was changed outside Soldeck (in the console, with gcloud or another tool) since Soldeck last applied it. A Change that would set it back always waits for the user. Shown under **Outside changes** on the project's **Map** tab.
_In code_: drift
_Avoid_: Drift (in screen text), divergence

**Records bucket**:
One private Cloud Storage bucket per project, `<project-id>-soldeck-state`, created by the first change. It holds the OpenTofu state of each environment, saved change previews, the install file and the records copy.
_In code_: state bucket
_Avoid_: State bucket (in screen text), backend

**Records copy**:
A copy of Soldeck's records of one environment (its resources and their settings, never secrets), kept in the records bucket next to the state. A new install can rebuild the environment from it after the local database is lost. Each environment page has a **Records copy** line.
_In code_: `environment_records_copies`, `records.json`
_Avoid_: Backup (a backup is of the local database)

**Sync**:
A read-only look at what is in a project, compared with Soldeck's records. Started with **Sync** or by a project's **Sync schedule**.
_In code_: discovery
_Avoid_: Scan, refresh, reconcile

### Environment resources

**Service**:
A long-running, network-accessible workload in an Environment: a Cloud Run service.
_Avoid_: App, container, microservice

**Revision**:
One deployed version of a Service. Traffic is split between revisions, and a rollback sends traffic back to an earlier one.
_Avoid_: Version, release, build

**Job**:
A finite, runnable task run on demand or on a schedule in an Environment (such as a database migration or batch work): a Cloud Run job.
_Avoid_: Task, worker, cron, script

**Database**:
A managed PostgreSQL or MySQL instance (Cloud SQL) attached to an Environment.
_Avoid_: DB, datastore

**Secret**:
A versioned, sensitive value in Secret Manager, given to Services and Jobs at runtime. Soldeck never stores its value.
_Avoid_: Credential, config key; "environment variable" (a plain environment variable is a different, non-secret setting)

**Bucket**:
A Cloud Storage bucket in an Environment.
_Avoid_: Blob store, storage drive

**Topic**:
A managed Google Cloud Pub/Sub topic in an Environment, with chosen publishers and push or pull subscriptions for services and jobs in that environment.
_In code_: `topic` (`managed_resources` kind `'topic'`, `TopicSpec`)
_Avoid_: Queue, message broker, event bus

**Alert**:
A managed Cloud Monitoring alert in an Environment that watches one service, job or database and emails 1 to 5 addresses when its condition fires. An **Uptime check** is one kind of service alert that probes the service's address from Google's checkers every minute.
_In code_: `alert` (`managed_resources` kind `'alert'`, `AlertSpec`, condition `'uptime_check'`)
_Avoid_: Alarm, monitor, ping, watchdog

**Domains on the load balancer**:
Custom domains set on a service, served over HTTPS by the environment's shared global Application Load Balancer with one Google-managed certificate per domain. Ticking **Only answer on these domains** closes the service's `run.app` address to requests from the internet.
_In code_: `domains`, `domainsOnly`, `dnsZone` on `ServiceSpec`
_Avoid_: Ingress rule, virtual host, proxy

**Firewall rules**:
Ordered **Allow** and **Block** rules (by IP address/range or country) plus an optional per-address rate limit set on a service's domains and enforced by Google Cloud Armor.
_In code_: `firewall` on `ServiceSpec` (`ServiceFirewallSpec`)
_Avoid_: WAF, security policy (in screen text), ACL

**Caching**:
Google Cloud CDN caching set on a **Public** service's domains, in one of two modes (**Files, and what the service marks** or **Only what the service marks**), with **Clear the cache** to drop cached copies.
_In code_: `cdn` on `ServiceSpec` (`ServiceCdnSpec`), cache invalidation operation
_Avoid_: Edge cache, CDN policy (in screen text)

**Services that may call it**:
Other services in the same environment allowed to call a service. For an **Internal** service, Soldeck connects each caller to the environment's private network and creates a private Cloud DNS zone for `run.app` so those calls stay inside Google's network.
_In code_: `invokers` on `ServiceSpec`
_Avoid_: IAM invoker binding, VPC egress (in screen text)

**Budget alert**:
A monthly Cloud Billing budget alert for a single project, created, edited and deleted from **Cost & Billing → Configured budgets**. Alerts only send emails and never cap or stop spending.
_In code_: `packages/core/src/budget-alerts.ts`, `budget_alert_*` audit actions
_Avoid_: Spend cap, billing limit

**AI agent proposal**:
An inert proposal card left by a connected local AI agent (a new service, new settings or a new image for a service, deleting a service, or turning on a Google Cloud API). Nothing changes until the user opens it (**Use this proposal**) and confirms the usual form or dialog themselves.
_In code_: `agent_proposals`
_Avoid_: Autonomous change, agent action, bot PR

**Schedule**:
A Cloud Scheduler job found in a project that Soldeck did not create. It is always an External Resource: Soldeck lists it and can delete it, and never creates or changes one. The schedule of a Job is part of that Job, not a Schedule.
_Avoid_: Cron job, scheduler job, trigger

**Blueprint**:
A ready-made set of resources that Soldeck creates together in one Change, such as a service, a database and secrets for a web app. A blueprint with a database also creates its database user and fills its secrets. Everything it creates becomes an ordinary Managed Resource.
_In code_: `blueprint_launches`
_Avoid_: Template, stack, starter

### Resource ownership

**Managed Resource**:
A resource Soldeck created, or took over, with full control of its settings and its day-to-day actions.
_In code_: `managed_resources`, `origin: 'managed'`
_Avoid_: Platform resource, owned resource, greenfield resource

**External Resource**:
A resource found in a project that Soldeck did not create. Soldeck shows it, runs safe day-to-day actions on it and, after a confirmation, deletes it from Google Cloud as the signed-in account; it never changes its settings. Services, Jobs, Databases, Secrets, Buckets and Schedules can be External Resources. On screen they appear in an Environment's **Resources** tab, badged "Existing in GCP", and on the project's **Map** tab, not on a page of their own.
_In code_: `external_resources`, `origin: 'external'`
_Avoid_: Unmanaged resource, legacy resource, brownfield resource, imported resource; "External Resources" as a navigation label or page name

### Delivery and operations

**Deployment**:
A rollout of code or a container image to a Service or Job in an Environment, tracking its build, pre-deploy checks and active revision.
_Avoid_: Release, push, build, rollout

**Operation**:
A tracked day-to-day action on a project, Environment or resource (such as a backup, restore, rollback, running a job or rotating a secret value). It goes straight to Google Cloud, not through OpenTofu; its dialog shows the whole effect, so sending it is the approval.
_Avoid_: Runbook, action, script, command, workflow

**Audit Log**:
An immutable, chronological record of every Deployment, Operation and Change, with actor, target, what changed and outcome. It is the stored record behind **Activity**; the UI shows single entries when you tick **Show each step separately**.
_Avoid_: Event log

**Activity**:
The one history in the UI: a timeline that merges Audit Log entries, Operations, Deployments and Changes. It exists per Environment (the **Activity** tab) and for everything (`/activity`, **Activity** in the sidebar). Project-wide views (**Map**, **Cost & Billing**, **Access & setup**, **APIs** and the project's **Settings** tab) live in the project area (`/projects/{id}?tab=…`), separate from Environment workspaces (`/projects/{id}/environments/{envId}?tab=…`).
_Avoid_: Audit Log or Operations as a navigation label or destination name
