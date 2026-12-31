# Security: what Soldeck changes and how changes are protected

What each action changes in your Google Cloud projects, what an approval covers, and how secrets, images and Google's answers are handled.

> **In short**
> - Signing in, choosing a project, syncing and looking things up change nothing in Google Cloud.
> - The first change in a project creates one private records bucket. Everything else Soldeck creates is what you asked for, labelled `managed-by=soldeck`.
> - A change that waits for approval reaches Google Cloud only after you approve it. A change that would undo something changed outside Soldeck always waits.
> - Confirmations stop mistakes, not people: anyone who can use Soldeck can confirm them. Google Cloud IAM is the only permission system.
> - Secret values never enter Soldeck's database, Activity, logs, previews or OpenTofu's files.

The short version of this page is in [SECURITY.md](../SECURITY.md). How approving works, step by step, is in [Safety and permissions](safety-and-permissions.md#reviewing-and-approving-changes).

## What Soldeck changes in your projects, and when

| When | What changes in Google Cloud |
|---|---|
| Signing in, seeing your projects, choosing a project to manage | Nothing. Soldeck lists organisations, folders and projects and checks your permissions, read-only, and records your choice in its own database. |
| Creating a project | Google creates it (`projects.create`), as you, with the name, ID and place you chose, and links the billing account you chose (`projects.updateBillingInfo`). No bucket, no API. Before you confirm, Soldeck only reads your billing accounts and whether you hold `resourcemanager.projects.create` and `billing.resourceAssociate`. If billing is not linked, the project stays and Soldeck says so. |
| Deleting a project | See [Deleting a project](#deleting-a-project) below. |
| Restoring a project | Only from **Deleted projects**, after you confirm (`projects.undelete`, as you). Google restores what it still has; billing is not switched back on, and Soldeck does not link it for you. |
| The first change in a project | See [The records bucket](#the-records-bucket) below. |
| Changing resources | Soldeck creates, changes or deletes what you asked for, labelled `managed-by=soldeck`. Each service and job runs as its own service account (`sdw-…`, and `sds-…` for a schedule) with only what it needs, such as Secret Accessor on its bound secrets and Cloud SQL access to its bound databases ([service operations](service-operations.md)). |
| Services that may call a service | Only when you choose them under **Services that may call it**: each chosen service (one Soldeck created in the same environment) gets `roles/run.invoker` on that one service through its own service account, and its address as a variable. No public access is added. When the called service is **Internal**, Soldeck also connects each caller to the environment's private network (creating it if the environment has none yet) and creates a private Cloud DNS zone for `run.app` attached to that network so callers reach `run.app` addresses through Google's private route; their other internet traffic is unchanged. Removing or deleting a caller removes the grant (and its network connection when no other Internal service or database needs it); a new service that later takes its name gets nothing. Needs `run.services.setIamPolicy`, and planning reads the project number (`resourcemanager.projects.get`). For an Internal service, applying also needs the Compute Engine and Cloud DNS APIs. |
| Domains on a load balancer | Only when you give a service a domain under **Domains**, through the usual preview and approval. The first domain in an environment creates one global external Application Load Balancer there: a public IPv4 address, ports 443 and 80 (80 only redirects to HTTPS), and for each service with a domain a serverless endpoint group and a backend. Each domain gets a Google-managed certificate and, when you named a Cloud DNS zone of the project, an **A** record in it. This is a new way in from the internet, but it opens nothing that was closed: the service must already be **Authenticated** or **Public**, and who may call it is unchanged (an **Authenticated** service still asks for a Google identity token on the domain). By default its `run.app` address keeps working; ticking **Only answer on these domains** narrows the service to traffic from the load balancer and inside the project, so the `run.app` address stops answering from the internet (this cannot be combined with **Services that may call it**). Soldeck does not check that you own the domain; Google issues the certificate only once the domain's DNS points at the address. Removing the last domain deletes all of it. See [Custom domains](services.md#domains-on-a-load-balancer). |
| Firewall rules on domains | Only when you configure **Firewall rules** on a service with domains, through the usual preview and approval. Soldeck creates one Standard Google Cloud Armor security policy for that service's backend on the load balancer, with your ordered allow/block rules, default action and optional per-address rate limit. Rules apply only to requests through the service's domains (turn on **Only answer on these domains** to close `run.app`), and cannot be combined with caching. Needs `compute.securityPolicies.create` (removing existing rules is always allowed). See [Firewall rules](services.md#firewall-rules). |
| Caching on domains | Only when you turn on **Caching** on a **Public** service with domains and no firewall rules, through the usual preview and approval. Soldeck enables Google Cloud CDN on that service's load balancer backend (`negative_caching = false` and `serve_while_stale = 0` in both modes). Clicking **Clear the cache** sends cache invalidation requests directly to Compute Engine for each of the service's domains (`compute.urlMaps.invalidateCache`). See [Caching](services.md#caching). |
| Pub/Sub topics | Only when you create or change a topic, through the usual preview and approval. Soldeck creates the Pub/Sub topic and, for each chosen publisher (a service or job Soldeck created in the same environment), grants its runtime service account `roles/pubsub.publisher` on that topic only and sets `SOLDECK_TOPIC_<NAME>`. For each chosen puller, Soldeck creates a pull subscription, grants its runtime service account `roles/pubsub.subscriber` on that subscription only, and sets `SOLDECK_SUBSCRIPTION_<NAME>`. For push targets (services in the same environment), Soldeck creates a push subscription per service, creates one delivery service account per environment (`sdp-…`), grants that account `roles/run.invoker` on each push target service only, and grants Pub/Sub's service agent (`service-<project-number>@gcp-sa-pubsub.iam.gserviceaccount.com`) `roles/iam.serviceAccountTokenCreator` on that delivery account only. Removing or deleting a workload removes its grants, subscriptions and variables. Needs `pubsub.topics.create`. See [Pub/Sub topics](topics.md). |
| Alerts and uptime checks | Only when you create or change an alert, through the usual preview and approval. Soldeck creates the Cloud Monitoring alert policy, email notification channels for the 1 to 5 addresses you entered, and (for an uptime check) the Cloud Monitoring uptime check probing the service's `run.app` address or its first custom domain when **Only answer on these domains** is on. Soldeck turns on `monitoring.googleapis.com` when needed. Needs `monitoring.alertPolicies.create` (and `monitoring.notificationChannels.create`, plus `monitoring.uptimeCheckConfigs.create` for uptime checks). See [Alerts and uptime checks](alerts.md). |
| Budget alerts | Only when you click **New budget alert**, **Edit** or **Delete** under **Cost & Billing → Configured budgets**. Writes directly to Google's Cloud Billing Budgets API for monthly budgets covering this project alone. Alerts only send emails and never cap spending. Needs `roles/billing.costsManager` on the billing account, `serviceusage.services.use` on the project and the Billing Budgets API enabled. See [Configured budgets](billing-and-cost.md#configured-budgets). |
| Blueprint launches with a database | Once the database exists, the worker, as you, creates a logical database and user, sets the password, and writes the app's values as new Secret Manager versions; see [Secrets, variables and database connections](#secrets-variables-and-database-connections). |
| Pulling ghcr.io and quay.io images | The first deploy of such an image in a project and region creates the remote repository `soldeck-ghcr` or `soldeck-quay`, only after you confirm, as you (`artifactregistry.repositories.create`), without upstream credentials (public images only) and with vulnerability scanning off. An existing repository of that name is never changed; one set up differently stops the deploy. |
| GitHub deploys, if you use them | A source bucket (`<project-id>-github-app-source`), images in the Artifact Registry repository `soldeck`, read access for the project's default Cloud Build service account (`<number>@cloudbuild.gserviceaccount.com` or `<number>-compute@developer.gserviceaccount.com`) to the source archives, and the optional webhook receiver ([Connect a GitHub App](github-app.md)). That default account may already hold broad roles such as Editor, so builds run with those permissions; check and narrow its roles in IAM if needed. |
| Image cleanup | Only when you apply its preview in an environment's **Environment settings → Image cleanup**; see [Images and image cleanup](#images-and-image-cleanup). |
| Deleting a database | Right after deleting a database with a private address, Soldeck removes the private service connection's peering (`servicenetworking-googleapis-com`) from the network it created for that environment, as you (`compute.networks.removePeering`), because Google refuses the usual removal for hours. No other network or peering is touched. Without this permission the controls that reach this step are disabled and say so. A database you made outside Soldeck is deleted on its own, with no network cleanup. |
| Disconnecting a project | Nothing. While Soldeck still manages resources there, or changes run or wait, the server refuses until the request carries the project ID, and says those resources keep running and billing. |
| Syncing | Nothing: read-only. It also lists Cloud Scheduler jobs in every location. A region Google answers as closed counts as empty only when no organisation policy limits locations (Soldeck reads that policy once, `getEffectiveOrgPolicy`); otherwise it is named as not read. From a schedule that calls a web address, Soldeck stores the address without query string, user or password, never headers or body. It deletes a schedule it did not create only when you confirm. |
| Looking up images, cost estimates, the Access page | Nothing. Image lookups only read (see [Images and image cleanup](#images-and-image-cleanup)); cost estimates use a bundled price table with no Google call; the Access page changes IAM only when you ask it to. |

Soldeck never deletes its records bucket on its own.

### Deleting a project

- Only from **Project settings → Danger zone → Delete project**, after you type the project ID; never on its own or from a background job.
- Google deletes it as you (`projects.delete`): everything in it stops at once, whoever made it, Soldeck's records bucket included. Google keeps it 30 days.
- Allowed only when nothing Soldeck manages is left and no work runs or waits there. This cannot be confirmed away.
- The dialog first reads the project again, read-only, and lists what other installs and people made and every bucket holding Soldeck's records. When Google cannot be read it says so and never shows the project as empty; a region a location policy closes counts as not read.
- A lien or an organisation policy can make Google refuse; Soldeck then shows Google's reason.

See [Disconnect, delete or restore a project](project-removal.md).

### The records bucket

- The first change in a project creates one private records bucket, `<project-id>-soldeck-state` (with a short suffix if the name is taken), as you.
- It has uniform access, public access prevention and object versioning, and is labelled `soldeck-system=true` and `soldeck-purpose=soldeck-state`.
- No access binding is added: your project's IAM decides who reads it.
- It is never created when you choose a project, or by a background job.
- When the change waits for approval, creating it is a separate step you approve first (**Create records bucket and preview**).
- When the change does not wait, Soldeck creates it while preparing the preview, and the log says: "Soldeck created the bucket `<name>` in `<project>` to keep its record of what it creates. It is private."

## Confirmations stop mistakes, not people

Some actions are allowed by Google but risky. Soldeck asks first, lists what could go wrong, records the confirmation with the action, and goes ahead if you confirm. They include:

- deleting or emptying a bucket that holds Soldeck's records or is part of Soldeck;
- changing a Protected environment;
- deleting something other resources still use, or turning off an API something uses;
- granting Owner, Editor or a predefined role that can change access or act as a service account (the list is in [Access](access.md); custom roles are not checked);
- changing your own access;
- giving access to everyone or a whole domain, or to an identity from outside Google (workload identity, workforce identity, Kubernetes service account);
- deleting something Soldeck did not create, or a database without a final backup;
- working on environments from a copied database.

The full list is in [Safety and permissions](warnings-and-refusals.md#warnings-you-can-confirm).

Anyone who can use Soldeck can confirm them. Typing a name to confirm a delete stays required. Approving the setup of a new service also approves its first image deploy; the preview names the image and whether it gets traffic, and the image is deployed at most once.

What stays a hard refusal protects the integrity of Soldeck's records, not permissions: OpenTofu's state lock, one change at a time per environment and per resource, input validation, and the check that stops two installs from writing the same state at once.

**Privacy on screen** blurs sensitive details (and can hide project IDs) for screenshots and people looking over your shoulder. It is not a security boundary: the values are still loaded into the page and returned by local API answers, and anyone using the browser can reveal them.

## Approval

How a change waits is explained in [Safety and permissions](safety-and-permissions.md#reviewing-and-approving-changes). The security facts:

- **A change that waits for approval** (Protected, or **Review changes to resources before they are applied** on) reaches Google Cloud only after you approve it. Its preview only reads and names each API it will turn on; Soldeck turns them on when you apply. A teardown waits the same way.
- **A change that does not wait** (Standard with reviewing off): your request is the approval; Soldeck turns on the APIs while preparing the preview and names each in the log.
- **A change that would set back or remove something changed outside Soldeck** is never applied without your approval, whatever the setting. OpenTofu reads every managed resource first, and every setting the change would set again, including a service's runtime service account, is named. Values marked sensitive and environment variable values are never shown: variables are named without values (one that reads a secret names the secret and version), and a container command or arguments, or anything OpenTofu marks sensitive, reads "changed". Labels, database flags and descriptions are shown as they are; do not put secrets in them.
- **What an approval covers:** each names the step and preview it was given for; a repeated or out-of-date approval is refused. A discarded change changes nothing. A preview approved more than a minute after it was made is compared with Google Cloud first; if something changed, or it is more than 7 days old, nothing is applied and a new preview waits for you.
- **Actions that run when you send them:**
  - Deploys, rollbacks, traffic moves and other operations show what they do first, so sending is the approval. A Protected environment asks again for its name.
  - Deleting an application counts the typed application name, given after the list of everything it deletes, as the approval of each environment's teardown.
- **A new secret value** is written when you send it, before the change that follows it is reviewed; Protected environments and those that review changes ask first.
  - With no service or job using the secret, Activity records the version number, never the value.
  - Every check that can refuse runs before the value is sent, so a refused request writes nothing.
  - When Google refuses the value, its reason is passed on with the value removed. When Google does not answer, Soldeck says it cannot tell whether it was written.

## Secrets, variables and database connections

- **Blueprint database values** (the password, `DATABASE_URL`, random keys) are made on your computer and stored only as Secret Manager versions in your project. See [Blueprints](blueprints.md#the-database-setup).
  - They are never in Soldeck's database, a background job, Activity, a log, OpenTofu's input, plan or state, the records copy, a preview or an error. Activity records version numbers only.
  - A try that stops destroys the versions it wrote. A secret you set yourself is kept; one deleted outside Soldeck is not made again by the setup.
  - Approving the launch also approves the one follow-up change that connects the main service. The launch's preview lists the secrets, their variable names and the plain variables.
  - **Try setup again** runs only when you choose it, and Activity records who did.
  - Cloud SQL makes the user a member of `cloudsqlsuperuser`, more than the app needs; Soldeck does not narrow it.
- **Database connections are encrypted, and the certificate is not verified.**
  - A service reaches a database Soldeck created over its private IP address, in your project's network and its private connection to Google's, never over the public internet. Cloud SQL accepts only encrypted connections there.
  - The blueprints encrypt without verifying Cloud SQL's certificate (`sslmode=require`, Umami's `uselibpqcompat=true`, n8n's `DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED=false`).
  - This is a known choice: the address is private, the path is your network and Google's, and the password is also needed, so a fake server would first have to sit inside that network.
  - Verifying would mean handing each app the instance's certificate authority (n8n takes it in a variable; Umami needs a file, and Soldeck mounts no files), keeping it current when Google rotates it, and connecting by DNS name, because the certificate names no IP address.
  - The Cloud SQL connector socket needs no certificates, but Soldeck's module mounts it only for databases added from Google Cloud today. An app that wants verification can use the instance's server certificate from the Cloud Console.
- **A secret's chosen variable names** are stored with its settings, in Soldeck's database and the records copy. They are names, never values.
- **Environment variables of services** are not secrets: anyone who can read the service's configuration in Soldeck or Google Cloud sees them. Their values are stored only with the configuration (Soldeck's database, the records bucket, Cloud Run); previews and Activity name them without values. Before planning, Soldeck reads each service's live variables as you, so it keeps those set outside Soldeck; if that read fails, nothing is planned. Use a secret for passwords and keys.
- **Job variables, database flags and bucket lifecycle rules set outside Soldeck** are read from OpenTofu's own refresh and its state of the last apply (no extra Google read) and passed back unchanged. Their values are in the saved plan and the state in your records bucket, never in the preview or Activity. Soldeck's database also keeps what an unfinished apply tried to set, until the next successful apply.

## Images and image cleanup

**Looking up images** only reads, with no stored credential:

- Artifact Registry is read as you (Artifact Registry Reader is enough).
- Docker Hub, ghcr.io and quay.io are read anonymously, with a pull token kept only for the request and never stored or logged. Your Google token is never sent to them.
- Each registry request has a 10-second limit and stops reading at 1 MB.
- It goes only to an `https:` address whose host resolves to public addresses: never this computer, its network or 169.254.169.254.
- It refuses redirects, except the one a registry gives for an image's settings file. That one is followed by hand, at most 3 hops, each address checked, with no credential.
- What runs is always pinned to a digest, so a tag that moves later changes nothing. Other registries are refused.

**Image cleanup** sets cleanup rules on the Artifact Registry repository `soldeck`; your own rules and dry run stay. See [ADR 0012](adr/0012-image-cleanup-keeps-what-revisions-use.md) and [Keep old images and revisions from piling up](image-cleanup.md).

- Artifact Registry deletes only images tagged `soldeck-unused-<digest>`. Soldeck sets that mark only after reading every Cloud Run revision and job of the project as you, and finding none that uses the image.
- It cannot see images used by other projects, GKE or Cloud Run worker pools. It counts a closed region as empty only when no location policy applies.
- Before a deploy it removes every tag of the image the delete rule matches. It checks the marks again after each deploy and every hour while someone is signed in. A revision created outside Soldeck from an already-marked image can still lose it before that check.
- It deletes revisions only of services Soldeck manages in that environment, only with no traffic and no tag beyond the newest ready ones. It reads the service again right before each delete, because Cloud Run checks no etag on a revision delete.
- Applying needs permission to update the repository, create and delete its tags, and delete revisions. In a shared repository, Activity of every environment records the apply.
- It never touches Docker Hub images or the copies in `soldeck-ghcr` and `soldeck-quay`.

## Answers from Google

- **Answers that are not Google's JSON** (a proxy, a network sign-in page) are never shown or stored; only the HTTP status is named. A JSON answer shaped like Google's error (`{"error": {"message": ...}}`) is read as Google's error, whoever sent it.
- **"Busy" answers.** Soldeck sends reads again, and only changes Google itself keeps from being made twice: records-bucket writes with a generation match, and IAM policy and Cloud Run traffic writes carrying the etag of a fresh read (only after 429 or 503, never after a timeout or etag conflict). An image-cleanup revision delete is sent again after 429 or 503, because a second try that finds it gone counts as deleted. Every other change is sent once.
- **No redirects.** Every Google request refuses redirects, so the token goes only to the address asked for.

## Related pages

- [SECURITY.md](../SECURITY.md): the short security policy, what Soldeck stores, signing out, and reporting a vulnerability.
- [Security: who can reach Soldeck, and what another account sees](security-access.md).
- [Safety and permissions](safety-and-permissions.md): reviewing and approving changes, warnings and refusals, step by step.
- [ADR 0009](adr/0009-nothing-changes-before-approval.md): nothing changes in Google Cloud before you approve the change.
