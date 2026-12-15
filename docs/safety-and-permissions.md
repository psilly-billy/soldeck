# Safety and permissions

This page explains what Soldeck can do in your Google Cloud projects, what it asks you to confirm, and what it refuses. It also explains which projects you see and how Soldeck hides sensitive values on screen.

## In short

- Soldeck acts as your signed-in Google account, so Google Cloud IAM decides what you can do.
- Where you lack permission, Soldeck turns off the control and names the missing permission.
- Risky actions show a warning you can confirm, while a few safety checks cannot be bypassed.
- Protected environments wait for you to type the environment name before applying changes to resources.

## Soldeck acts as you

Soldeck has no roles or accounts of its own. Every read and every change runs as the Google account you signed in with. Because of this, Google Cloud IAM (Google's permission system) alone decides what is allowed. When Google refuses something, Soldeck shows Google's reason in plain words. See [SECURITY.md](../SECURITY.md) and [ADR 0005](adr/0005-act-as-the-signed-in-google-account.md) for the details.

## How Soldeck shows what your account may do

![A project where the account can only look: the levels per capability and the missing permissions](images/access-read-only.png)

Soldeck asks Google which permissions your account holds in each project using `testIamPermissions`, a read-only call. It groups the answer into eight capabilities: Deploy, Databases, Buckets, Secrets, Access, APIs, Billing, and Logs & metrics.

- Each capability shows as **Full**, **Partial**, **View only** or **No access**. On a project's **Access & setup** tab, the last level is called **None**.
- Each project shows as **Full control**, **Partial control**, **Read-only** or **No access**.
- A fold-out named **What's missing** lists the permissions your account lacks.

Soldeck never turns a control off because of a role of its own. It disables a button or field when your account lacks the Google Cloud permission it needs. It also disables controls when the project is disconnected, or when another action has to finish first. Point at a disabled button, or focus it, to see the reason, for example:

```text
Your Google account doesn't have run.services.create in acme-shop-prod.
```

While the check runs, the reason reads `Checking what your Google account can do…`. If Soldeck cannot reach Google to check, it disables nothing and lets Google decide when you act.

Soldeck keeps the answer for 15 minutes. Click **Check my access again** to ask Google again right away. You find it on the Projects page and in a project's **Access & setup** tab, under **What your account can do here**. Use it after someone grants you a role.

## What Soldeck changes in a project, and when

| Action | What changes in Google Cloud | Permission your account needs |
|---|---|---|
| Choosing a project | Nothing. Soldeck only reads. | `resourcemanager.projects.get`, so the project is visible to you |
| Creating a project | Soldeck creates the project and, if you chose a billing account, links it. The project gets one label, `soldeck-creation`, so Soldeck recognises it after a restart. It creates no bucket and turns on no APIs. | `resourcemanager.projects.create` where the project goes, `billing.resourceAssociate` on the billing account |
| The first change in a project | Soldeck creates a private bucket named `<project-id>-soldeck-state` to store its record of what it creates. The change preview says so. | `storage.buckets.create` |
| A deploy or another change | Soldeck turns on the Google Cloud APIs the change needs, and names each one in the change preview. It creates the resources you asked for, with a service account (a Google Cloud identity) for each service or job. | The permissions for that kind of resource |
| A deploy from an image, or its tag list | Nothing beyond the deploy itself. Soldeck reads an Artifact Registry image's tags and digest as you, and a public Docker Hub image's without signing in (Soldeck holds no Docker Hub account). A tag is pinned to its digest when you deploy. | `artifactregistry.tags.get`, `artifactregistry.versions.get`, `artifactregistry.versions.list` and `artifactregistry.repositories.downloadArtifacts` on the image's repository (all in Artifact Registry Reader), for an Artifact Registry image given by tag, for its tag list, and to check what a revision of a multi-platform image runs |
| A deploy of a ghcr.io or quay.io image | The first deploy in a project and region creates the remote repository `soldeck-ghcr` or `soldeck-quay` in Artifact Registry, after you confirm it. It stays when an environment is deleted. See [ADR 0020](adr/0020-pull-public-registries-through-a-remote-repository.md). | `artifactregistry.repositories.get` (Artifact Registry Reader) to check the repository, and `artifactregistry.repositories.create` (Artifact Registry Administrator, or Owner) the first time |
| A deploy from GitHub | Soldeck also creates a Docker repository in Artifact Registry, a short-lived source bucket and a Cloud Build build. See [Deploys from GitHub](github-deploys.md). | `cloudbuild.builds.create`, among others |
| A change on the **Access & setup** tab | Soldeck updates the project IAM policy, or creates a service account. See [Access](access.md). | `resourcemanager.projects.setIamPolicy`, `iam.serviceAccounts.create`, and `iam.serviceAccounts.disable` or `iam.serviceAccounts.enable` to turn a service account off or on. Soldeck checks these first: without one, the button is disabled and names the missing permission. |
| Turning an API on or off | Soldeck turns that one API on or off. See [APIs](apis.md). | `serviceusage.services.enable`, `serviceusage.services.disable` |
| **Delete `<kind>`…** on something Soldeck did not create | Soldeck deletes that one resource, after you confirm. | The delete permission for that kind of resource |
| **Disconnect project** | Nothing. The project leaves Soldeck's list and its resources keep running, and Google keeps billing for them. Soldeck keeps your environments and history, and you can reconnect it from the Projects page. While Soldeck still manages resources there, you type the project ID first. | None |
| **Delete project** | Google deletes the project and everything in it, including what other Soldeck installs and other people made. Before you confirm, the dialog reads the project again and lists it. | `resourcemanager.projects.delete` |
| **Restore** on the Projects page | Google restores a deleted project. | `resourcemanager.projects.undelete` |

Some notes on this table:

- Most resources need billing. Without a billing account, most things you deploy into a new project fail until you link one.
- A change preview changes nothing in Google Cloud when the change waits for your approval, which it does in a Protected environment and in any environment that reviews changes to resources. The preview names the APIs Soldeck will turn on, and Soldeck turns them on only when you apply. If the project has no records bucket yet, Soldeck asks you to approve creating it as a separate step before the preview. In an environment that does not review changes, your request counts as the approval, so Soldeck turns on the APIs and creates the records bucket while preparing the preview. The bucket holds only small record files.
- The change preview lists, under each resource, the settings a change sets, with the value before and after ("Max instances: 1 → 2"). A setting Soldeck has no plain name for is counted ("and 1 other setting") rather than named, so an update never shows as a bare resource line. Some values are never shown: environment variables are named without their values (one that reads a Secret names the Secret and its version), and a container command or arguments and anything OpenTofu marks sensitive read "changed". Other values, such as labels, database flags and descriptions, are shown as they are, so do not put secrets in them. See [How it works](how-it-works.md#the-log-and-activity).
- External resources (services, jobs, databases, secrets, buckets and Cloud Scheduler jobs found in the project that Soldeck did not create) appear as "Existing in GCP". Soldeck never changes them on its own. See [Existing resources](existing-resources.md).
- Find **Delete project** in the project's **Settings** tab, under **Danger zone**. Google keeps a deleted project for 30 days, and you can restore it until then.
- **Disconnect project** and **Delete project** do different things. The first only changes Soldeck's list.

## Warnings you can confirm

![The warning before granting Owner, with Cancel and Continue anyway](images/warning-owner.png)

Soldeck adds no restrictions on top of Google Cloud. When an action is allowed but risky, it asks "Are you sure?" and lists what could go wrong. You can still go ahead. Soldeck records the warnings you confirmed with the action in **Activity**.

| Warning | When you see it |
|---|---|
| Protected Environment | You turn protection off, delete an application that has Protected environments, or make a project-wide change in a project with a Protected environment. Project-wide changes include access, APIs, or deleting a bucket or an existing resource. You also see it when you write a new secret value, deploy an image that takes traffic at once, deploy from a Git source never confirmed for that environment, or change custom domains on a service used by more than one Protected environment. |
| Soldeck's own resources | You delete or change a bucket holding Soldeck's records or GitHub build sources, the `soldeck` image repository, the webhook receiver or its service account, a resource labelled as part of Soldeck, or the built-in database or user of a Cloud SQL instance. This does not cover the service accounts of your own services and jobs. |
| API in use | You turn off an API that something in the project uses, or that Soldeck needs. |
| Basic role | You grant or revoke Owner or Editor. |
| Raises own access | You grant a role that lets the member make themselves Owner or act as a service account, such as Project IAM Admin, Security Admin or Service Account Token Creator. The full list is in [Access](access.md). |
| Public access | You give access to everyone, to every signed-in Google account, or to a whole domain. |
| Identity from outside Google | You grant a role to a workload or workforce identity, or to a Kubernetes service account. |
| Your own access | You remove a role from your own account, or remove the last Owner. |
| Google service agent | You remove access from an account that Google manages for one of its services. |
| Still in use | You delete something still in use. This covers an existing bucket or schedule managed by an environment or another install, an existing database used by a managed service (one Soldeck created) or job, an environment that still has resources, or a kept backup of a database that still exists. |
| Not empty | You delete a bucket together with the files in it (or a bucket Soldeck could not list). Asked again when you approve a deletion that waited, if the bucket holds more files by then. Its own code (`not_empty`), so confirming that something else uses a bucket never also confirms deleting its files. |
| Not created by Soldeck | You delete an existing resource, change traffic or domains on a Cloud Run service Soldeck did not create, or delete an application that holds adopted resources. |
| Skipping a safety step | You delete a database without a final backup. |
| Permanent delete | A request deletes a managed service, job or secret, tears down an environment or deletes an application without another confirmation. The delete dialogs in the app confirm it for you; a bare API request is asked. |
| Only environment | You delete the only environment of a connected project. |
| Expensive change | A change adds more than $100 a month to Soldeck's cost estimate (you can change the amount in **Settings**), or lets a database's storage grow with no limit, or adds a fixed charge Soldeck has no price for. Asked in every environment, also one that does not review its changes. See [Billing and cost](billing-and-cost.md#asking-before-an-expensive-change). |
| Review changes off | You turn off **Review changes to resources before they are applied** in an environment's settings, or create a Standard environment with it off. Its changes then apply as soon as their preview is ready. |
| Copied database | Soldeck sees another install working on the same environment, usually after a database was copied or restored. See [Two installs on one project](multiple-installs.md). |

For API clients: the server answers HTTP `409` with code `confirmation_required` and a `warnings` list. Send the same request again with the warning codes in `confirmOverrides`.

## Hard refusals

A few checks protect data and Soldeck's own records. You cannot confirm past them.

- **One change at a time.** An environment runs one change to resources at a time. While one is planning, waiting for approval, applying or needing recovery, Soldeck refuses a second one: "This Environment already has an active structural change."
- **The OpenTofu state lock.** Two installs never apply the same state at the same moment.
- **Another install's resources.** Soldeck shows any resource managed by another Soldeck install as read-only: "This resource is managed by another Soldeck install. Soldeck shows it read-only here and will not change it." It also refuses background work on an environment with an unresolved install conflict.
- **Input checks.** Names, roles, members, regions and sizes must be valid before Soldeck sends anything to Google.
- **Delete project.** Allowed only when nothing Soldeck manages remains in the project and no work is running or queued there: "This project still has things Soldeck manages. Remove them first, then delete the project."
- **Typed names.** Deleting an existing resource requires its exact name. Disconnecting a project in which Soldeck still manages resources, or has changes running or waiting, requires the project ID, because those resources keep running and keep costing money. Turning off an API requires its service name. A database with deletion protection must have it turned off first.

## Waiting for a running change

When your request has to wait for a change still running in the same project, Soldeck says so, for example "Waiting for the change that adds the database orders-db to finish in My project." The dialog is titled **Waiting for another change** and links to the running change.

Soldeck carries on by itself once that change finishes. Nothing has changed until then. Click **Stop waiting**, press the Escape key, or leave the page to cancel your request.

For API clients, this returns HTTP `409` with code `waiting_for_change`, a `Retry-After` header of 3 seconds, and a `waitingFor` object with `kind`, `id`, `label`, `href` and `projectName`. Send the same request again. Because this is not a warning, you cannot confirm past it.

## Protected Environments

Each environment is either Standard or Protected. You choose when you create it, and you can change it later in the environment's **Settings** tab under **Change protection**. This choice only changes Soldeck's records, and anyone signed in can make it.

| | Standard | Protected |
|---|---|---|
| A change to resources | Waits in **Activity** for **Apply change** while **Review changes to resources before they are applied** is on, which it is for every new environment. With it off, applies as soon as the preview is ready. An environment made before this setting existed keeps applying at once until you turn it on in its **Settings**. | Always waits in **Activity** until you type the environment's exact name |
| Tearing the environment down | Starts as soon as you confirm | Shows a destroy preview first, approved from **Activity** |
| A deploy to a service | Can take traffic right away | A deploy from Git, pushes included, always arrives as a candidate without traffic. A container image deploy arrives without traffic unless you confirm a warning. |
| A new Git source | Used as entered | Confirmed by typing the environment name |
| Database deletion protection | Your choice | Always on |

Turning protection off triggers a warning you must confirm.

## Which projects you see

Soldeck shows and works on only the projects your signed-in account can reach in Google Cloud right now.

- Soldeck hides any project your account cannot reach everywhere. An id that addresses something in a hidden project (in the path of a link or request, or as the thing a request acts on) gets the same `404 Not found.` answer as an id that does not exist.
- An id that only filters a list is never refused. Activity for one Environment, the operations of one grouping or a project's settings tab for one Environment open for any id. For an id in a hidden project, or one that no longer exists, they show an empty list or the default view, the same for both. So history stays readable after something is deleted.
- A hidden id placed anywhere else in a request, such as free text, is refused, while an unknown id there is not; [Known limits](known-limits.md#more-than-one-google-account-on-the-same-computer) says what that gives away.
- Background work for a hidden project waits, and nothing is deleted.
- The project reappears when an account that can reach it signs in.
- Soldeck checks again after 15 minutes, after you sign out and in, and at once (at most once a minute) when a request of an account with a hidden project names a hidden project or addresses something that does not exist.
- On a copied database, "No, this is a copy" applies only to projects your account can reach and is recorded per project. Taking over an install id that also covers hidden projects always asks first without naming or counting them, records an Activity entry per covered project, and shows a notice to each other account that reaches those projects. The notice is kept per account on the server, so it shows in every browser until that account closes it. A later take-over of something else does not remove it; it ends by itself only when the same project is taken over again or the install gets a new id.
- One answer shows as one Activity entry, counting only what your account can reach, in the list and when you open it. Activity narrowed to one project shows that project's part.
- A project cannot be deleted while an unfinished deletion still has work in it. When that deletion also covers a project you cannot reach, Soldeck names nothing of it and tells you to sign in with an account that reaches all of it.

This keeps one person's projects out of another person's view on a shared computer. It is not a security boundary because both accounts use the same local database. See [ADR 0006](adr/0006-show-only-reachable-projects.md), [Signing in](signing-in.md) and [SECURITY.md](../SECURITY.md#what-another-google-account-sees-on-the-same-computer).

## Hiding sensitive details on screen

![The Settings page: the signed-in Google account, blurred, and the two Privacy on screen switches](images/privacy.png)

Soldeck blurs sensitive values by default so a screenshot or a shared screen does not show them.

- **Hide sensitive details** is on by default. It blurs email addresses, account and organisation IDs, local file paths, database addresses and GitHub account names.
- **Also hide project IDs** is off by default. It blurs project IDs and removes them from the page title in the browser tab.
- Click a blurred value, or focus it and press Enter or Space, to show it. Click it again to hide it.
- A blurred value inside a button, link or menu item cannot be clicked on its own. Hold Alt while you point at it, or while its button has keyboard focus. It stays visible until you release Alt.
- The copy button next to a blurred value copies the real value.

Find both switches on the Settings page under **Privacy on screen**. The account menu also has one item for the first switch: **Show sensitive details** when values are hidden, and **Hide sensitive details** when they are shown. Your choice is saved in this browser only.

This feature is for screenshots and people looking at your screen. It is not a security boundary: the page still loads the values, and anyone using the browser can show them.

## Who can reach Soldeck

- The web server listens on `127.0.0.1` only.
- Every request must carry your access key, a secret only your user account on this computer can read. A browser gets it once, by opening the link `pnpm start` prints. Other users of the computer, and their programs, cannot use Soldeck as you. Software running as you still can.
- Do not put a proxy or tunnel in front of it. See [Signing in](signing-in.md#link-your-browser-once).
