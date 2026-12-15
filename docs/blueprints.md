# Blueprints

A blueprint is a ready-made set of resources that Soldeck creates together in one change, for example a service, a database and a secret for a web application. This page lists the nine blueprints, shows what each one creates, and explains what you still have to do afterwards.

## In short

- A blueprint creates a ready-made set of managed resources (resources created by Soldeck) in one change.
- Most blueprints create infrastructure only: their services and jobs run a placeholder image, and no application software is installed. "n8n automation" deploys the public n8n image, and "Self-hosted analytics" names the Umami image for you to deploy once it has its settings (see [Blueprints with an application image](#blueprints-with-an-application-image)). Secrets start empty.
- Everything a blueprint creates becomes an ordinary managed resource that you can edit, deploy to, or delete on its own.
- Any blueprint with a database is charged for Cloud SQL as soon as the instance exists, before you deploy your own code. The launch form shows about how much a month.

## What a blueprint is, and is not

Most blueprints create infrastructure only. The page says so at the top: "Blueprints provision infrastructure only. Application software is not installed automatically." Two blueprints name a public application image; see [Blueprints with an application image](#blueprints-with-an-application-image).

- The services, and the job of "Scheduled ETL", run a placeholder image from Google until you deploy your own (apart from n8n, which the launch deploys).
- The secrets are created empty. You set their values afterwards.
- No application is installed or configured.

Everything a blueprint creates is an ordinary managed resource. After the launch, you change, deploy and delete each one as if you had added it by hand.

## The nine blueprints

![The Blueprints page](images/blueprints.png)

Names are built from the prefix you enter. With the prefix `shop`, "Web app with PostgreSQL" creates `shop-web`, `shop-db` and `shop-config`.

A bucket name also ends in five letters and digits chosen for each launch, for example `shop-assets-k3x9q`. Google requires bucket names to be unique across all of Google Cloud, so a name made from the prefix alone is often taken already. The ending makes each launch's bucket name its own, so the same blueprint with the same prefix can be launched in another project. The preview shows the exact name the launch creates. Services, jobs, databases and secrets keep the plain names from the table.

| Blueprint | Category | Services or job | Database | Bucket | Secret |
|---|---|---|---|---|---|
| Web app with PostgreSQL | Web apps | `-web` | `-db` | | `-config` |
| API with async worker | Web apps | `-api`, `-worker` | | | `-config` |
| Internal admin tool | Web apps | `-admin` | `-db` | | `-config` |
| Scheduled ETL | Automation | job `-etl` with a schedule | | `-data-` and five characters | `-config` |
| n8n automation | Automation | `-n8n` | `-db` | | `-encryption-key` |
| Webhook receiver | Automation | `-webhook`, `-processor` | | | `-signing-key` |
| Static site / SPA | Content | `-site` | | `-assets-` and five characters | |
| Self-hosted analytics | Analytics | `-analytics` | `-db` | | `-config` |
| AI RAG service | AI | `-api` | `-db` | `-documents-` and five characters | `-config` |

What every blueprint uses:

- **Services**: port 8080, 1 CPU, 512Mi of memory, a minimum of 0 and a maximum of 3 instances. The main service of a blueprint with an application image gets what that image needs instead (see below).
- **Databases**: PostgreSQL 16 with 10 GB of storage, connected to the main service.
- **Buckets**: storage class Standard, connected to the main service or job.
- **Secrets**: no value, connected to the main service or job, and to the second service if there is one.
- **Second services** (`-worker`, `-processor`) are Authenticated, with no public access. The main service is the one service allowed to call them: its service account gets the Cloud Run invoker role on the second service only. Anyone else needs a Google account allowed to invoke it.

Read these before choosing:

- There is no WordPress blueprint. WordPress needs a MySQL or MariaDB database, and Soldeck creates PostgreSQL only.
- "API with async worker" and "Webhook receiver" create two services and a secret. The main service calls the second one directly over HTTPS. It finds the address in the variable `SOLDECK_SERVICE_URL_<PREFIX>_WORKER` (or `_PROCESSOR`), for example `SOLDECK_SERVICE_URL_SHOP_WORKER` for the prefix `shop`, and sends a Google ID token for that address with each request (see below). They create no queue or topic between the two; for work that must survive a restart, add Cloud Tasks or Pub/Sub yourself.
- "Static site / SPA" creates a Cloud Run service and a bucket, not a static website hosted from the bucket.
- "Internal admin tool" is always Authenticated: it has a URL, and only callers who sign in with a Google account allowed to invoke it get through. It has no choice of who can reach it. From your computer, open it with `gcloud run services proxy`. An internal service could not be opened from a browser at all.
- Google does not accept bucket names that start with `goog` or contain `google`. A blueprint with a bucket refuses such a prefix before anything is created.

## Blueprints with an application image

Two blueprints name a public Docker Hub image by a fixed version tag. Soldeck never runs a tag as such: it looks the tag up when the image is deployed and runs the digest the tag points to at that moment, as for any image deploy ([Choosing the image](services.md#choosing-the-image)). The launch form shows the image under **Application image**, with the digest it points to now. For n8n the launch deploys that digest: the form sends it, and if the tag was moved to another image in the meantime the launch is refused with "The tag now points to another image" and nothing is created; the form then shows the new digest and you launch again.

To run another public image after the launch, including one from ghcr.io or quay.io, deploy it to the main service with **Stage image** on the service page. A ghcr.io or quay.io image is pulled through a small Artifact Registry repository in your project, and the image field says so before you deploy ([Images from ghcr.io and quay.io](services.md#images-from-ghcrio-and-quayio)).

| Blueprint | Image | Deployed at launch | Main service settings |
|---|---|---|---|
| n8n automation | `docker.io/n8nio/n8n:3.6.4` | Yes, once the service is set up | Port 5678, 2Gi of memory, at most 1 instance, and the variables `N8N_PORT=5678`, `N8N_PROTOCOL=https`, `N8N_ENDPOINT_HEALTH=health` and `GENERIC_TIMEZONE=UTC` |
| Self-hosted analytics | `docker.io/umamisoftware/umami:3.5.1` | No, you deploy it after setting its database | Port 3000, 1Gi of memory |

These settings follow each image's own documentation:

- **n8n** ([n8n on Cloud Run](https://docs.n8n.io/hosting/installation/server-setups/google-cloud-run/)) listens on port 5678. Cloud Run keeps the path `/healthz` for itself, so n8n's health check moves to `/health`. n8n without queue mode runs as one instance only. Until you connect the database, n8n keeps its workflows and credentials on the instance's own disk, which Cloud Run discards when the instance stops or a new revision starts. Connect the database before you build anything you want to keep. Soldeck lets Cloud Run allocate CPU only while a request is handled, so schedules and polling triggers run only while the service is busy.
- **Umami** ([Umami documentation](https://docs.umami.is/docs)) is an open-source web analytics app that stores its data in PostgreSQL. It does not start without `DATABASE_URL` and `APP_SECRET`, so the launch creates the service with the placeholder and you deploy Umami once both are set.

Soldeck passes a secret to a service under the secret's own name in capitals, with hyphens as underscores: a secret named `database-url` arrives as `DATABASE_URL`. The blueprint's own secrets are named after the prefix (`demo-encryption-key` arrives as `DEMO_ENCRYPTION_KEY`), so the steps below create secrets with the names the applications read.

### Connecting n8n to its database

1. On the database (`<prefix>-db`), open **Connections** and create a user and a logical database for n8n.
2. On the service (`<prefix>-n8n`), set the variables `DB_TYPE=postgresdb`, `DB_POSTGRESDB_HOST` (the database's private IP address), `DB_POSTGRESDB_DATABASE` and `DB_POSTGRESDB_USER`.
3. Create a secret named `db-postgresdb-password` with the user's password, and bind it to the service. It arrives as `DB_POSTGRESDB_PASSWORD`.
4. Create a secret named `n8n-encryption-key` with a long random value, and bind it to the service. It arrives as `N8N_ENCRYPTION_KEY`, which n8n uses to encrypt the credentials it stores.

### Deploying Umami

1. On the database (`<prefix>-db`), open **Connections** and create a user and a logical database for Umami.
2. Create a secret named `database-url` with `postgresql://USER:PASSWORD@PRIVATE_IP:5432/DATABASE`, and a secret named `app-secret` with a long random value. Bind both to `<prefix>-analytics`. They arrive as `DATABASE_URL` and `APP_SECRET`.
3. Deploy `docker.io/umamisoftware/umami:3.5.1` to `<prefix>-analytics` with **Stage image** on the service page or **Deploy** in the workspace. Soldeck pins the tag to its digest.
4. Sign in with Umami's first account, `admin` with the password `umami`, and change the password at once.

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
| **Database tier** | Blueprints with a database | `micro` (the default), `small` or `medium` |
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

1. In a Protected environment, review the preview of changes and confirm it.
2. If the blueprint created a secret, set its value from its secret page (**Set value**). See [Secrets](secrets.md).
3. Deploy and configure your application or workload. See [Services](services.md) and [Deploys from GitHub](github-deploys.md). For "n8n automation" and "Self-hosted analytics" the sheet lists the steps of [Blueprints with an application image](#blueprints-with-an-application-image) instead.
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

Once you choose a project and a name prefix, the launch form shows the approximate monthly cost of what the blueprint creates, in that project's region: each resource, and the total. The services start at zero instances and are charged by use, as are buckets. A database is charged all month from the moment it exists, before you deploy anything; it is the main fixed cost, with the storage growth limit and what the disk costs at that size. The preview of the change names it again. The figures are approximate; see [Billing and cost](billing-and-cost.md#approximate-cost-before-you-create-something).

The blueprint list shows a short note instead: with a database, the lowest monthly price of the smallest database in any region Soldeck has prices for; without one, that everything is charged by use. To see what a project holds afterwards, use **Run cost scan** in [Billing and cost](billing-and-cost.md).

## Permissions

Your account needs permission to create each kind of resource in the blueprint. Soldeck checks these before launch, the same ones it checks when you add each resource on its own: `run.services.create` for a service, `run.jobs.create` for the job of "Scheduled ETL", `cloudsql.instances.create` for a database, `storage.buckets.create` for a bucket and `secretmanager.secrets.create` for a secret. "API with async worker" and "Webhook receiver" also need `run.services.setIamPolicy`, because they let the main service call the second one (as choosing **Public** does). If one is missing, **Launch blueprint** is disabled with the reason. Google checks the rest, such as creating the service accounts and the schedule, when the change runs.

## Removing what a blueprint created

There is no "delete blueprint" action. Delete the resources one by one from the environment's **Resources** tab, or tear the whole environment down from its **Settings** tab under **Danger zone**. A teardown removes every resource Soldeck created in that environment, not only those of the blueprint.
