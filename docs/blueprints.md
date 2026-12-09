# Blueprints

A blueprint is a ready-made set of resources that Soldeck creates together in one change, for example a service, a database and a secret for a web application. This page lists the ten blueprints, shows what each one creates, and explains what you still have to do afterwards.

## In short

- A blueprint creates a ready-made set of managed resources (resources created by Soldeck) in one change.
- Blueprints create infrastructure only: services and jobs run a placeholder image, secrets start empty, and no application software is installed.
- Everything a blueprint creates becomes an ordinary managed resource that you can edit, deploy to, or delete on its own.
- Any blueprint with a database incurs Cloud SQL charges as soon as the instance exists, before you deploy your own code.

## What a blueprint is, and is not

A blueprint creates infrastructure only. The page says so at the top: "Blueprints provision infrastructure only. Application software is not installed automatically."

- The services, and the job of "Scheduled ETL", run a placeholder image from Google until you deploy your own.
- The secrets are created empty. You set their values afterwards.
- No application is installed or configured. The "CMS infrastructure starter (WordPress)" blueprint does not install WordPress.

Everything a blueprint creates is an ordinary managed resource. After the launch, you change, deploy and delete each one as if you had added it by hand.

## The ten blueprints

![The Blueprints page](images/blueprints.png)

Names are built from the prefix you enter. With the prefix `shop`, "Web app with PostgreSQL" creates `shop-web`, `shop-db` and `shop-config`.

| Blueprint | Category | Services or job | Database | Bucket | Secret |
|---|---|---|---|---|---|
| Web app with PostgreSQL | Web apps | `-web` | `-db` | | `-config` |
| API with async worker | Web apps | `-api`, `-worker` | | | `-config` |
| Internal admin tool | Web apps | `-admin` | `-db` | | `-config` |
| Scheduled ETL | Automation | job `-etl` with a schedule | | `-data` | `-config` |
| n8n automation | Automation | `-n8n` | `-db` | | `-encryption-key` |
| Webhook receiver | Automation | `-webhook`, `-processor` | | | `-signing-key` |
| CMS infrastructure starter (WordPress) | Content | `-cms` | `-db` | `-media` | `-config` |
| Static site / SPA | Content | `-site` | | `-assets` | |
| Self-hosted analytics | Analytics | `-analytics` | `-db` | | `-config` |
| AI RAG service | AI | `-api` | `-db` | `-documents` | `-config` |

What every blueprint uses:

- **Services**: port 8080, 1 CPU, 512Mi of memory, a minimum of 0 and a maximum of 3 instances.
- **Databases**: PostgreSQL 16 with 10 GB of storage, connected to the main service.
- **Buckets**: storage class Standard, connected to the main service or job.
- **Secrets**: no value, connected to the main service or job, and to the second service if there is one.
- **Second services** (`-worker`, `-processor`) are internal: they cannot be reached from outside the project.

Read these before choosing:

- The WordPress starter creates a PostgreSQL database. Soldeck manages PostgreSQL only.
- "API with async worker" and "Webhook receiver" create two services and a secret. They create no queue or topic between the two.
- "Static site / SPA" creates a Cloud Run service and a bucket, not a static website hosted from the bucket.
- "Internal admin tool" is always internal. It has no choice of who can reach it.
- The bucket is created with the exact name shown, for example `demo-data` for the prefix `demo`. Google requires bucket names to be unique across all of Google Cloud, so a common prefix can fail when the change is applied. Choose a prefix that is yours.

## Launching a blueprint

1. Choose **Blueprints** in the navigation. You can filter by category: **All**, **Web apps**, **Automation**, **Content**, **Analytics**, **AI**.
2. Choose **Configure & launch** on a blueprint.
3. Pick the **Destination GCP project** and the **Destination Environment**. Only connected projects appear.
4. Fill in the parameters (below).
5. Soldeck checks the names and lists **Resources to provision**. If a name is already used, **Cannot launch yet** explains which one.
6. Choose **Launch blueprint**. You land on the environment's **Activity** tab, where the change runs.

### Parameters

| Parameter | Applies to | Values |
|---|---|---|
| **Name prefix** | All blueprints | 1 to 32 lower-case letters, numbers and hyphens. Starts with a letter and ends with a letter or number. |
| **Who can reach it** | The main service. Not offered for Scheduled ETL and Internal admin tool. | Internal, authenticated (the default) or public. Public asks for a confirmation. |
| **Database tier** | Blueprints with a database | `micro` (the default), `small` or `medium` |
| **Schedule (UTC)** | Scheduled ETL | A cron expression. The default is `0 * * * *`, every hour. |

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
3. Deploy and configure your application or workload. See [Services](services.md) and [Deploys from GitHub](github-deploys.md).

## Cost

A blueprint shows a note, not a price:

- With a database: "Cloud SQL incurs charges while the instance runs. Compute, storage and network charges depend on usage."
- Without one: "Compute, storage and network charges depend on usage."

The note about Cloud SQL applies from the moment the database exists, before you deploy anything. To see what a project holds afterwards, use **Run cost scan** in [Billing and cost](billing-and-cost.md).

## Permissions

Your account needs permission to create each kind of resource in the blueprint. Soldeck checks three of them before launch: `run.services.create`, `cloudsql.instances.create` when the blueprint has a database, and `storage.buckets.create` when it has a bucket. If one is missing, **Launch blueprint** is disabled with the reason. Google checks the rest, such as the permission to create a secret, when the change runs.

## Removing what a blueprint created

There is no "delete blueprint" action. Delete the resources one by one from the environment's **Resources** tab, or tear the whole environment down from its **Settings** tab under **Danger zone**. A teardown removes every resource Soldeck created in that environment, not only those of the blueprint.
