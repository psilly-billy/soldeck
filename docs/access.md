# Access

This page covers the **Access & setup** tab of a project: what your own account can do there, who else has access to the project, and the project's service accounts (Google Cloud identities used by services and tools). Everything on this page uses Google Cloud IAM (Google Cloud's permission system). Soldeck has no permission system of its own.

## In short

- Soldeck shows what your signed-in Google account can do in the project, who else has direct access, and the project's service accounts.
- You can add, change or remove project members using access presets or individual IAM roles.
- Soldeck warns you and asks for confirmation before broad or risky changes, such as granting Owner or removing your own access.
- Access inherited from folders or organisations is not shown here, and Soldeck does not create service account JSON keys.

## Where it is

![The Access & setup tab: My access, Members, and the Advanced section](images/access.png)

Open a project and choose **Access & setup**. The page has three parts:

1. **My access**: what the account you signed in with can do here, and the roles it holds directly on the project.
2. **Members**: who has access to the project, and how much.
3. **Advanced: IAM bindings & service accounts**: every role binding and every service account.

## What your account can do here

This strip shows one chip for each capability: Deploy, Databases, Buckets, Secrets, Access, APIs, Billing, and Logs & metrics. Each chip shows a level: Full, Partial, View only, or None. Choose **Check my access again** to ask Google right away, for example after someone grants you a role. [Safety and permissions](safety-and-permissions.md#how-soldeck-shows-what-your-account-may-do) explains how the levels are worked out.

Your account needs these permissions to use this page:

- To read this page: `resourcemanager.projects.getIamPolicy` and `iam.serviceAccounts.list`.
- To change access: `resourcemanager.projects.setIamPolicy`.
- To create a service account: `iam.serviceAccounts.create`.
- To disable or enable a service account: `iam.serviceAccounts.disable` or `iam.serviceAccounts.enable`.

A button your account cannot use is disabled. Point at it, or focus it, to see the missing permission.

## Members

The **Members** panel answers "who has access to this Google Cloud project, and how much". Changes go straight to Google Cloud IAM. Members appear in three groups:

- **People, groups and other members**
- **Service accounts with access**
- **Google-managed service agents**

Each row shows the kind of member (Person, Group, Service account, Domain, Everyone, Workload identity, Deleted account or Other) and an access level:

- A preset name, when the member's roles match one.
- **Owner** or **Editor**, for those basic roles.
- **Conditional only**, when every role the member holds has a condition.
- **Custom**, in all other cases.

### Access presets

| Preset | What it grants |
|---|---|
| **Viewer** | `roles/viewer` |
| **Developer** | Viewer, plus `roles/run.developer`, `roles/cloudsql.client`, `roles/secretmanager.secretAccessor`, `roles/secretmanager.secretVersionAdder`, `roles/storage.objectAdmin`, `roles/logging.viewer` |
| **Admin** | Viewer and `roles/logging.viewer`, plus `roles/run.admin`, `roles/cloudsql.admin`, `roles/secretmanager.admin`, `roles/storage.admin`, `roles/artifactregistry.admin`, `roles/serviceusage.serviceUsageAdmin`, `roles/iam.serviceAccountUser` |

No preset contains Owner or Editor. Those are offered separately as **Basic role: Owner** and **Basic role: Editor**. Granting or revoking either one always asks for confirmation.

The Admin preset includes `roles/iam.serviceAccountUser`. With it, a member can run code as any service account in the project and use that account's access. So adding someone as Admin asks for confirmation too (see the warnings below).

### Add, change and remove

- **Add member**: adds a person, a group, a service account, a domain, everyone or a workload identity, with either a preset or a basic role.
- **Change access**: moves a member to another preset while keeping any roles outside the presets. Choosing a basic role adds that role and keeps every other role the member has. Change single roles under **Advanced: IAM bindings & service accounts**.
- **Roles**: lists the roles a member holds.
- **Remove**: takes away the member's roles on the project. Roles with a condition stay.

A deleted account can only be removed. It cannot be granted anything.

## Advanced: bindings and service accounts

**Project IAM bindings** lists every role binding in the project, with a filter:

- **Grant role**: adds one role for one member. The role must be a predefined role or a custom role of this project.
- **Revoke**: removes one binding.
- **Broad role**: marks Owner and Editor.
- **Can raise its own access**: marks a role that lets its member give themselves more access (see the list below). Hover over it to read why.
- **Conditional (read-only)**: marks a binding that has a condition. Soldeck shows these and never changes them.

**Service accounts in this project** lists the project's service accounts:

- **Create service account**: creates a service account. Soldeck does not create JSON keys for it.
- **Disable** and **Enable**: switch an account off and on. You type its email address to confirm.
- A notice headed **Broad service account roles detected** appears when a service account holds Owner or Editor.

## Warnings you may be asked to confirm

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

### Roles that let a member raise their own access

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

## How a change is applied

- Soldeck reads the project's IAM policy, updates it and writes it back with Google's version check. If someone else changed the policy in between, Soldeck does not write. Instead, it loads the new policy and asks you to review and confirm again. An API client gets "Project IAM policy changed. Refresh and retry."
- An API client that sends a request body Soldeck cannot use gets HTTP `400` with code `invalid_request`. Missing fields and fields that are not allowed are listed together in `problems` (for example "Missing: requestId, expectedEtag." and "Not allowed: role_name."; at most 10 names, each cut to 64 characters, then "and N more"). A field with a wrong value is answered one at a time: `error` names it and what it must be. `expected` describes every field of the expected body.
- Only bindings without a condition are changed.
- An access change waits its turn behind a change that is still running in the same project. See [Waiting for a running change](safety-and-permissions.md#waiting-for-a-running-change).
- Every grant, revoke and service account change is recorded in **Activity** with your account as the actor.

## What this page does not show

This page shows direct bindings on the project only. It does not evaluate access inherited from a folder or an organisation, membership of groups, or whether a condition applies. A person may therefore have more access than this page shows. Use the Google Cloud console for the full picture.

Soldeck does not create service account keys. It also does not read or change access set on a folder or an organisation.

## Related pages

- [Safety and permissions](safety-and-permissions.md): how permissions are checked, and every warning.
- [Services and Jobs: workload identities](service-operations.md): the service accounts Soldeck creates for services and jobs.
- [SECURITY.md](../SECURITY.md): the identity model.
