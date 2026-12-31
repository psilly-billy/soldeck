# See and change who has access to a project

This page helps you check what your Google account can do in a project, and add, change or remove other people's access on the **Access & setup** tab.

> **In short**
> - **My access** shows what your signed-in Google account can do here. **Check my access again** asks Google right away.
> - **Members** lists who has direct access. Add or change members with a preset (**Viewer**, **Developer**, **Admin**) or a basic role.
> - Soldeck asks you to confirm broad or risky changes, such as granting Owner or removing your own access.
> - Everything uses Google Cloud IAM (Google Cloud's permission system). Soldeck has no permission system of its own.
> - Access inherited from folders or organisations is not shown, and Soldeck never creates service account keys.

![The Access & setup tab: My access, Members, and the Advanced section](images/access.png)

Open a project and choose **Access & setup**. It has three parts: **My access**, **Members**, and **Advanced: IAM bindings & service accounts**.

## Check what your account can do

**My access** shows one chip per capability: Deploy, Databases, Buckets, Secrets, Access, APIs, Billing, and Logs & metrics, each **Full**, **Partial**, **View only** or **None**, and the roles your account holds directly on the project. After someone grants you a role, choose **Check my access again**. How the levels are worked out: [Safety and permissions](safety-and-permissions.md).

A button your account cannot use is disabled. Point at it, or focus it, to see the missing permission.

## Add, change or remove a member

The **Members** panel answers "who has access to this project, and how much". Changes go straight to Google Cloud IAM.

1. **Add member**: choose a person, group, service account, domain, everyone or workload identity, and a preset or a basic role (**Basic role: Owner**, **Basic role: Editor**).
2. **Change access**: move a member to another preset. Roles outside the presets are kept. Choosing a basic role adds it and keeps every other role.
3. **Roles**: see the roles a member holds.
4. **Remove**: take away the member's roles on the project. Roles with a condition stay.

Members are grouped into **People, groups and other members**, **Service accounts with access** and **Google-managed service agents**. Each row shows the kind (Person, Group, Service account, Domain, Everyone, Workload identity, Deleted account or Other) and a level: a preset name, **Owner** or **Editor**, **Conditional only** (every role has a condition), or **Custom**. A deleted account can only be removed.

## Grant or revoke a single role

Under **Advanced: IAM bindings & service accounts**, **Project IAM bindings** lists every binding with a filter.

- **Grant role**: one role for one member. It must be a predefined role or a custom role of this project.
- **Revoke**: removes one binding.
- Markers: **Broad role** (Owner and Editor), **Can raise its own access** (hover for why; see [the list](#roles-that-let-a-member-raise-their-own-access)), **Conditional (read-only)** (Soldeck shows these and never changes them).

## Manage service accounts

**Service accounts in this project** lists the project's service accounts (Google identities used by software).

- **Create service account**: creates one. Soldeck does not create JSON keys for it.
- **Disable** / **Enable**: type the account's email address to confirm.
- **Broad service account roles detected** appears when a service account holds Owner or Editor.

## Reference

### Permissions this page needs

| To | Permission |
|---|---|
| Read the page | `resourcemanager.projects.getIamPolicy`, `iam.serviceAccounts.list` |
| Change access | `resourcemanager.projects.setIamPolicy` |
| Create a service account | `iam.serviceAccounts.create` |
| Disable or enable one | `iam.serviceAccounts.disable`, `iam.serviceAccounts.enable` |

### Access presets

| Preset | What it grants |
|---|---|
| **Viewer** | `roles/viewer` |
| **Developer** | Viewer, plus `roles/run.developer`, `roles/cloudsql.client`, `roles/secretmanager.secretAccessor`, `roles/secretmanager.secretVersionAdder`, `roles/storage.objectAdmin`, `roles/logging.viewer` |
| **Admin** | Viewer and `roles/logging.viewer`, plus `roles/run.admin`, `roles/cloudsql.admin`, `roles/secretmanager.admin`, `roles/storage.admin`, `roles/artifactregistry.admin`, `roles/serviceusage.serviceUsageAdmin`, `roles/iam.serviceAccountUser`, `roles/iam.serviceAccountAdmin`, `roles/compute.networkAdmin`, `roles/compute.loadBalancerAdmin`, `roles/compute.securityAdmin`, `roles/servicenetworking.networksAdmin`, `roles/dns.admin`, `roles/cloudscheduler.admin`, `roles/pubsub.admin`, `roles/monitoring.editor` and `roles/cloudbuild.builds.editor` |

No preset contains Owner or Editor; granting or revoking either always asks first. The Admin preset includes `roles/iam.serviceAccountUser`, `roles/iam.serviceAccountAdmin` and `roles/cloudbuild.builds.editor`, which can raise a member's own access, so adding someone as Admin asks too.

Admin still does not include the role that changes project access (`roles/resourcemanager.projectIamAdmin`), because whoever holds it can give themselves any role, including Owner. Without it, a person cannot attach a service or job to a database (that grants the workload's Cloud SQL role on the project's access policy, which needs `resourcemanager.projects.setIamPolicy`); the database form shows this and disables saving when a new workload is chosen.

A member who was given Admin before this version holds only the earlier roles and shows as **Custom** until Admin is granted again.

Saving a resource also checks the supporting permissions the change needs so the form disables Save upfront instead of Google refusing part way through: `iam.serviceAccounts.create` for a new service or job (and for a job's first schedule), `cloudscheduler.jobs.create` and `run.jobs.setIamPolicy` for a job's first schedule, `compute.networks.create` and `servicenetworking.services.addPeering` for an environment's first database, `resourcemanager.projects.setIamPolicy` when attaching a new service or job to a database, and `dns.managedZones.create` (plus `compute.networks.create` if the environment has no private network yet) when giving an Internal service the environment's first caller. See [Safety and permissions](safety-and-permissions.md) for the full list.

### Warnings you may be asked to confirm

Google allows all of the following, so Soldeck asks you to confirm and then does what you say. Your confirmation is recorded.

| You are about to | Why Soldeck asks |
|---|---|
| Grant or revoke Owner or Editor | These roles reach almost everything in the project |
| Grant a role that lets the member raise their own access (listed below) | The member can make themselves Owner, or act as a service account and use its access |
| Give access to everyone, to all signed-in Google accounts, or to a domain | The project becomes reachable by people you did not name |
| Grant a role to a workload or workforce identity, or a Kubernetes service account | The identity comes from outside Google |
| Remove a role from your own account | You may lock yourself out |
| Remove the last Owner | Nobody may be left who can manage the project |
| Remove access from a Google-managed service agent | A Google service in the project may stop working |
| Remove access from, or disable, one of Soldeck's own service accounts (for example the webhook receiver's) | That part of Soldeck may stop working |
| Change access in a project that runs a Protected environment | The change can affect that environment |

#### Roles that let a member raise their own access

Granting one of these roles asks for confirmation, like Owner. The dialog shows the reason. Taking the role away is not asked.

| Role | Why |
|---|---|
| Project IAM Admin (`roles/resourcemanager.projectIamAdmin`) | It can change who has access to the project, so it can give itself any role, including Owner. |
| Security Admin (`roles/iam.securityAdmin`) | It can change who has access to the project and its resources, so it can give itself any role, including Owner. |
| Role Administrator (`roles/iam.roleAdmin`) | It can add any permission to the project's custom roles, including roles it already holds. |
| Service Account Admin (`roles/iam.serviceAccountAdmin`) | It can change who may use each service account, so it can let itself act as any of them. |
| Service Account Token Creator (`roles/iam.serviceAccountTokenCreator`) | It can act as any service account in the project and use all of its access. |
| Service Account Key Admin (`roles/iam.serviceAccountKeyAdmin`) | It can create a key for any service account, then sign in as it. |
| Service Account User (`roles/iam.serviceAccountUser`) | It can run code as any service account, and so use that account's access. |
| Service Account OpenID Connect Identity Token Creator (`roles/iam.serviceAccountOpenIdTokenCreator`) | It can prove it is any service account to services that accept identity tokens, such as private Cloud Run services. |
| Workload Identity User (`roles/iam.workloadIdentityUser`) | It can act as any service account from a workload. |
| Cloud Build Editor (`roles/cloudbuild.builds.editor`) | It can run builds, and a build runs with the access of the build service account, which may be more than this role gives. |
| Deployment Manager Editor (`roles/deploymentmanager.editor`) | It can create deployments, which Google's own service agent carries out with Editor access to the project. |
| Environment and Storage Object Administrator (`roles/composer.environmentAndStorageObjectAdmin`) | It can put code in a Cloud Composer environment's bucket, and that code runs with all the access of the environment's service account. |

A role is on this list when it lets the member, on its own, give itself more access, or run code with the access of a service account or of one of Google's service agents. Roles that also need Service Account User to run code as a service account (for example Cloud Run Developer, Cloud Functions Developer, Compute Instance Admin or Dataflow Developer) are not listed separately: Service Account User is on the list, so granting it is asked.

Soldeck does not read which permissions a custom role holds, so granting a custom role is not asked.

## What can go wrong

| Symptom | What it means |
|---|---|
| A button is disabled | Your account lacks the permission; point at the button to see which. |
| "Project IAM policy changed. Refresh and retry." | Someone changed the policy meanwhile. Soldeck did not write; it loads the new policy and asks you to confirm again. |
| A person has more access than the page shows | Access from a folder, organisation or group is not shown. Check the Google Cloud console. |
| A change waits | Another change in the same project is still running. See [Safety and permissions](safety-and-permissions.md). |

More: [Google Cloud refused or was busy](fix-changes.md#google-cloud-refused-or-was-busy).

## How it works

- Soldeck reads the project's IAM policy, updates it and writes it back with Google's version check. If someone else changed the policy in between, Soldeck does not write. Instead, it loads the new policy and asks you to review and confirm again. An API client gets "Project IAM policy changed. Refresh and retry."
- An API client that sends a request body Soldeck cannot use gets HTTP `400` with code `invalid_request`. Missing fields and fields that are not allowed are listed together in `problems` (for example "Missing: requestId, expectedEtag." and "Not allowed: role_name."; at most 10 names, each cut to 64 characters, then "and N more"). A field with a wrong value is answered one at a time: `error` names it and what it must be. `expected` describes every field of the expected body.
- Only bindings without a condition are changed.
- An access change waits its turn behind a change still running in the same project.
- Every grant, revoke and service account change is recorded in **Activity** with your account as the actor.

### What this page does not show

This page shows direct bindings on the project only. It does not evaluate access inherited from a folder or an organisation, membership of groups, or whether a condition applies. A person may therefore have more access than this page shows. Use the Google Cloud console for the full picture.

Soldeck does not create service account keys. It also does not read or change access set on a folder or an organisation.

Connecting a local AI agent to Soldeck does not use Google Cloud IAM or a service account key. It uses a separate, weaker Soldeck agent key created in **Soldeck settings → AI agents**; see [Connect an AI agent to Soldeck](ai-agents.md) (and [Sign in, and link your browser to Soldeck](signing-in.md#link-your-browser-once) for Soldeck's own access key).

## Related pages

- [Safety and permissions](safety-and-permissions.md): how permissions are checked, and every warning.
- [Connect an AI agent to Soldeck](ai-agents.md): separate, weaker agent keys for local AI agents.
- [Services and jobs: identities, recovery and traffic](service-operations.md#workload-service-accounts): the service accounts Soldeck creates for services and jobs.
- [SECURITY.md](../SECURITY.md): the identity model.
