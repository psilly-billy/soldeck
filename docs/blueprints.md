# Blueprints: launch a ready-made set of resources

This page helps you create a ready-made set of resources in one go, for example a service with a database and secrets, and tells you what is left to do afterwards.

> **In short**
> - Choose **Blueprints**, then **Configure & launch** on one of the nine blueprints. Everything it creates comes in one change.
> - Most blueprints create infrastructure only: their services run a placeholder image. "n8n automation" and "Self-hosted analytics" also deploy the public n8n and Umami images.
> - A blueprint with a database sets it up for you: a database user with a long random password, the secrets the app needs, and the connection to the main service.
> - Afterwards every resource is an ordinary managed resource that you edit, deploy to or delete on its own.
> - A database is charged all month from the moment it exists. The launch form shows about how much.

## Before you start

- A connected project with an environment.
- Permission to create each kind of resource in the blueprint. Soldeck checks these before launch, the same ones as for adding each resource on its own: `run.services.create` (service), `run.jobs.create` (the job of "Scheduled ETL"), `cloudsql.instances.create` (database), `storage.buckets.create` (bucket) and `secretmanager.secrets.create` (secret).
- A blueprint with a database also needs `cloudsql.users.update` and `secretmanager.versions.add` for its setup. "API with async worker" and "Webhook receiver" also need `run.services.setIamPolicy`, because the main service gets permission to call the second one.

If one is missing, **Launch blueprint** is disabled with the reason. Google checks the rest (service accounts, the schedule, the database user and logical database) when the change and the setup run.

## Launch a blueprint

