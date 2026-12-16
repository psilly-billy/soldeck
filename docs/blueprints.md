# Blueprints

A blueprint is a ready-made set of resources that Soldeck creates together in one change, for example a service, a database and a secret for a web application. This page lists the nine blueprints, shows what each one creates, what the launch sets up in the database, and what you still have to do afterwards.

## In short

- A blueprint creates a ready-made set of managed resources (resources created by Soldeck) in one change.
- Most blueprints create infrastructure only: their services and jobs run a placeholder image, and no application software is installed. "n8n automation" and "Self-hosted analytics" deploy the public n8n and Umami images (see [Blueprints with an application image](#blueprints-with-an-application-image)).
- A blueprint with a database also sets it up: once the database exists, the launch creates a logical database and a database user with a long random password, fills the secrets the app needs (the password, a `DATABASE_URL`, n8n's encryption key, Umami's app secret) and connects the main service to the database. Nothing to do by hand (see [The database setup](#the-database-setup)). The other secrets start empty.
- Everything a blueprint creates becomes an ordinary managed resource that you can edit, deploy to, or delete on its own.
- Any blueprint with a database is charged for Cloud SQL as soon as the instance exists, before you deploy your own code. The launch form shows about how much a month.

## What a blueprint is, and is not

Most blueprints create infrastructure only. The page says so at the top: "Blueprints provision infrastructure only. Application software is not installed automatically." Two blueprints name a public application image; see [Blueprints with an application image](#blueprints-with-an-application-image).

- The services, and the job of "Scheduled ETL", run a placeholder image from Google until you deploy your own (apart from n8n, which the launch deploys).
- The secrets the [database setup](#the-database-setup) fills get their value from the launch. The others are created empty, and you set their values afterwards.
- No application is installed or configured, apart from the n8n and Umami images and their database settings.

Everything a blueprint creates is an ordinary managed resource. After the launch, you change, deploy and delete each one as if you had added it by hand.

## The nine blueprints

![The Blueprints page](images/blueprints.png)

Names are built from the prefix you enter. With the prefix `shop`, "Web app with PostgreSQL" creates `shop-web`, `shop-db`, `shop-config` and `shop-database-url`.

A bucket name also ends in five letters and digits chosen for each launch, for example `shop-assets-k3x9q`. Google requires bucket names to be unique across all of Google Cloud, so a name made from the prefix alone is often taken already. The ending makes each launch's bucket name its own, so the same blueprint with the same prefix can be launched in another project. The preview shows the exact name the launch creates. Services, jobs, databases and secrets keep the plain names from the table.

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

- **Services**: port 8080, 1 CPU, 512Mi of memory, a minimum of 0 and a maximum of 3 instances. The main service of a blueprint with an application image gets what that image needs instead (see below).
- **Databases**: PostgreSQL 16 with 10 GB of storage, connected to the main service.
- **Buckets**: storage class Standard, connected to the main service or job.
- **Secrets**: `-config`, `-signing-key`: no value, connected to the main service or job, and to the second service if there is one. The secrets the database setup fills are connected to the main service only, under the variable the app reads (below).
- **Second services** (`-worker`, `-processor`) are Authenticated, with no public access. The main service is the one service allowed to call them: its service account gets the Cloud Run invoker role on the second service only. Anyone else needs a Google account allowed to invoke it.

Read these before choosing:

- There is no WordPress blueprint. WordPress needs a MySQL or MariaDB database, and Soldeck creates PostgreSQL only.
- "API with async worker" and "Webhook receiver" create two services and a secret. The main service calls the second one directly over HTTPS. It finds the address in the variable `SOLDECK_SERVICE_URL_<PREFIX>_WORKER` (or `_PROCESSOR`), for example `SOLDECK_SERVICE_URL_SHOP_WORKER` for the prefix `shop`, and sends a Google ID token for that address with each request (see below). They create no queue or topic between the two; for work that must survive a restart, add Cloud Tasks or Pub/Sub yourself.
- "Static site / SPA" creates a Cloud Run service and a bucket, not a static website hosted from the bucket.
- "Internal admin tool" is always Authenticated: it has a URL, and only callers who sign in with a Google account allowed to invoke it get through. It has no choice of who can reach it. From your computer, open it with `gcloud run services proxy`. An internal service could not be opened from a browser at all.
- Google does not accept bucket names that start with `goog` or contain `google`. A blueprint with a bucket refuses such a prefix before anything is created.

## Blueprints with an application image

Two blueprints name a public Docker Hub image by a fixed version tag. Soldeck never runs a tag as such: it looks the tag up when the image is deployed and runs the digest the tag points to at that moment, as for any image deploy ([Choosing the image](services.md#choosing-the-image)). The launch form shows the image under **Application image**, with the digest it points to now. The launch deploys that digest once the [database setup](#the-database-setup) has connected the service: the form sends it, and if the tag was moved to another image in the meantime the launch is refused with "The tag now points to another image" and nothing is created; the form then shows the new digest and you launch again.

To run another public image after the launch, including one from ghcr.io or quay.io, deploy it to the main service with **Stage image** on the service page. A ghcr.io or quay.io image is pulled through a small Artifact Registry repository in your project, and the image field says so before you deploy ([Images from ghcr.io and quay.io](services.md#images-from-ghcrio-and-quayio)).

| Blueprint | Image | Deployed at launch | Main service settings |
|---|---|---|---|
| n8n automation | `docker.io/n8nio/n8n:3.6.4` | Yes, once the service is connected to the database | Port 5678, 2Gi of memory, CPU always allocated, at most 1 instance, and the variables `N8N_PORT=5678`, `N8N_PROTOCOL=https`, `N8N_ENDPOINT_HEALTH=health` and `GENERIC_TIMEZONE=UTC` |
| Self-hosted analytics | `docker.io/umamisoftware/umami:3.5.1` | Yes, once the service is connected to the database | Port 3000, 1Gi of memory |

These settings follow each image's own documentation:

- **n8n** ([n8n on Cloud Run](https://docs.n8n.io/hosting/installation/server-setups/google-cloud-run/)) listens on port 5678. Cloud Run keeps the path `/healthz` for itself, so n8n's health check moves to `/health`. n8n without queue mode runs as one instance only. It keeps its workflows and credentials in the database, encrypted with the key in `<prefix>-encryption-key`: deleting that secret makes the stored credentials unreadable. Its CPU stays allocated while the instance runs (**CPU always allocated**, as n8n's own Cloud Run guide does): with CPU only during requests, n8n's start-up work, its task runner and its database connections stall between requests and it never becomes usable. So the instance is charged for all the time it runs, not only while it handles requests; with no minimum instance, Cloud Run stops it within about 15 minutes of the last request, and schedules and polling triggers run only while it runs. The first start creates n8n's tables in the database and takes a few minutes; until then the address answers "n8n is starting up. Please wait". After the launch, open the service address and create n8n's owner account.
- **Umami** ([Umami documentation](https://docs.umami.is/docs)) is an open-source web analytics app that stores its data in PostgreSQL. It does not start without `DATABASE_URL` and `APP_SECRET`; the database setup fills both before the image is deployed. After the launch, sign in with Umami's first account, `admin` with the password `umami`, and change the password at once.

## The database setup

Each blueprint with a database sets it up after the launch's change has created the instance. The launch form lists what it does under **Database setup**, and the preview of the change says it again; neither ever shows a value.

1. Soldeck creates the logical database and a built-in database user (a user that signs in with a password) in the instance: `n8n` for n8n, `umami` for Umami, `app` for the others. Cloud SQL gives every user it creates the role `cloudsqlsuperuser`, which can do more than the app needs (create databases and roles, for example). To narrow it, connect as that user and grant a smaller role yourself; Soldeck does not.
2. It makes a long random password for the user on your computer, and sets it.
3. It writes the values the app needs as new versions of the launch's secrets (below). It makes the random keys on your computer too.
4. It requests one more change that connects the main service to the database: each secret under its variable name, and the plain variables. Approving the launch approved this change too, so it applies without asking again, also in a Protected environment. It waits only if it would undo something changed outside Soldeck.
5. The application image, if the blueprint has one, deploys once that change is applied. Until then no change of the main service deploys it: not a setting you change while the setup waits, and not the failed launch saved again. The preview of such a change says "applying this change deploys no image".

| Blueprint | Secret → variable on the main service | Plain variables on the main service |
|---|---|---|
| n8n automation | `-encryption-key` → `N8N_ENCRYPTION_KEY` (random), `-db-password` → `DB_POSTGRESDB_PASSWORD` | `DB_TYPE=postgresdb`, `DB_POSTGRESDB_HOST` (the database's private IP address), `DB_POSTGRESDB_PORT=5432`, `DB_POSTGRESDB_DATABASE=n8n`, `DB_POSTGRESDB_USER=n8n`, `DB_POSTGRESDB_SSL_ENABLED=true`, `DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED=false` |
| Self-hosted analytics | `-database-url` → `DATABASE_URL`, `-app-secret` → `APP_SECRET` (random) | none |
| Web app with PostgreSQL, Internal admin tool, AI RAG service | `-database-url` → `DATABASE_URL` | none |

`DATABASE_URL` has the form `postgresql://USER:PASSWORD@PRIVATE_IP:5432/DATABASE?sslmode=require` (for Umami `?sslmode=require&uselibpqcompat=true`, which its PostgreSQL driver reads the same way).

**Node apps.** node-postgres (`pg`), and Prisma or Drizzle when they use it (Prisma's `@prisma/adapter-pg`, Drizzle's `node-postgres` driver), read `sslmode=require` as "verify the certificate", and Cloud SQL's certificate names no IP address, so the connection fails with a certificate error. Add `&uselibpqcompat=true` to the URL before you pass it to the driver, for example `new Pool({ connectionString: process.env.DATABASE_URL + '&uselibpqcompat=true' })`. The connection stays encrypted. libpq, psycopg, pgx, postgres.js and Prisma's own engine read `sslmode=require` as libpq does and need nothing. The launch form says this too.

**How the service reaches the database.** As for every database Soldeck connects to a service: over the database's private IP address. The service sends its traffic into the environment's private network, and the database has no public address. Cloud SQL accepts only encrypted connections there, signed by its own certificate authority, so the apps encrypt without checking the certificate (`sslmode=require`, or n8n's `DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED=false`). The traffic never goes over the public internet: it runs in your project's network and through its private connection (peering) to the network where Google runs Cloud SQL. [SECURITY.md](../SECURITY.md) says why the certificate is not checked and what checking it would take.

**Where the values are.** Only in Secret Manager, as versions of the secrets above. Soldeck never shows them, writes them to its database, its logs, Activity, a background job, OpenTofu's state or a preview. Activity records which secret got which version number. To read a value, use the Secret Manager page in the Google Cloud console.

### When the setup cannot finish

While a setup is not done, the environment's **Resources** tab shows it above the list: what it waits for, when it tries again, and whether the image waits.

**A step fails.** Activity says what was made and what is missing, for example "Made: the logical database n8n in demo-db, the database user n8n and its password. Missing: a value in the secret demo-db-password, …". Soldeck tries again by itself, after 1, 2, 4… minutes, at most an hour apart, and at once when any change is applied in the environment. Each try sets the user's password again and writes new versions, so the password and the secrets always match. A try that stops destroys the secret versions it wrote, so failed tries leave no versions to pay for (Activity says so, or names a version it could not destroy). A stopped database is not set up: start it, and the next try finishes.

**After 8 failed tries** (about two hours) Soldeck stops trying by itself, and Activity and the Resources tab say so. Fix the cause, then choose **Try setup again** on the Resources tab.

**The change that connects the service fails, or you discard it.** The Resources tab says so. Choose **Try setup again**: Soldeck requests the change again, with the image. It reuses the values the earlier try wrote, which match the user's password, and Activity says "Reused the values the earlier setup wrote in …". Saving the main service again applies its settings but deploys no image; the image waits for this change. Until the change is applied, the secrets keep their values: a later change of another resource may already mount them into the main service, without the plain variables.

**The change that connects the service waits for your approval.** Approving the launch approved it, but like any change it waits when its preview sets back something changed outside Soldeck (for example a label removed in the console). The Resources tab says so: review the preview and apply it.

**You set one of these secrets yourself** before the setup reached it. Saving the value asks for a change that mounts it into the main service; in an environment that reviews changes, the setup waits until you apply that change. Soldeck keeps your value and writes the others, and Activity says which it kept. If the kept secret carries the password (n8n's `-db-password`, or a `-database-url`), Soldeck does not set the user's password: create the user with that password yourself if it does not have it.

**The environment waits for a decision** (a copied database, or a state marker that names another Soldeck install). The setup of that environment waits, with one Activity line that says why; other environments go on.

**A secret was deleted outside Soldeck.** The setup does not make it again beside OpenTofu: the try stops with "The secret … does not exist in Google Cloud". Apply the environment's changes again so Soldeck makes it.

**Cost.** Secret Manager: the first 6 active secret versions in a billing account are free, then each version costs about $0.06 a month. The launch keeps one version in each secret it fills, and the cost estimate on the launch form counts them. A failed try destroys the versions it wrote; a destroyed version costs nothing.

**Deleting.** Deleting a secret deletes all its versions. The database user and the logical database are inside the instance and go when you delete it.

### Blueprints launched before this version

Blueprints launched with an older version of Soldeck are not changed: their database has no user for the app, and their secrets stay empty. To connect one by hand:

1. On the database (`<prefix>-db`), open **Connections** and create a user and a logical database.
2. Create a secret with the value the app reads (the user's password, or `postgresql://USER:PASSWORD@PRIVATE_IP:5432/DATABASE?sslmode=require`), bind it to the main service and give the binding the **Variable name** the app reads, for example `DB_POSTGRESDB_PASSWORD` or `DATABASE_URL` ([Secrets](secrets.md)).
3. n8n: give `<prefix>-encryption-key` a long random value and the variable name `N8N_ENCRYPTION_KEY`, set the plain variables from the table above on `<prefix>-n8n`, and turn on **CPU always allocated** on it ([Services](services.md)). Umami: use `?sslmode=require&uselibpqcompat=true` at the end of its `DATABASE_URL`, create a secret with a long random value under the variable name `APP_SECRET`, then deploy the image with **Stage image**.

## Launching a blueprint

1. Choose **Blueprints** in the navigation. You can filter by category: **All**, **Web apps**, **Automation**, **Content**, **Analytics**, **AI**.
2. Choose **Configure & launch** on a blueprint.
3. Pick the **Destination GCP project** and the **Destination Environment**. Only connected projects appear.
4. Fill in the parameters (below).
5. Soldeck checks the names and lists **Resources to provision**, with the exact names the launch creates. If a name is already used, **Cannot launch yet** explains which one.
6. Choose **Launch blueprint**. You land on the environment's **Activity** tab, where the change runs.

### Parameters

| Parameter | Applies to | Values |
|---|---|---|
| **Name prefix** | All blueprints | 1 to 32 lower-case letters, numbers and hyphens. Starts with a letter and ends with a letter or number. |
| **Who can reach it** | The main service. Not offered for Scheduled ETL (a job) and Internal admin tool (always authenticated). | Internal, authenticated (the default) or public. Public asks for a confirmation. |
| **Database tier** | Blueprints with a database | `micro` (the default), `small` or `medium`. In asia-southeast4 and us-west8 Cloud SQL offers no `micro`: the form starts on `small` and a launch with `micro` is refused before anything is created |
| **Point-in-time recovery** | Blueprints with a database | On (the default) or off. Lets you restore the database to any moment of the last days, not only to a nightly backup. Google keeps the recovery logs at no extra charge; a few copies also stay on the database disk, which is charged as it already is. The launch's resource list and the preview say which you chose. |
| **Schedule (UTC)** | Scheduled ETL | A five-field cron expression, checked by the same rules as a job's **Schedule** ([Jobs and schedules](jobs-and-schedules.md#adding-and-managing-a-schedule)). The default is `0 * * * *`, every hour. |

"Authenticated" means the service gets a URL and callers must sign in with a Google Cloud permission to call it. You can change this later on the service page.

### Standard and Protected Environments

The launch sheet tells you which applies:

- "Standard Environment that reviews changes to resources: Soldeck shows a preview of changes and waits for you to apply it in the workspace before creating resources."
- "Standard Environment: changes apply automatically once the preview is ready." (when the environment does not review changes)
- "Protected Environment: Soldeck shows a preview of changes and waits for your typed confirmation in Activity before creating resources."

A launch is one change. It follows the same rules as any other change: one at a time per environment, and the APIs it needs are turned on for you when it is applied. See [Safety and permissions](safety-and-permissions.md).

## After the launch

The launch sheet lists these steps under **Scope & post-deploy steps**:

1. In a Protected environment, review the preview of changes and confirm it. The database setup and the change that connects the service follow by themselves.
2. If the blueprint created a `-config` or `-signing-key` secret, set its value from its secret page (**Set value**) if your app needs it. See [Secrets](secrets.md).
3. Deploy and configure your application or workload. See [Services](services.md) and [Deploys from GitHub](github-deploys.md). For "n8n automation" and "Self-hosted analytics" the image deploys by itself; the sheet lists the first sign-in instead.
4. Internal admin tool only: callers sign in with a Google account allowed to invoke the service. From your computer, open it with `gcloud run services proxy`.
5. "API with async worker" and "Webhook receiver" only: the main service calls the second one as described below.

### How the main service calls the second one

Soldeck sets the second service's address on the main service as the variable `SOLDECK_SERVICE_URL_<PREFIX>_WORKER` (`_PROCESSOR` for "Webhook receiver"). The address is the service's `run.app` address, `https://<name>-<project number>.<region>.run.app`.

Each request needs a Google ID token for that address in the `Authorization: Bearer <token>` header. On Cloud Run the main service gets one from the metadata server:

```
GET http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=<the address>
Metadata-Flavor: Google
```

Google's client libraries do the same, for example `google.oauth2.id_token.fetch_id_token` in Python or `GoogleAuth.getIdTokenClient` in Node.js. A request without a token, or with a token for another account, is refused with 401 or 403. This is the general Service setting **Services that may call it**; see [Services](services.md#services-that-may-call-it).

## Cost

Once you choose a project and a name prefix, the launch form shows the approximate monthly cost of what the blueprint creates, in that project's region: each resource, and the total. The services start at zero instances and are charged by use, as are buckets. A database is charged all month from the moment it exists, before you deploy anything; it is the main fixed cost, with the storage growth limit and what the disk costs at that size. Each secret the database setup fills counts one stored version. The preview of the change names it again. The figures are approximate; see [Billing and cost](billing-and-cost.md#approximate-cost-before-you-create-something).

The blueprint list shows a short note instead: with a database, the lowest monthly price of the smallest database in any region Soldeck has prices for; without one, that everything is charged by use. To see what a project holds afterwards, use **Run cost scan** in [Billing and cost](billing-and-cost.md).

## Permissions

Your account needs permission to create each kind of resource in the blueprint. Soldeck checks these before launch, the same ones it checks when you add each resource on its own: `run.services.create` for a service, `run.jobs.create` for the job of "Scheduled ETL", `cloudsql.instances.create` for a database, `storage.buckets.create` for a bucket and `secretmanager.secrets.create` for a secret. A blueprint with a database also needs `cloudsql.users.update` and `secretmanager.versions.add` for its database setup. "API with async worker" and "Webhook receiver" also need `run.services.setIamPolicy`, because they let the main service call the second one (as choosing **Public** does). If one is missing, **Launch blueprint** is disabled with the reason. Google checks the rest, such as creating the service accounts, the schedule, the database user and the logical database, when the change and the setup run.

## Removing what a blueprint created

There is no "delete blueprint" action. Delete the resources one by one from the environment's **Resources** tab, or tear the whole environment down from its **Settings** tab under **Danger zone**. A teardown removes every resource Soldeck created in that environment, not only those of the blueprint.
