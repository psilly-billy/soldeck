# Security

Soldeck runs on your own computer and works in GCP projects your Google account can reach. There is no hosted Soldeck service and no Soldeck account: nothing leaves your machine except calls to Google Cloud (and to GitHub, if you set up GitHub deploys).

This page explains how Soldeck acts in your projects, what it changes there and when, what it stores, how to sign out and revoke its access, and how to report a vulnerability.

## Soldeck acts as you

Soldeck uses your own Google login and nothing more.

- **Identity.** Soldeck uses gcloud's application default credentials on the machine it runs on: the Google account you signed in with through **Sign in with Google** (which runs `gcloud auth application-default login`), the file named by `GOOGLE_APPLICATION_CREDENTIALS`, or, on a Google Cloud VM, the VM's service account. Every call to Google Cloud is made as that account. There is no Soldeck service account and no key.
- **Permissions.** Google Cloud IAM is the only permission system. Soldeck can do exactly what your account can do, in every project your account can reach, and nothing more. It has no roles of its own. It reads your permissions in each project (`projects.testIamPermissions`, read-only) only to turn off the controls Google would refuse anyway, with the reason "Your Google account doesn't have `<permission>` in `<project>`." If Google refuses an action at run time, Soldeck shows Google's reason as it came.
- **Scope of the sign-in.** gcloud's application sign-in grants the `cloud-platform` scope. Anything holding that sign-in can do anything your account can do in Google Cloud, not only what Soldeck's pages offer.
- **Audit.** Cloud Audit Logs in your projects show your own account for every change Soldeck makes. Soldeck's own Activity history records the same account.
- **Background work.** While Soldeck runs, its worker also acts as you when nobody is looking at the page: scheduled checks for outside changes, GitHub branch polling and deploys, and changes you approved earlier. It works only on projects your account can reach (below).
- **What you see.** Soldeck shows a project only while the signed-in account can reach it in Google Cloud. See [what another Google account sees on the same computer](#what-another-google-account-sees-on-the-same-computer).

### Who can reach Soldeck

Anyone who can send requests to Soldeck's web port acts as you, so Soldeck serves the computer it runs on and nothing else. Google sign-in is the only way in, and no setting opens Soldeck to another machine (see [signing in](docs/signing-in.md)).

- Soldeck listens on 127.0.0.1 only. It refuses (HTTP 403) a request whose `Host` is not this computer, and a request that changes something when another site's page sent it. It answers every request with an error (HTTP 503) when `NODE_ENV=production` or when `SOLDECK_LOCAL_BIND_ADDRESS` is not a loopback address.
- It has no password of its own: every program and every user on this computer that can reach `127.0.0.1:<port>` can use it as you. Do not run it on a computer you share with people you do not trust, and do not put a reverse proxy or a tunnel in front of it for other people.

### What another Google account sees on the same computer

Soldeck has one signed-in Google account at a time. When somebody signs in as a different account on the same install:

- **They see only the projects their account can reach in Google Cloud.** Soldeck asks Google, as the signed-in account, whether it shows each stored project (`projects.get`, read-only). A project the account can only view is shown, with the controls it cannot use disabled. A project it cannot reach is hidden completely: the project list, its groupings, environments, resources, map, access, billing, deployments, operations, Activity entries and deleted projects. Its name and ID do not appear in pages, page titles, links, error messages or API answers. An account that can reach none of the stored projects sees an empty Soldeck.
- **The server enforces it.** Every API route answers `404 Not found.` for anything in a project the signed-in account cannot reach, and lists leave such projects out. The answer does not say whether the thing exists.
- **Background work follows the same rule.** The worker does not sync, check, poll GitHub, deploy or run queued changes in a project the signed-in account cannot reach. Queued work for such a project waits until an account that can reach it is signed in. A change queued by one account is never run with another account's sign-in on a project that other account cannot reach. When the new account can reach the project, queued work for it runs as the new account: Google authorises it, Cloud Audit Logs show the new account, and Activity keeps who asked for the change.
- **History stays the project's history.** In a project the new account can reach, Activity still shows who started each earlier change, including other accounts' email addresses (blurred on screen by default).
- **Soldeck's answer can be up to 15 minutes old.** It asks Google again after 15 minutes, after signing out and in, and at once when a request names a hidden project (at most once a minute). So an account that lost its access to a project may still see it in Soldeck for up to 15 minutes. Google refuses every call to the project during that time: Soldeck shows only what it had stored.
- **Nothing is deleted.** Soldeck's records of a hidden project stay in its database. When an account that can reach the project signs in, the project is there with its history. Nothing changes in Google Cloud.

**This is not protection against somebody who can use this computer.** The local database still holds every project's records, and anyone who can read the database, its Docker volume or its backups can read them, whatever account is signed in. The same person could also use gcloud's sign-in file on this computer. Hiding projects keeps Soldeck in line with what Google shows each account; it does not make a shared computer safe. Do not run Soldeck on a computer you share with people you do not trust.

### Safety checks are confirmations, not restrictions

Some actions are allowed by Google but risky. Soldeck asks before doing them and lists what could go wrong, then does them if you confirm. The confirmation you accepted is recorded with the action. These include: deleting or emptying a bucket that holds Soldeck's records or is part of Soldeck, changing a Protected Environment, deleting something other resources still use, turning off an API that something uses, granting Owner or Editor, changing your own access, giving access to everyone or to a whole domain, giving access to an identity from outside Google (a workload identity, a workforce identity or a Kubernetes service account), deleting something Soldeck did not create, deleting a database without a final backup, and working on environments from a copied Soldeck database.

These are not security boundaries. They stop mistakes, not people: anyone who can use Soldeck can confirm them. Typing a name to confirm a delete stays required.

### Privacy on screen is a display convenience, not a security boundary

Soldeck blurs sensitive details on screen by default (and can also hide GCP project IDs) for screenshots, screen recordings and people looking over your shoulder. This is not a security boundary: the real values are still loaded into the page and returned by local API responses, and anyone who can use the browser can reveal them by clicking or switching the setting off.

What stays a hard refusal protects the integrity of Soldeck's records, not permissions: OpenTofu's state lock, one change at a time per environment and per resource, input validation, and the check that stops two Soldeck installs from writing the same state at the same moment.

## What Soldeck changes in your projects, and when

- **Signing in, and seeing your projects:** nothing. Soldeck lists organisations, folders and projects and checks your permissions. All of it is read-only.
- **Choosing a project to manage:** nothing. Soldeck records the choice in its own database only.
- **Creating a project:** Soldeck asks Google to create the project (Resource Manager `projects.create`), as you, with the name, project ID and place (an organisation, a folder, or none) you chose. If you chose a billing account, it then links that account to the new project (Cloud Billing `projects.updateBillingInfo`). That is all: it creates no bucket and turns on no API. Before you confirm, Soldeck only reads: it lists your billing accounts and asks Google whether you hold `resourcemanager.projects.create` in each organisation and folder and `billing.resourceAssociate` on each billing account. If Google links no billing account, the project stays and Soldeck says so. Activity records who created the project, where, and Google's reason if it refused.
- **Deleting a project:** only from **Project settings → Danger zone → Delete project**, after you typed the project ID. Soldeck asks Google to delete the project (Resource Manager `projects.delete`), as you. Google marks it for deletion: everything in it stops working at once, including what Soldeck did not create and Soldeck's records bucket; Google keeps the project for 30 days and then deletes it for good; the project ID can never be used again; it counts against your project quota during those 30 days; Google disconnects it from its billing account. Soldeck allows this only when nothing it manages is left in the project and no work is running or queued there. That check protects Soldeck's records and cannot be confirmed away. Soldeck never deletes a project on its own or from a background job. A lien or an organisation policy can make Google refuse; Soldeck then shows Google's reason.
- **Restoring a project:** only from **Deleted projects** on the Projects page, after you confirm. Soldeck asks Google to restore the project (`projects.undelete`), as you. Google restores what it still has: some data can be gone sooner than 30 days (Cloud Storage and Pub/Sub, for example), it can take up to 36 hours until everything works again, some services have to be started again by hand, and billing is not switched back on. Soldeck does not link billing for you.
- **The first change in a project:** Soldeck creates one private bucket for its records, `<project-id>-soldeck-state` (with a short suffix if that name is taken), as you. The operation's log says: "Soldeck created the bucket `<name>` in `<project>` to keep its record of what it creates. It is private." It has uniform access, public access prevention and object versioning, and is labelled `soldeck-system=true` and `soldeck-purpose=soldeck-state`. Soldeck adds no access binding to it: who can read it is decided by your project's IAM. It is never created when you choose a project, and never by a background job.
- **Deploying:** Soldeck turns on the Google Cloud APIs the change needs and names each one in the operation's log. It creates the resources you asked for, labelled `managed-by=soldeck`. Each Service and Job runs as its own service account that Soldeck creates (`sdw-…`, and `sds-…` for a schedule), which gets only what that workload needs, such as Secret Accessor on the Secrets bound to it and Cloud SQL access to the Databases bound to it (details in [docs/service-operations.md](docs/service-operations.md)).
- **GitHub deploys, if you use them:** a source bucket (`<project-id>-github-app-source`), images in the Artifact Registry repository `soldeck`, read access for the project's Cloud Build service account to the source archives, and the optional webhook receiver described in [docs/github-app.md](docs/github-app.md).
- **Deleting a database:** right after Soldeck deletes a database with a private address, it removes the private service connection's peering (`servicenetworking-googleapis-com`) from the network it created for that environment, as you (`compute.networks.removePeering`). Google refuses to delete that connection the usual way for hours after the database is gone. It touches no other network and no other peering. Soldeck checks in advance that your account has this permission. Without it, the controls that reach this step are disabled and say so: removing the last database Soldeck created in an environment, tearing down an environment that has one, and deleting an application that has one. A database you made outside Soldeck is deleted on its own, with no network cleanup, so it needs no such permission.
- **Syncing:** read-only. Besides services, jobs, databases, secrets and buckets, a sync lists Cloud Scheduler jobs in every location. From a schedule that calls a web address, Soldeck stores the address without its query string, user or password, and never its headers or body. It deletes a schedule it did not create only when you confirm it.
- **The Access page** is a front-end to Google Cloud IAM. It changes access only when you ask it to.

Soldeck never deletes its records bucket on its own. Projects connected by earlier versions may still have the service account those versions acted through; Soldeck no longer uses it and never removes it on its own (see [upgrading from the service-account model](docs/upgrading.md#upgrading-from-the-service-account-model)).

## What Soldeck stores

**On your machine:**

- A PostgreSQL database (the Docker volume `postgres-data` from `docker-compose.yml`, or your own `DATABASE_URL`). It holds your projects, environments, the resources Soldeck manages and their settings, discovered resources, deployments, operations and the Activity history. It also holds the email of the signed-in Google account with the time you signed in, and a short-lived copy of which permissions that account has in each project (re-checked every 15 minutes), and of which stored projects that account can reach (also re-checked every 15 minutes). Projects added by any account stay in this database until you disconnect them, whoever is signed in. Secret **values** are not stored there: they are written straight to Secret Manager in your project. The database records only that a value exists and its version number.
- `.env` in the repo root: your settings. It holds no sign-in secret.
- Temporary working folders for changes (`soldeck-plans` and `soldeck-work` in the system temp folder, or `SOLDECK_PLAN_DIR` / `SOLDECK_WORK_DIR`). The working folder of each change is deleted when the change finishes.
- **No Google tokens or passwords.** Soldeck keeps access tokens in memory only. Your sign-in itself lives in gcloud's own file (`application_default_credentials.json` in gcloud's configuration folder), which gcloud writes and other Google tools on this computer also use. That file holds a refresh token: protect it like a password.

**In each project you manage:**

- **Soldeck's records bucket** (above). It holds Soldeck's record of every resource it manages (the full configuration of those resources, including plain environment variable values, but not Secret values), change previews waiting for approval, progress records, and a small file per environment naming the Soldeck install that manages it.
- The resources you create through Soldeck, with the service accounts it creates for them.

## Sign out and revoke

- **Sign out** (account menu): Soldeck forgets who you are and the permissions it read, and asks Google again which projects the next account can reach. gcloud stays signed in, so **Sign in with Google** can continue as the same account. Background work pauses until you sign in again: nothing new starts, queued work waits, and jobs that are already running finish. GitHub pushes that arrive meanwhile are not deployed until you sign in: with branch polling the next check after sign-in deploys the latest commit; with a webhook receiver they wait in its Pub/Sub subscription for as long as that subscription keeps messages (7 days as set up by the [receiver guide](infra/github-webhook/README.md), 31 days at most) and are lost after that (see [pushes while you are signed out](docs/github-app.md#pushes-while-you-are-signed-out)). The same happens when gcloud on this computer switches to another account, until you confirm that account in Soldeck.
- **Sign out and revoke** (account menu, asks first): also runs `gcloud auth application-default revoke`, which revokes the sign-in at Google and deletes gcloud's application sign-in file. Every other tool on this computer that uses that sign-in is signed out too. The `gcloud` command's own login (`gcloud auth login`) is not affected.
- **By hand:** `gcloud auth application-default revoke` does the same. You can also remove the access from your Google account's security page (Third-party apps with account access); gcloud's application sign-in appears there as "Google Auth Library".

Signing out does not change anything in your projects. The resources Soldeck created keep running.

### Remove Soldeck completely

1. **Decide what happens to the resources Soldeck created.** If you want them gone, tear down each environment in Soldeck first (Environment settings → Danger zone). If you want to keep them, skip this: they keep running without Soldeck.
2. **Disconnect each project** in Soldeck (Project settings → Danger zone). Its Activity history stays in your local database.
3. **Soldeck's records bucket.** Keep it if you might manage the project with Soldeck again, or if Soldeck-managed resources are still running: it is the only record of what Soldeck manages, and without it Soldeck cannot change or tear down those resources later. Once you are sure, delete it with every object version:

   ```sh
   gcloud storage rm --recursive gs://PROJECT_ID-soldeck-state
   ```

   If the bucket has a soft delete policy, Cloud Storage keeps deleted objects for that period.
4. **Optional.** The APIs Soldeck turned on can stay on; they cost nothing on their own. If you used GitHub deploys, uninstall the GitHub App from your GitHub account or organization.
5. **The old service account**, if a project still has one from an earlier version: see [upgrading from the service-account model](docs/upgrading.md#upgrading-from-the-service-account-model).
6. **On your machine.** Sign out and revoke (above). Stop Soldeck (Ctrl-C), then `docker compose down -v` removes the local database and its volume. Delete `.env`.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: open this repository's **Security** tab and choose **Report a vulnerability**. For bugs and feature ideas that are not security issues, open an issue or a pull request.

Please include what you found, how to reproduce it, and what an attacker could do with it. Do not open a public issue for a vulnerability. We aim to acknowledge a report within a few working days.