1. Choose **Blueprints** in the navigation. Filter by **All**, **Web apps**, **Automation**, **Content**, **Analytics** or **AI** if you like.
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
2. If the blueprint created a `-config` or `-signing-key` secret, give it a value with **Set value** if your app needs it (see [Secrets](secrets.md)).
3. Deploy your application (see [Services](services.md) and [Deploys from GitHub](github-deploys.md)). For n8n and Umami the image deploys by itself; sign in as described in [Blueprints with an application image](#blueprints-with-an-application-image).
4. When the main service is **Authenticated** (the default), a plain browser visit gets 403 Forbidden. The list gives the command that opens it from your computer as your Google account, ready to copy: `gcloud run services proxy <prefix>-<service> --region=<region> --project=<project>`, then open `http://localhost:8080`. The service page shows the same command. "Internal admin tool" is always Authenticated: callers sign in with a Google account allowed to invoke it.
5. "API with async worker" and "Webhook receiver" only: the main service calls the second one as described in [How the main service calls the second one](#how-the-main-service-calls-the-second-one).

To run another public image later, including one from ghcr.io or quay.io, use **Stage image** on the main service's page ([Choose an image to deploy](images-and-registries.md)).

To remove what a blueprint created, delete the resources one by one on **Resources**, or tear down the environment under **Settings → Danger zone**. There is no "delete blueprint" action, and a teardown removes every resource Soldeck created in the environment, not only the blueprint's.

## Reference

### The nine blueprints

![The Blueprints page](images/blueprints.png)

Names are built from your prefix. With `shop`, "Web app with PostgreSQL" creates `shop-web`, `shop-db`, `shop-config` and `shop-database-url`. A bucket name also ends in five letters and digits chosen per launch (for example `shop-assets-k3x9q`), because bucket names must be unique across all of Google Cloud; the preview shows the exact name.

| Blueprint | Category | Services or job | Database | Bucket | Secrets |
|---|---|---|---|---|---|
| Web app with PostgreSQL | Web apps | `-web` | `-db` | | `-config`, `-database-url` |
| API with async worker | Web apps | `-api`, `-worker` | | | `-config` |
| Internal admin tool | Web apps | `-admin` | `-db` | | `-config`, `-database-url` |
| Scheduled ETL | Automation | job `-etl` with a schedule | | `-data-` and five characters | `-config` |
| n8n automation | Automation | `-n8n` | `-db` | | `-encryption-key`, `-db-password` |
| Webhook receiver | Automation | `-webhook`, `-processor` | | | `-signing-key` |
| Static site / SPA | Content | `-site` | | `-assets-` and five characters | |
| Self-hosted analytics | Analytics | `-analytics` | `-db` | | `-app-secret`, `-database-url` |
| AI RAG service | AI | `-api` | `-db` | `-documents-` and five characters | `-config`, `-database-url` |

What every blueprint uses:

| Resource | Settings |
|---|---|
| Services | Port 8080, 1 CPU, 512Mi, 0 to 3 instances, placeholder image from Google. The main service of n8n and Umami gets what its image needs instead. |
| Databases | PostgreSQL 16, 10 GB, connected to the main service. |
| Buckets | Standard storage class, connected to the main service or job. |
| `-config`, `-signing-key` | Empty, connected to the main service or job and to the second service if any. |
| Secrets the setup fills | Connected to the main service only, under the variable the app reads. |
| Second services (`-worker`, `-processor`) | Authenticated, no public access. Only the main service may call them: its service account gets the Cloud Run invoker role on the second service only. |

Good to know before choosing:

- There is no WordPress blueprint: WordPress needs MySQL or MariaDB, and Soldeck creates PostgreSQL only.
- "API with async worker" and "Webhook receiver" create no queue or topic. For work that must survive a restart, add Cloud Tasks or Pub/Sub yourself.
- "Static site / SPA" creates a Cloud Run service and a bucket, not a website hosted from the bucket.
- "Internal admin tool" is always Authenticated: it has a URL, and only callers signed in with an allowed Google account get through. An internal service could not be opened from a browser at all.
- A blueprint with a bucket refuses a prefix that starts with `goog` or contains `google`.

### Parameters

| Parameter | Applies to | Values |
|---|---|---|
| **Name prefix** | All | 1 to 32 lower-case letters, numbers and hyphens; starts with a letter, ends with a letter or number. |
| **Who can reach it** | The main service; not for Scheduled ETL or Internal admin tool | Internal, authenticated (default) or public. Public asks for a confirmation. "Authenticated" means callers sign in with a Google Cloud permission to call it. Change it later on the service page. |
| **Database tier** | Blueprints with a database | `micro` (default), `small` or `medium`. No `micro` in asia-southeast4 and us-west8: the form starts on `small` there. |
| **Point-in-time recovery** | Blueprints with a database | On (default) or off. Restore to any moment of the last days. No extra charge for the logs; a few copies stay on the database disk. The resource list and preview say which you chose. |
| **Schedule (UTC)** | Scheduled ETL | Five-field cron, same rules as a job's **Schedule** ([cron rules](jobs-and-schedules.md#adding-and-managing-a-schedule)). Default `0 * * * *`, every hour. |

### Blueprints with an application image

Two blueprints name a public Docker Hub image by a fixed tag. As for any image ([Choose an image to deploy](images-and-registries.md)), Soldeck runs the digest the tag points to when it deploys. The launch form shows it under **Application image**. If the tag moved before the launch, the launch is refused with "The tag now points to another image" and nothing is created; launch again.

| Blueprint | Image | Main service settings |
|---|---|---|
| n8n automation | `docker.io/n8nio/n8n:3.6.4` | Port 5678, 2Gi, **CPU always allocated**, at most 1 instance; `N8N_PORT=5678`, `N8N_PROTOCOL=https`, `N8N_ENDPOINT_HEALTH=health`, `GENERIC_TIMEZONE=UTC` |
| Self-hosted analytics | `docker.io/umamisoftware/umami:3.5.1` | Port 3000, 1Gi |

Both deploy once the follow-up change has connected the service to the database.

- **n8n** ([n8n on Cloud Run](https://docs.n8n.io/hosting/installation/server-setups/google-cloud-run/)): Cloud Run keeps `/healthz` for itself, so n8n's health check moves to `/health`. Without queue mode n8n runs as one instance. Its credentials are encrypted with the key in `<prefix>-encryption-key`: deleting that secret makes them unreadable. It needs **CPU always allocated** (as n8n's own guide does), so the instance is charged for all the time it runs; with no minimum instance Cloud Run stops it within about 15 minutes of the last request, and schedules and polling triggers run only while it runs. The first start creates its tables and takes a few minutes ("n8n is starting up. Please wait"). Then create n8n's owner account: through `gcloud run services proxy` while the service is Authenticated, or at the service address if you chose Public. Until you do, the first person who opens n8n can create it, so create it before you make n8n Public; the Public confirmation says so.
- **Umami** ([Umami documentation](https://docs.umami.is/docs)): open-source web analytics on PostgreSQL. It does not start without `DATABASE_URL` and `APP_SECRET`; the setup fills both first. Sign in with `admin` / `umami` and change the password at once, through `gcloud run services proxy` while the service is Authenticated. Anyone can sign in with that published password while it is unchanged, so change it before you make Umami Public; the Public confirmation says so.

### The database setup

The launch form lists the setup under **Database setup**, and the preview says it again; neither shows a value.

1. Soldeck creates a logical database and a built-in database user (one that signs in with a password): `n8n` for n8n, `umami` for Umami, `app` for the others. Cloud SQL gives every user it creates the role `cloudsqlsuperuser`, which can do more than an app needs; to narrow it, grant a smaller role yourself.
2. It makes a long random password on your computer and sets it.
3. It writes the values the app needs as new versions of the secrets below. Random keys are made on your computer too.
4. It requests the follow-up change that connects the main service: each secret under its variable, and the plain variables.
5. The application image, if any, deploys once that change is applied. No other change of the main service deploys it; such a preview says "applying this change deploys no image".

| Blueprint | Secret → variable on the main service | Plain variables |
|---|---|---|
| n8n automation | `-encryption-key` → `N8N_ENCRYPTION_KEY` (random), `-db-password` → `DB_POSTGRESDB_PASSWORD` | `DB_TYPE=postgresdb`, `DB_POSTGRESDB_HOST` (the database's private IP), `DB_POSTGRESDB_PORT=5432`, `DB_POSTGRESDB_DATABASE=n8n`, `DB_POSTGRESDB_USER=n8n`, `DB_POSTGRESDB_SSL_ENABLED=true`, `DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED=false` |
| Self-hosted analytics | `-database-url` → `DATABASE_URL`, `-app-secret` → `APP_SECRET` (random) | none |
| Web app with PostgreSQL, Internal admin tool, AI RAG service | `-database-url` → `DATABASE_URL` | none |

`DATABASE_URL` looks like `postgresql://USER:PASSWORD@PRIVATE_IP:5432/DATABASE?sslmode=require` (for Umami `?sslmode=require&uselibpqcompat=true`).

**Node apps.** node-postgres (`pg`), and Prisma or Drizzle when they use it (`@prisma/adapter-pg`, Drizzle's `node-postgres` driver), read `sslmode=require` as "verify the certificate", and Cloud SQL's certificate names no IP address, so the connection fails with a certificate error. Add `&uselibpqcompat=true` first, for example `new Pool({ connectionString: process.env.DATABASE_URL + '&uselibpqcompat=true' })`. The connection stays encrypted. libpq, psycopg, pgx, postgres.js and Prisma's own engine need nothing. The launch form says this too.

**Cost of the secrets.** The first 6 active secret versions in a billing account are free, then about $0.06 a month each. The launch keeps one version per secret it fills, and the cost estimate counts them.

### Blueprints launched before this version

Blueprints launched with an older version of Soldeck are not changed: their database has no app user, and their secrets stay empty. To connect one by hand:

1. On `<prefix>-db`, open **Connections** and create a user and a logical database.
2. Create a secret with the value the app reads (the password, or a `DATABASE_URL` as above), bind it to the main service and give it the **Variable name** the app reads, for example `DB_POSTGRESDB_PASSWORD` or `DATABASE_URL` ([Secrets](secrets.md)).
3. n8n: give `<prefix>-encryption-key` a long random value under `N8N_ENCRYPTION_KEY`, set the plain variables from the table above on `<prefix>-n8n`, and turn on **CPU always allocated** ([Services](services.md)). Umami: end its `DATABASE_URL` with `?sslmode=require&uselibpqcompat=true`, create a secret with a long random value under `APP_SECRET`, then deploy the image with **Stage image**.

### How the main service calls the second one

In "API with async worker" and "Webhook receiver", the main service finds the second one's address in `SOLDECK_SERVICE_URL_<PREFIX>_WORKER` (`_PROCESSOR` for "Webhook receiver"), for example `SOLDECK_SERVICE_URL_SHOP_WORKER` for the prefix `shop`. The value is `https://<name>-<project number>.<region>.run.app`.

Each request needs a Google ID token for that address in the `Authorization: Bearer <token>` header. On Cloud Run, get one from the metadata server:

```
GET http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=<the address>
Metadata-Flavor: Google
```

Google's client libraries do the same, for example `google.oauth2.id_token.fetch_id_token` in Python or `GoogleAuth.getIdTokenClient` in Node.js. A request without a token, or with one for another account, gets 401 or 403. This is the service setting [Services that may call it](services.md#services-that-may-call-it).

### Cost

Once you choose a project and a prefix, the launch form shows the approximate monthly cost per resource and in total, for that region. Services start at zero instances and, like buckets, are charged by use. The database is the main fixed cost, charged from the moment it exists, with its storage growth limit and the disk cost at that size. The preview names it again. The blueprint list shows a short note instead: with a database, the lowest monthly price of the smallest database in any region Soldeck has prices for; without one, that everything is charged by use. Afterwards, **Run cost scan** shows what the project holds. See [Billing and cost](billing-and-cost.md#approximate-cost-before-you-create-something).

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
