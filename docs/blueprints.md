# Blueprints: launch a ready-made set of resources

This page helps you create a ready-made set of resources in one go, for example a service with a database and secrets, and tells you what is left to do afterwards.

> **In short**
> - Choose **Blueprints**, then **Configure & launch** on one of the four blueprints. Everything it creates comes in one change.
> - "Web app with PostgreSQL" and "Scheduled ETL" are starter infrastructure with a placeholder image; you deploy your own image. "n8n automation" and "Self-hosted analytics" deploy the public n8n and Umami images.
> - A blueprint with a database sets it up for you: a database user with a long random password, the secrets the app needs, and the connection to the main service.
> - Afterwards every resource is an ordinary managed resource that you edit, deploy to or delete on its own.
> - A database (and n8n when kept running) is charged all month from the moment it exists. The launch form shows about how much.

## Before you start

- A connected project with an environment.
- Permission to create each kind of resource in the blueprint. Soldeck checks these before launch, the same ones as for adding each resource on its own: `run.services.create` (service), `run.jobs.create` (the job of "Scheduled ETL"), `cloudsql.instances.create` (database), `storage.buckets.create` (bucket) and `secretmanager.secrets.create` (secret).
- A blueprint with a database also needs `cloudsql.users.update` and `secretmanager.versions.add` for its setup. Making a service **Public** needs `run.services.setIamPolicy`.

If one is missing, **Launch blueprint** is disabled with the reason. Google checks the rest (service accounts, the schedule, the database user and logical database) when the change and the setup run.

## Launch a blueprint

