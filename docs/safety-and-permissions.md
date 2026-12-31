# Safety and permissions

This page tells you what Soldeck can change in your Google Cloud projects, how you review and approve a change, what it asks you to confirm, and what it refuses.

> **In short**
> - Soldeck acts as your signed-in Google account, so Google Cloud IAM decides what you can do. Where you lack a permission, Soldeck turns the control off and names the permission.
> - In a new environment, every change to resources shows a preview and waits until you click **Apply change**. A Protected environment also asks you to type its name.
> - Nothing changes in Google Cloud before you approve: you can always **Discard this change** instead.
> - Risky actions show a warning you can confirm. A few safety checks cannot be confirmed past.
> - Soldeck shows only the projects your account can reach, and blurs sensitive values on screen.

## Soldeck acts as you

Soldeck has no roles or accounts of its own. Every read and every change runs as the Google account you signed in with, so Google Cloud IAM (Google's permission system) alone decides what is allowed. When Google refuses something, Soldeck shows Google's reason in plain words. See [ADR 0005](adr/0005-act-as-the-signed-in-google-account.md) and [SECURITY.md](../SECURITY.md).

## How Soldeck shows what your account may do

![A project where the account can only look: the levels per capability and the missing permissions](images/access-read-only.png)

Soldeck asks Google which permissions your account holds in each project with `testIamPermissions`, a read-only call. It groups the answer into eight capabilities: Deploy, Databases, Buckets, Secrets, Access, APIs, Billing, and Logs & metrics.

- Each capability shows as **Full**, **Partial**, **View only** or **No access**. On a project's **Access & setup** tab, the last level is called **None**.
- Each project shows as **Full control**, **Partial control**, **Read-only** or **No access**.
- A fold-out named **What's missing** lists the permissions your account lacks.

A button is disabled only when your account lacks the Google Cloud permission it needs, the project is disconnected, or another action has to finish first. Point at it, or focus it, to see the reason:

```text
Your Google account doesn't have run.services.create in acme-shop-prod.
```

While the check runs, the reason reads `Checking what your Google account can do…`. If Soldeck cannot reach Google to check, it disables nothing and lets Google decide when you act.

Soldeck keeps the answer for 15 minutes. After someone grants you a role, click **Check my access again**: on the Projects page, or in a project's **Access & setup** tab under **What your account can do here**.

## What Soldeck changes in a project, and when

| Action | What changes in Google Cloud | Permission your account needs |
|---|---|---|
| Choosing a project | Nothing. Soldeck only reads. | `resourcemanager.projects.get`, so the project is visible to you |
| Creating a project | Soldeck creates the project and, if you chose a billing account, links it. The project gets one label, `soldeck-creation`, so Soldeck recognises it after a restart. No bucket, no APIs. | `resourcemanager.projects.create` where the project goes, `billing.resourceAssociate` on the billing account |
| The first change in a project | Soldeck creates a private bucket named `<project-id>-soldeck-state` for its record of what it creates. It holds only small record files. | `storage.buckets.create` |
| A deploy or another change | Soldeck turns on the Google Cloud APIs the change needs, named in the change preview. It creates the resources you asked for, with a service account (a Google Cloud identity) for each service or job. | The create or update permission for that kind of resource, plus `iam.serviceAccounts.create` for a new service or job |
| Adding a schedule to a job | Creates a Cloud Scheduler job, its caller service account and the permission to start the job. | `cloudscheduler.jobs.create`, `run.jobs.setIamPolicy` and `iam.serviceAccounts.create` |
| Giving an Internal service the environment's first caller | Connects the caller to the environment's private network (creating it if none exists) and creates the private Cloud DNS zone for `run.app`. | `run.services.setIamPolicy`, `dns.managedZones.create`, and `compute.networks.create` if the environment has no private network yet |
| Creating the first database or attaching a workload to a database | The first database creates the environment's private network and its private service connection. Attaching a service or job grants its Cloud SQL role on the project's access policy. Deleting the last managed database removes that private service connection. | `compute.networks.create` and `servicenetworking.services.addPeering` for the first database; `resourcemanager.projects.setIamPolicy` when attaching a new service or job; `compute.networks.removePeering` when deleting the last managed database |
| Pub/Sub topics and Cloud Monitoring alerts | Creates or deletes a topic (with its subscriptions) or an alert policy (with its uptime check and email channels). | `pubsub.topics.create` / `pubsub.topics.delete` for topics; `monitoring.alertPolicies.create` / `monitoring.alertPolicies.delete` for alerts |
| Domains, firewall rules and caching on a service | Creates the environment's HTTPS load balancer for custom domains, enables Cloud CDN caching on the service's backend when turned on, and, when firewall rules are set, creates one Cloud Armor security policy per service. | `compute.globalForwardingRules.create` for domains and caching; `compute.securityPolicies.create` for firewall rules (removing stored domains or firewall rules stays allowed without the permission) |
| **Clear the cache** on a service with caching | Tells Google to drop every cached copy for the service's domains on the environment's load balancer. | `compute.urlMaps.invalidateCache` |
| A deploy from an image, or its tag list | Nothing beyond the deploy. Soldeck reads an Artifact Registry image's tags and digest as you, and a public Docker Hub image's without signing in. A tag is pinned to its digest when you deploy. | For a new service: `run.services.create`, `run.services.update` and `iam.serviceAccounts.create`. For an Artifact Registry image: `artifactregistry.tags.get`, `artifactregistry.versions.get`, `artifactregistry.versions.list` and `artifactregistry.repositories.downloadArtifacts` on its repository (all in Artifact Registry Reader) |
| A deploy of a ghcr.io or quay.io image | The first deploy in a project and region creates the remote repository `soldeck-ghcr` or `soldeck-quay` in Artifact Registry, after you confirm it. It stays when an environment is deleted. See [ADR 0020](adr/0020-pull-public-registries-through-a-remote-repository.md). | `artifactregistry.repositories.get` (Artifact Registry Reader) to check the repository, and `artifactregistry.repositories.create` (Artifact Registry Administrator, or Owner) the first time |
| A deploy from GitHub | Soldeck also creates a Docker repository in Artifact Registry, a short-lived source bucket and a Cloud Build build. See [Deploys from GitHub](github-deploys.md). | `run.services.create`, `iam.serviceAccounts.create` and `cloudbuild.builds.create`, among others |
| A change on the **Access & setup** tab | Soldeck updates the project IAM policy, or creates a service account. See [Access](access.md). | `resourcemanager.projects.setIamPolicy`, `iam.serviceAccounts.create`, and `iam.serviceAccounts.disable` or `iam.serviceAccounts.enable` to turn a service account off or on |
| Turning an API on or off | Soldeck turns that one API on or off. See [APIs](apis.md). | `serviceusage.services.enable`, `serviceusage.services.disable` |
| **Delete `<kind>`…** on something Soldeck did not create | Soldeck deletes that one resource, after you confirm. | The delete permission for that kind of resource |
| **Disconnect project** | Nothing. The project leaves Soldeck's list, its resources keep running and Google keeps billing for them. Soldeck keeps your environments and history; you can reconnect from the Projects page. | None |
| **Delete project** (**Project settings** tab, **Danger zone**) | Google deletes the project and everything in it, including what other Soldeck installs and other people made. The dialog reads the project again and lists it first. Google keeps a deleted project for 30 days. | `resourcemanager.projects.delete` |
| **Restore** on the Projects page | Google restores a deleted project. | `resourcemanager.projects.undelete` |

- Most resources need billing. Without a billing account, most things you deploy into a new project fail until you link one.
- External resources (services, jobs, databases, secrets, buckets and Cloud Scheduler jobs found in the project that Soldeck did not create) appear as "Existing in GCP". Soldeck never changes their settings. See [Existing resources](existing-resources.md).

## Reviewing and approving changes

Each environment has the setting **Review changes to resources before they are applied**: on by default for new environments, always on for Protected ones. Change it in **Environment settings** under **Change protection**; turning it off asks you to confirm, and Activity records it.

### Approve a change

1. Save a change to a resource, for example a new service. The change shows **Queued**, then **Planning** while the worker makes its preview.
2. The change stops with the status **Awaiting approval** and the prompt "This environment reviews changes to resources. Nothing has changed in Google Cloud yet. Review the change preview, then apply it."
3. Read the preview: what changes on each resource, the APIs Soldeck will turn on and, when the change adds something billable, about what it costs a month (see [The log and Activity](how-it-works.md#the-log-and-activity)).
4. Click **Apply change**, or **Apply destructive change** when the preview deletes something. In a Protected environment, type the environment name first.
5. Or click **Discard this change** to keep things as they are.

The change waits on **Activity** with its preview and cost estimate until you approve or discard it:

![A structural change awaiting approval: its steps, the preview of changes with approximate monthly cost, and the Apply change and Discard this change buttons](images/change-awaiting-approval.png)

**The first change in a project** needs the records bucket before Soldeck can save a preview. The change first shows **Setup needed before the preview** and explains that approving creates only the private records bucket. Click **Create records bucket and preview**; then the preview waits for you as above.

### How a change moves

The diagram shows the statuses a change goes through and what moves it on.

```mermaid
stateDiagram-v2
  state "Setup needed before the preview" as Setup
  state "Awaiting approval" as Waiting
  state "Needs your decision" as Decision
  [*] --> Queued: You save a change
  Queued --> Planning: The worker picks it up
  Planning --> Setup: First change in the project, and it waits for you
  Setup --> Planning: Create records bucket and preview
  Setup --> Discarded: Discard this change
  Planning --> Waiting: Review on, Protected, or it undoes an outside change
  Planning --> Applying: Review off
  Waiting --> Applying: Apply change
  Waiting --> Discarded: Discard this change
  Applying --> Planning: A resource changed, or the preview is over 7 days old
  Applying --> Succeeded
  Applying --> Failed: Google refused
  Applying --> Decision: The worker stopped
  Decision --> Succeeded: Check again and continue finds it done
  Decision --> Failed: Something is left to do
```

### What makes a change wait

| Environment | What happens to a change to resources |
|---|---|
| Standard, review on (the default) | Waits with **Awaiting approval** until you click **Apply change**. |
| Standard, review off | No separate approval step. The worker applies the preview as soon as it is ready; the confirmations you gave in the form count as your approval. |
| Protected | Waits, and you type the environment name to apply: "This is a Protected Environment. Review the change preview, then type the Environment name to apply it." |
| Any | A change that would set back or remove something changed outside Soldeck always waits, and its preview starts by saying so. |

- **Review turned on in between.** If an environment starts reviewing changes, or becomes Protected, after a change is planned but before it runs, the worker holds the change for approval instead of applying it.
- **Approved late.** A preview approved more than a minute after it was made is checked against Google Cloud first. If a resource changed, or the preview is more than 7 days old, nothing is applied: Soldeck makes a new preview, says why at its top, and waits for you again.
- **One change at a time.** A waiting change still counts as the environment's active change. Soldeck refuses any other change to that environment until you apply or discard it.
- **Database password switch-over.** You approve that change on the database page, not in the environment.

### Discard a change

**Discard this change** changes nothing in Google Cloud. The resource goes back to what was last applied, and a resource the change would have created is removed from Soldeck. Use it when the preview would undo something changed outside Soldeck that you want to keep. Activity records the discard.

Each approval and each discard names the step the page showed (the records bucket step or the change) and the preview it showed. If the change has moved on since, for example another tab already approved the bucket step, Soldeck refuses and asks you to refresh the page.

### Tear down an environment

A teardown follows the same setting. In an environment that reviews changes, and in a Protected one, the button is **Generate destroy preview**: Soldeck shows what would be destroyed, and nothing is destroyed until you approve it from the **Activity** tab, or click **Discard this teardown**. A destroy preview approved late is checked again, like a change. With review off, the button is **Tear down all resources** and the teardown starts as soon as you confirm.

### Where a waiting change is shown

A waiting change is shown in full, with its preview and its buttons, exactly once on the page:

- On the environment's overview: in the live bar above the tabs.
- On the **Activity** tab: under **In progress**. The live bar then shows a one-line summary with **Review below**. If an Activity filter hides the change, the live bar shows it in full instead.
- On a database or secret page: in the side panel while it is open; otherwise in the live bar.
- A waiting change for another environment or resource is a one-line notice with a link to where it is shown.

Deploys, rollbacks, traffic moves and other operations do not wait: their dialog shows the whole effect, so sending is the approval (a Protected environment also asks for its name).

## Protected environments

Each environment is either Standard or Protected. You choose when you create it, and you can change it later in the **Environment settings** tab under **Change protection**. This choice only changes Soldeck's records, and anyone signed in can make it. Turning protection off shows a warning you must confirm. Lowering a Protected environment to Standard keeps review on unless you turn it off in the same step, and the question says which.

| | Standard | Protected |
|---|---|---|
| A change to resources | Waits for **Apply change** while review is on (the default). With review off, applies as soon as the preview is ready. | Always waits until you type the environment's exact name |
| Tearing the environment down | Review on: a destroy preview first, approved from **Activity**. Review off: starts as soon as you confirm. | A destroy preview first, approved from **Activity** |
| A deploy to a service | Can take traffic right away | A deploy from Git, pushes included, always arrives as a candidate without traffic. A container image deploy arrives without traffic unless you confirm a warning. |
| A new Git source | Used as entered | Confirmed by typing the environment name |
| Database deletion protection | Your choice. Deleting or tearing down a database with it on asks for one more tick: "Database `<name>` has deletion protection on. Turn it off and delete `<name>`." Soldeck then turns it off just before it deletes that database. | Always on. Soldeck never deletes such a database here; switch the environment to Standard first. |
| AI agent proposals for services (settings, a new image, a deletion) | Allowed, shown as cards on the environment page for you to review and confirm | Refused (agents may read a Protected environment, not leave proposals) |

## Warnings you can confirm

![The warning before granting Owner, with Cancel and Continue anyway](images/warning-owner.png)

When an action is allowed but risky, Soldeck asks "Are you sure?" and lists what could go wrong. You can still go ahead; **Activity** records the warnings you confirmed. Every warning and when you see it: [Warnings you can confirm](warnings-and-refusals.md#warnings-you-can-confirm).

## Hard refusals

A few checks protect data and Soldeck's own records, and you cannot confirm past them: one change at a time per environment, OpenTofu's state lock, another install's resources, input checks, the conditions for **Delete project**, and typed names. Each one: [Hard refusals](warnings-and-refusals.md#hard-refusals).

## Waiting for a running change

When your request has to wait for a change still running in the same project, a dialog titled **Waiting for another change** says so, for example "Waiting for the change that adds the database orders-db to finish in My project.", and links to the running change.

Soldeck carries on by itself once that change finishes. Nothing has changed until then. Click **Stop waiting**, press the Escape key, or leave the page to cancel your request. This is not a warning, so you cannot confirm past it.

## Which projects you see

Soldeck shows and works on only the projects your signed-in account can reach in Google Cloud right now.

- A project your account cannot reach is hidden everywhere: lists, pages, Activity, search and API answers (`404 Not found.`, the same as for something that does not exist).
- Background work for a hidden project waits, and nothing is deleted.
- The project reappears when an account that can reach it signs in. Soldeck checks again every 15 minutes, after you sign out and in, and right away when you open something it had hidden.

This keeps one person's projects out of another person's view on a shared computer. It is not a security boundary, because both accounts use the same local database. The detailed rules are in [Soldeck internals](internals-records-and-reach.md#which-projects-you-see-the-detailed-rules); see also [ADR 0006](adr/0006-show-only-reachable-projects.md) and [Security: what another account sees](security-access.md#what-another-google-account-sees-on-the-same-computer).

## Hiding sensitive details on screen

![The Soldeck settings page: the signed-in Google account, blurred, and the two Privacy on screen switches](images/privacy.png)

- **Hide sensitive details** is on by default. It blurs email addresses, account and organisation IDs, local file paths, database addresses and GitHub account names.
- **Also hide project IDs** is off by default. It blurs project IDs, also inside names and addresses (a bucket called `<project>-tfstate`, a `gs://` address), and the part of a Cloud Run address that identifies the project, and removes them from the page title in the browser tab.
- Click a blurred value, or focus it and press Enter or Space, to show it. Click it again to hide it.
- A blurred value inside a button, link or menu item cannot be clicked on its own. Hold Alt while you point at it, or while its button has keyboard focus.
- The copy button next to a blurred value copies the real value.

Find both switches on the **Soldeck settings** page under **Privacy on screen**. The account menu also has **Show sensitive details** or **Hide sensitive details** for the first switch. Your choice is saved in this browser only. This is for screenshots and people looking at your screen, not a security boundary: the page still loads the values. Links that open Google's console (such as **Open in Google Cloud**, Google's terms page and billing) carry your Google account's email in the address (`authuser=…`), so Google opens them as the account Soldeck uses. **Hide sensitive details** does not remove it: the email can show in the link preview at the bottom of the browser window when you point at a link, and in the address bar of the Google page it opens.

## Who can reach Soldeck

Only your own user account on this computer: the web server listens on `127.0.0.1`, and every request must carry your access key. How that works, and why you must not put a proxy or tunnel in front of it, is in [Signing in](signing-in.md#only-this-computer-and-only-you-can-reach-soldeck).

You can also create an **agent key** in **Soldeck settings → AI agents** for an AI agent on this computer (experimental). An agent key is a different, weaker key: it opens only `/api/agent/mcp`, sees only one project, and can only read a reduced view and leave proposals (for a service's settings, a new image, a service deletion or turning on an API) that you review and confirm yourself. See [Connect an AI agent to Soldeck](ai-agents.md).

## What can go wrong

| Symptom | What to do |
|---|---|
| A button is greyed out | Point at it to read the missing permission. Ask for the role, then click **Check my access again**. |
| A change stays at **Awaiting approval** | It waits for you. Open the environment and click **Apply change**, or **Discard this change**. |
| "This environment already has a change in progress. Finish or discard it first." | Another change is planning, waiting or applying. Finish or discard it first. See [Fix a change that waits or failed](fix-changes.md). |
| A change shows **Needs your decision** | The worker stopped during the apply. See [When the worker stops in the middle of a change](how-it-works.md#when-the-worker-stops-in-the-middle-of-a-change). |
| A project disappeared from the list | The signed-in account cannot reach it now. Sign in with an account that can. |

## Related pages

- [How Soldeck works](how-it-works.md): the path of a change and the preview.
- [Signing in](signing-in.md): your Google sign-in and the access key.
- [Connect an AI agent to Soldeck](ai-agents.md): experimental agent keys and proposals.
- [Access](access.md): roles and service accounts in a project.
- [Warnings and refusals](warnings-and-refusals.md): every warning you can confirm, and every hard refusal.
- [SECURITY.md](../SECURITY.md): what Soldeck stores, and how to revoke it.
