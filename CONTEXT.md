# Soldeck

A Bring Your Own Cloud (BYOC) control plane for one person on their own computer: it runs locally, acts as that person's own Google account, and gives them an opinionated interface for deploying applications and running day-2 operations across their GCP projects. There is no hosted version and no team mode.

## Language

**Organization**:
The owner of settings and connected Cloud Targets in the data model. Every install has one fixed Organization, the same constant everywhere. It is not a tenant and nothing selects it: there is one user, the signed-in Google account.
_Avoid_: Account, workspace, tenant, company

**Cloud Target**:
A GCP Project the user chose to manage with Soldeck, with its default region. Choosing it changes nothing in Google Cloud.
_Avoid_: GCP Project, cloud account, connection, target project

**Application**:
A logical software product or system grouped into one or more environments.
_Avoid_: Project, stack, repo

**Environment**:
An isolated stage of an Application (such as dev, staging, or prod) bound to a single Cloud Target.
_Avoid_: Stage, namespace, deployment target

### Identity & Safety

**Signed-in account**:
The Google account Soldeck acts as: the Application Default Credentials of the machine it runs on, confirmed once in Soldeck ("Sign in with Google" or "Continue as"). It is the actor in every Audit Log entry and in Cloud Audit Logs. Soldeck has no roles of its own: what the account may do is decided only by Google Cloud IAM.
_Avoid_: User role, viewer/operator/admin, operator account, principal, runtime identity

**Project access**:
What the Signed-in account can do in one GCP Project, read with `testIamPermissions` (read-only) and summarised per capability as full, partial, view or none. A control is disabled only when the account lacks the permission: "Your Google account doesn't have <permission> in <project>."
_Avoid_: Capability grant, role check

**Reachable project**:
A Cloud Target the Signed-in account can reach in Google Cloud right now: Google answers `projects.get` for it when asked as that account. Soldeck shows, and works on, only reachable projects. A project the account cannot reach is hidden everywhere and its queued work waits; nothing is deleted, and it is back when an account that can reach it signs in.
_Avoid_: Owned project, my projects, tenant, visible project (for anything but this rule)

**Deleted project**:
A Cloud Target whose GCP Project was deleted in Google Cloud, from Soldeck or outside it. Google keeps it for 30 days ("Deleted, restorable until <date>"), during which Restore brings it back; after that it is "Permanently deleted" and can only be removed from the list. Not the same as a disconnected project, where nothing changed in Google Cloud.
_Avoid_: Removed project, archived project, disconnected project

**Overridable warning**:
An "Are you sure?" check for an action Google allows but that is risky (a Protected Environment, a Soldeck system resource, an API in use, access for an identity from outside Google, a copied database, skipping a final backup). The server answers `409 confirmation_required` with the warnings; the same request proceeds once it confirms them, and the confirmation is recorded. Data-integrity guards (state locks, one operation at a time) are not warnings: they stay hard refusals.
_Avoid_: Block, lock, guard (for something the user can confirm), protected/refused

### Environment Resources

**Service**:
A long-running, network-accessible workload deployed inside an Environment.
_Avoid_: App, container, Cloud Run service, microservice

**Job**:
A finite, runnable task executed on demand or on a schedule inside an Environment (such as a database migration or batch worker).
_Avoid_: Task, worker, cron, script

**Database**:
A managed relational data store attached to an Environment.
_Avoid_: DB, Cloud SQL instance, datastore

**Secret**:
A versioned, sensitive configuration value injected into Services and Jobs at runtime.
_Avoid_: Env var, credential, config key

**Bucket**:
An object storage container scoped to an Environment.
_Avoid_: Blob store, GCS bucket, storage drive

**Schedule**:
A Cloud Scheduler job found in a Cloud Target that Soldeck did not create. It is always an External Resource: Soldeck lists it and can delete it, and never creates or changes one. The schedule of a Job is part of that Job, not a Schedule.
_Avoid_: Cron job, scheduler job, trigger

### Resource Ownership

**Managed Resource**:
A resource provisioned or explicitly adopted by the platform, granting full structural and operational lifecycle control.
_Avoid_: Platform resource, owned resource, greenfield resource

**External Resource**:
A pre-existing resource discovered in a Cloud Target outside platform management, supporting observation, safe day-2 operations and, after a confirmation, deletion from Google Cloud as the signed-in account. Services, Jobs, Databases, Secrets, Buckets and Schedules can be External Resources. Soldeck never reconfigures it. In the UI, External Resources appear in an Environment workspace's **Resources** tab (badged as "Existing in GCP") alongside Managed Resources and in the Project area's **Map** tab, rather than on a separate inventory page.
_Avoid_: Unmanaged resource, legacy resource, brownfield resource, imported resource, "External Resources" as a navigation label or page name

### Delivery & Operations

**Deployment**:
A versioned rollout of code or a container image to a Service or Job within an Environment, tracking its build, pre-deploy checks, and active revision.
_Avoid_: Release, push, build, rollout

**Operation**:
A tracked, auditable day-2 action executed against a Cloud Target, Environment, or resource (such as a schema migration, backup, restore, rollback, audit, or teardown).
_Avoid_: Runbook, action, script, command, workflow

**Audit Log**:
An immutable, chronological record of every Deployment, Operation, and structural change performed within an Organization, including actor, target, diff, and outcome. It is the stored record behind **Activity**; the UI shows single entries when you tick **Show each step separately**.
_Avoid_: Event log

**Activity**:
The one history surface in the UI: a timeline that merges Audit Log entries, Operations, Deployments, and structural changes. It exists per Environment workspace (the Activity tab, scoped to that Environment) and for the whole Organization (`/activity`). Project-wide views (**Map**, **Cost & Billing**, **Access & setup**, **APIs**, and **Project settings**) live in the Project area (`/projects/{id}?tab=…`), separate from Environment workspaces (`/projects/{id}/environments/{envId}?tab=…`).
_Avoid_: Audit Log or Operations as a navigation label or destination name