1. Choose **Blueprints** in the navigation. Filter by **All**, **Web apps**, **Automation** or **Analytics** if you like.
2. Choose **Configure & launch** on a blueprint.
3. Pick the **Destination GCP project** and the **Destination Environment**. Only connected projects appear.
4. Fill in the [parameters](#parameters).
5. Check **Resources to provision**: the exact names the launch creates, and the approximate monthly cost. If a name is taken, **Cannot launch yet** says which.
6. Choose **Launch blueprint**. You land on the environment's **Activity** tab, where the change runs.

A launch is one change and follows the rules of any change: one at a time per environment, and the APIs it needs are turned on when it is applied. Whether it waits for your approval depends on the environment, and the launch sheet says which applies (see [Safety and permissions](safety-and-permissions.md)).

### What a launch does

The diagram shows the order of the steps for a blueprint with a database.

```mermaid
flowchart LR
  A["Launch blueprint"] --> B["Launch change creates<br/>database, services, secrets"]
  B --> C["Database setup:<br/>user, password, secret values"]
  C --> D["Follow-up change connects<br/>the main service"]
  D --> E["Application image deploys<br/>(n8n and Umami only)"]
```

Approving the launch approves the follow-up change too, so it applies without asking again, also in a Protected environment. It waits only if it would undo something changed outside Soldeck. A blueprint without a database stops after the launch change.

## After the launch

While a blueprint with a database waits for its launch change, **Resources** shows that database setup will start automatically once the resources are created:

![The Resources tab after launching a blueprint with a database, showing the notice that database setup waits for the launch](images/blueprint-setup.png)

The launch sheet lists these under **Scope & post-deploy steps**:

1. In a Protected environment, review the preview and confirm it. The database setup and the follow-up change come by themselves.
2. If the blueprint created a `-config` secret, give it a value with **Set value** if your app needs it (see [Secrets](secrets.md)).
3. Deploy your application (see [Services](services.md) and [Deploys from GitHub](github-deploys.md)). For n8n and Umami the image deploys by itself; sign in as described in [Blueprints with an application image](#blueprints-with-an-application-image).
4. When the main service is **Authenticated** (the default), a plain browser visit gets 403 Forbidden. The list gives the command that opens it from your computer as your Google account, ready to copy: `gcloud run services proxy <prefix>-<service> --region=<region> --project=<project>`, then open `http://localhost:8080`. The service page shows the same command.
5. For **n8n automation**, nothing to do for webhook addresses: Soldeck sets `N8N_WEBHOOK_URL` and `N8N_EDITOR_BASE_URL` to the service's address at launch, so n8n shows webhook addresses on it instead of `localhost`.

To run another public image later, including one from ghcr.io or quay.io, use **Stage image** on the main service's page ([Choose an image to deploy](images-and-registries.md)).

To remove what a blueprint created, delete the resources one by one on **Resources**, or tear down the environment under **Environment settings → Danger zone**. There is no "delete blueprint" action, and a teardown removes every resource Soldeck created in the environment, not only the blueprint's.

## Reference

### The four blueprints

![The Blueprints page](images/blueprints.png)

Names are built from your prefix. With `shop`, "Web app with PostgreSQL" creates `shop-web`, `shop-db`, `shop-config` and `shop-database-url`. A bucket name also ends in five letters and digits chosen per launch (for example `reports-data-k3x9q`), because bucket names must be unique across all of Google Cloud; the preview shows the exact name.

| Blueprint | Category | Services or job | Database | Bucket | Secrets |
|---|---|---|---|---|---|
| Web app with PostgreSQL | Web apps | `-web` | `-db` | | `-config`, `-database-url` |
| Scheduled ETL | Automation | job `-etl` with a schedule | | `-data-` and five characters | `-config` |
| n8n automation | Automation | `-n8n` | `-db` | | `-encryption-key`, `-db-password` |
| Self-hosted analytics | Analytics | `-analytics` | `-db` | | `-app-secret`, `-database-url` |

What every blueprint uses:

| Resource | Settings |
|---|---|
| Services | Port 8080, 1 CPU, 512Mi, 0 to 3 instances, placeholder image from Google. The main service of n8n and Umami gets what its image needs instead. |
| Databases | PostgreSQL 16, 10 GB, connected to the main service. |
| Buckets | Standard storage class, connected to the job. |
| `-config` | Empty, connected to the main service or job. |
| Secrets the setup fills | Connected to the main service only, under the variable the app reads. |

Good to know before choosing:

- There is no WordPress or MySQL blueprint: blueprints create PostgreSQL databases only (to create a MySQL database directly, choose **New resource → Database**).
- "Scheduled ETL" refuses a prefix that starts with `goog` or contains `google`, because Google refuses bucket names like that.

### Parameters

| Parameter | Applies to | Values |
|---|---|---|
| **Name prefix** | All | 1 to 32 lower-case letters, numbers and hyphens; starts with a letter, ends with a letter or number. |
| **Who can reach it** | The main service; not for Scheduled ETL | Internal, authenticated (default) or public. Public asks for a confirmation. "Authenticated" means callers sign in with a Google Cloud permission to call it. For n8n, outside webhook senders need **Public** (the editor then relies on n8n's own login). Change it later on the service page. |
| **When idle** | n8n automation | **Keep it running, so schedules and triggers work** (default, minimum 1 instance) or **Stop when idle (cheaper; schedules and triggers do not run while it is stopped)** (minimum 0 instances). |
| **Database tier** | Blueprints with a database | `micro` (default), `small`, `medium`, `large` or `xlarge`. No `micro` in asia-southeast4 and us-west8: the form starts on `small` there. |
| **Point-in-time recovery** | Blueprints with a database | On (default) or off. Restore to any moment of the last days. No extra charge for the logs; a few copies stay on the database disk. The resource list and preview say which you chose. |
| **Schedule (UTC)** | Scheduled ETL | Five-field cron, same rules as a job's **Schedule** ([cron rules](jobs-and-schedules.md#adding-and-managing-a-schedule)). Default `0 * * * *`, every hour. |

### Blueprints with an application image

Two blueprints name a public Docker Hub image by a fixed tag. As for any image ([Choose an image to deploy](images-and-registries.md)), Soldeck runs the digest the tag points to when it deploys. The launch form shows it under **Application image**. If the tag moved before the launch, the launch is refused with "The tag now points to another image" and nothing is created; launch again.

| Blueprint | Image | Main service settings |
|---|---|---|
| n8n automation | `docker.io/n8nio/n8n:3.6.4` | Port 5678, 2Gi, **CPU always allocated**, 1 minimum instance by default (0 with **Stop when idle**), at most 1 instance; `N8N_PORT=5678`, `N8N_PROTOCOL=https`, `N8N_PROXY_HOPS=1`, `N8N_ENDPOINT_HEALTH=health`, `GENERIC_TIMEZONE=UTC` |
| Self-hosted analytics | `docker.io/umamisoftware/umami:3.5.1` | Port 3000, 1Gi |

Both deploy once the follow-up change has connected the service to the database.

- **n8n** ([n8n on Cloud Run](https://docs.n8n.io/deploy/host-n8n/install-options/use-a-cloud-provider/deploy-to-google-cloud-run/), [webhook URLs behind a reverse proxy](https://docs.n8n.io/deploy/host-n8n/configure-n8n/basic-configuration/configuration-examples/configure-webhook-urls-with-reverse-proxy/)): Cloud Run keeps `/healthz` for itself, so n8n's health check moves to `/health`, and `N8N_PROXY_HOPS=1` tells n8n it sits behind Cloud Run's proxy. Without queue mode n8n runs as one instance. Its credentials are encrypted with the key in `<prefix>-encryption-key`: deleting that secret makes them unreadable. It needs **CPU always allocated** (as n8n's own guide does), so it is charged for all the time an instance runs. By default **Keep it running** sets 1 minimum instance so schedules and polling triggers keep firing; **Stop when idle** sets 0 minimum instances so Cloud Run stops it about 15 minutes after the last request (cheaper, but schedules and polling triggers do not run while it is stopped). The first start creates its tables and takes a few minutes ("n8n is starting up. Please wait"). Then create n8n's owner account: through `gcloud run services proxy` while the service is Authenticated, or at the service address if you chose Public. Until you do, the first person who opens n8n can create it, so create it before you make n8n Public; the Public confirmation says so. Outside webhook senders get 403 Forbidden while the service is Authenticated and need **Public** (the editor then relies on n8n's own login). Soldeck sets n8n's public address at launch: `N8N_WEBHOOK_URL` (the address in webhook nodes; it replaces the deprecated `WEBHOOK_URL`) and `N8N_EDITOR_BASE_URL` (OAuth callbacks and emails) both hold the service's run.app address, `https://<prefix>-n8n-<project number>.<region>.run.app`. Google gives every service this address when it is created ([deterministic URL](https://docs.cloud.google.com/run/docs/triggering/https-request#deterministic)), so it is known before the first deploy. The service page lists both variables under **Access & networking**; they are not in **Environment variables** and a plain variable may not take their names. If you later map a custom domain to n8n, both variables still hold the run.app address and cannot be changed to the domain: webhook nodes keep showing the run.app address, which keeps reaching the same service, so give webhook senders either address.
- **Umami** ([Umami documentation](https://docs.umami.is/docs)): open-source web analytics on PostgreSQL. It does not start without `DATABASE_URL` and `APP_SECRET`; the setup fills both first. Sign in with `admin` / `umami` and change the password at once, through `gcloud run services proxy` while the service is Authenticated. Anyone can sign in with that published password while it is unchanged, so change it before you make Umami Public; the Public confirmation says so.

### The database setup

The launch form lists the setup under **Database setup**, and the preview says it again; neither shows a value.

1. Soldeck creates a logical database and a built-in database user (one that signs in with a password): `n8n` for n8n, `umami` for Umami, `app` for Web app with PostgreSQL. Cloud SQL gives every user it creates the role `cloudsqlsuperuser`, which can do more than an app needs; to narrow it, grant a smaller role yourself.
2. It makes a long random password on your computer and sets it.
3. It writes the values the app needs as new versions of the secrets below. Random keys are made on your computer too.
4. It requests the follow-up change that connects the main service: each secret under its variable, and the plain variables.
5. The application image, if any, deploys once that change is applied. No other change of the main service deploys it; such a preview says "applying this change deploys no image".

| Blueprint | Secret → variable on the main service | Plain variables |
|---|---|---|
| n8n automation | `-encryption-key` → `N8N_ENCRYPTION_KEY` (random), `-db-password` → `DB_POSTGRESDB_PASSWORD` | `DB_TYPE=postgresdb`, `DB_POSTGRESDB_HOST` (the database's private IP), `DB_POSTGRESDB_PORT=5432`, `DB_POSTGRESDB_DATABASE=n8n`, `DB_POSTGRESDB_USER=n8n`, `DB_POSTGRESDB_SSL_ENABLED=true`, `DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED=false` |
| Self-hosted analytics | `-database-url` → `DATABASE_URL`, `-app-secret` → `APP_SECRET` (random) | none |
| Web app with PostgreSQL | `-database-url` → `DATABASE_URL` | none |

`DATABASE_URL` looks like `postgresql://USER:PASSWORD@PRIVATE_IP:5432/DATABASE?sslmode=require` (for Umami `?sslmode=require&uselibpqcompat=true`).

**Node apps.** node-postgres (`pg`), and Prisma or Drizzle when they use it (`@prisma/adapter-pg`, Drizzle's `node-postgres` driver), read `sslmode=require` as "verify the certificate", and Cloud SQL's certificate names no IP address, so the connection fails with a certificate error. Add `&uselibpqcompat=true` first, for example `new Pool({ connectionString: process.env.DATABASE_URL + '&uselibpqcompat=true' })`. The connection stays encrypted. libpq, psycopg, pgx, postgres.js and Prisma's own engine need nothing. The launch form says this too.

**Cost of the secrets.** The first 6 active secret versions in a billing account are free, then about $0.06 a month each. The launch keeps one version per secret it fills, and the cost estimate counts them.

### Cost

Once you choose a project and a prefix, the launch form shows the approximate monthly cost per resource and in total, for that region. Most services start at zero instances and, like buckets, are charged by use. **n8n automation** keeps 1 minimum instance running by default with **CPU always allocated**, so the estimate prices that instance at Google's instance-based rate for the whole month (about $58 a month in a Tier 1 region such as europe-west1, about $69 in a Tier 2 region such as europe-west2); switching to **Stop when idle** drops the minimum instance to 0 so n8n is only billed while it runs. The database is the other fixed cost, charged from the moment it exists, with its storage growth limit and the disk cost at that size. The preview names it again. The blueprint list shows a short note instead. Afterwards, **Run cost scan** shows what the project holds. See [Billing and cost](billing-and-cost.md#approximate-cost-before-you-create-something).

## What can go wrong

While a setup is not done, the environment's **Resources** tab shows it above the list: what it waits for, when it tries again, and whether the image waits.

| Symptom | What happens and what to do |
|---|---|
| A setup step fails | Activity says what was made and what is missing ("Made: the logical database n8n in demo-db, the database user n8n and its password. Missing: a value in the secret demo-db-password, …"). Soldeck tries again after 1, 2, 4… minutes (at most an hour apart), and at once when any change is applied in the environment. |
| It stopped trying after 8 failed tries (about two hours) | Fix the cause, then choose **Try setup again** on **Resources**. |
| The database is stopped | It is not set up. Start it; the next try finishes. |
| The follow-up change failed, or you discarded it | Choose **Try setup again**. Soldeck requests it again with the image and reuses the values written before ("Reused the values the earlier setup wrote in …"). Saving the main service yourself applies its settings but deploys no image. |
| The follow-up change waits for approval | Its preview sets back something changed outside Soldeck (for example a label removed in the console). Review it and apply it. |
| You set one of the secrets yourself first | Soldeck keeps your value and writes the others; Activity says which it kept. If your secret carries the password (`-db-password` or a `-database-url`), Soldeck does not set the user's password: give the user that password yourself. In an environment that reviews changes, the setup waits until you apply the change your value asked for. |
| The environment waits for a decision (a copied database, or another install's state marker) | That environment's setup waits, with one Activity line saying why. Other environments go on. |
| "The secret … does not exist in Google Cloud" | It was deleted outside Soldeck. Apply the environment's changes again so Soldeck makes it. |

More: [Fix a deploy or build: blueprints](fix-deploys.md#blueprints).

## How it works

- **Retries keep things consistent.** Each try sets the user's password again and writes new secret versions, so password and secrets always match. A try that stops destroys the versions it wrote, so failed tries leave nothing to pay for (Activity says so, or names a version it could not destroy).
- **Until the follow-up change is applied**, the secrets keep their values: a later change of another resource may already mount them into the main service, without the plain variables.
- **Where the values are.** Only in Secret Manager. Soldeck never shows them or writes them to its database, logs, Activity, a background job, OpenTofu's state or a preview. Activity records which secret got which version number. To read a value, use Secret Manager in the console.
- **How the service reaches the database.** Over the database's private IP address, through the environment's private network and its private connection (peering) to Google's Cloud SQL network; never over the public internet. Cloud SQL accepts only encrypted connections there, signed by its own certificate authority, so the apps encrypt without checking the certificate (`sslmode=require`, or n8n's `DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED=false`). [Security: what Soldeck changes](security-changes.md#secrets-variables-and-database-connections) says why and what checking would take.
- **Deleting.** Deleting a secret deletes all its versions. The database user and logical database live inside the instance and go with it.

## Related pages

- [Databases](databases.md): the database after the launch.
- [Secrets](secrets.md): values and variable names.
- [Services](services.md): deploying your own image.
- [Billing and cost](billing-and-cost.md): estimates.
