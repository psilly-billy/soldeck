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

A button your account cannot use is disabled. Point at it, or focus it, to see the missing permission. **Disable** and **Enable** for a service account are not checked beforehand: Google checks them when you confirm.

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
| Give access to everyone, to all signed-in Google accounts, or to a domain | The project becomes reachable by people you did not name |
| Grant a role to a workload or workforce identity, or a Kubernetes service account | The identity comes from outside Google |
| Remove a role from your own account | You may lock yourself out |
| Remove the last Owner | Nobody may be left who can manage the project |
| Remove access from a Google-managed service agent | A Google service in the project may stop working |
| Remove access from, or disable, one of Soldeck's own service accounts (for example the webhook receiver's) | That part of Soldeck may stop working |
| Change access in a project that runs a Protected environment | The change can affect that environment |

## How a change is applied

- Soldeck reads the project's IAM policy, updates it and writes it back with Google's version check. If someone else changed the policy in between, Soldeck does not write. Instead, it loads the new policy and asks you to review and confirm again. An API client gets "Project IAM policy changed. Refresh and retry."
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
