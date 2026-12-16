# Secrets

A secret in Soldeck is a Google Cloud Secret Manager secret for sensitive values such as API keys, tokens or passwords. Soldeck creates and binds secrets to services and jobs, lets you set and rotate their values, and never stores secret values in its own database.

## In short

- A managed secret is a Secret Manager secret that Soldeck created; an external secret was found in the project and is labelled Existing in GCP.
- New secrets are created empty and are injected into bound services and jobs only after you set a value and apply the change.
- Soldeck sends secret values straight to Secret Manager and never stores or displays them.
- Binding a managed secret grants the workload's service account read access and mounts the secret as an environment variable.

## Creating a Secret

Open an environment, go to the **Resources** tab and choose **New resource**, then **Secret**. Your signed-in Google account needs `secretmanager.secrets.create` on the project (see [Safety and permissions](safety-and-permissions.md)).

- **Name**: up to 48 lower-case letters, numbers or hyphens, starting with a letter and ending with a letter or number (for example `stripe-key`). Cannot be changed after creation.
- **Bound workloads**: optional list of managed services and jobs in the same environment that should receive this secret at runtime.
- **Variable name on each bound workload**: optional. The name that service or job reads the secret under. Leave it empty for the default, which is named after the secret (see [Choosing the variable name](#choosing-the-variable-name)).

Soldeck creates the secret in Secret Manager with automatic replication and Soldeck's management labels.

A new secret is created empty. Once it is created, set its first value before bound workloads can read it.

## Setting and rotating a value

Open the secret from the **Resources** tab (or use the row action). Click **Set value** if the secret has no value yet, or **Rotate** once it already has one. Your signed-in Google account needs `secretmanager.versions.add`.

1. Enter the **New value** (from 1 byte up to 64 KiB, the most Secret Manager stores in one version). Use **Show value** or **Hide value** to check what you typed. The value is stored verbatim, including any leading or trailing spaces.
2. Click **Set value** (for the first value) or **Rotate** (when rotating). Earlier versions remain in Secret Manager.

Soldeck sends the plaintext straight to Secret Manager and never writes it to its own database or **Activity** (see [Security](../SECURITY.md)). Soldeck never displays stored secret values back to you.

What happens next depends on who created the secret:

- **Managed Secret**: Soldeck writes the new version to Secret Manager right away. What follows depends on whether a service or job uses the secret:
  - **A managed service or job uses it**: Soldeck also prepares a change in the environment that gives the bound workloads the new version number. Until that change is applied, the secret page shows **Pending apply** when bound workloads are still using an older version (or none yet). If you discard that change, the secret keeps its new version (Google already holds it), and the bound workloads keep the version they run with until the secret's next change, such as setting a new value.
  - **Nothing uses it yet** (no bound workloads, or only names of services and jobs that are not set up yet): the value is the only thing that changes in Google Cloud, so no change follows it and nothing waits for approval. The secret page shows the new version at once. A service or job you bind or create later gets this version when its change is applied. **Activity** records the new version number, never the value.
  - The new value is written before any change is reviewed: Secret Manager has no draft versions. So when the environment is Protected, or reviews changes to resources, Soldeck asks you to confirm first and says so. A service or job that reads the latest version gets the new value at its next start.
  - While the environment is locked by another change, setting or rotating a managed secret waits until that change finishes.
  - When Google refuses the new version, Soldeck shows Google's reason and changes nothing: for example that your account lacks `secretmanager.versions.add`, that the Secret Manager API is turned off in the project (turn it on in the project's **APIs** tab, then try again), or that the project's Secret Manager write quota is used up (wait a minute and try again). Every check that can refuse the request runs before the value is sent to Google, so a refused request leaves no new version behind. If Google does not answer at all, Soldeck says it cannot tell whether the value was written: setting the value again is safe.
- **External Secret**: Soldeck runs an operation to add a new version in Secret Manager. Earlier versions stay in place, and Soldeck does not change any workload configuration.

## How Secrets reach Services and Jobs

Soldeck binds a managed secret to each selected service or job in two ways:

- **Permission**: OpenTofu grants each bound workload's runtime service account the `roles/secretmanager.secretAccessor` role on that secret. Other services and jobs in the environment do not receive access.
- **Environment variable**: once the secret has a value, Soldeck mounts the recorded version into each bound service or job as an environment variable. A secret with no value yet is not injected until you set a value and apply the change.

Soldeck derives the environment variable name from the secret name by replacing hyphens (`-`) with underscores (`_`) and converting to upper case (for example `stripe-key` becomes `STRIPE_KEY`). If that upper-case name would clash with a reserved Cloud Run or Soldeck name, Soldeck adds the prefix `SOLDECK_SECRET_`:

| Secret name pattern | Example secret | Environment variable injected |
| --- | --- | --- |
| Standard name | `stripe-key` | `STRIPE_KEY` |
| `PORT`, `K_SERVICE`, `K_REVISION`, `K_CONFIGURATION` or `SOLDECK_EXTERNAL_DATABASES` | `port` | `SOLDECK_SECRET_PORT` |
| Starts with `CLOUD_RUN_` | `cloud-run-token` | `SOLDECK_SECRET_CLOUD_RUN_TOKEN` |
| Starts with `SOLDECK_SECRET_` | `soldeck-secret-key` | `SOLDECK_SECRET_SOLDECK_SECRET_KEY` |

A new secret cannot have a name whose variable is one Cloud Run or Soldeck sets, the same rule as for plain variables: `PORT`, or a name starting with `K_`, `CLOUD_RUN_`, `SOLDECK_` or `X_GOOGLE_` after the change to upper case. For example `k-config` (`K_CONFIG`) and `x-google-key` (`X_GOOGLE_KEY`) are refused when you create the secret; Cloud Run refuses variables starting with `X_GOOGLE_`, from a secret or not. A blueprint refuses a prefix that would give its secret such a name. A secret created before this rule keeps its name and its variable; the escaped rows of the table above apply only to such secrets.

### Choosing the variable name

Many apps expect a secret under a fixed name, such as `N8N_ENCRYPTION_KEY` or `DATABASE_URL`. You can choose the variable name for each bound service or job: open **Edit configuration** on the secret and fill in **Variable name on** that workload. Each workload can have its own name; a workload whose field is empty gets the default from the table above.

- The name follows the same rule as a plain variable: letters, numbers and underscores, not starting with a number, and not `PORT` or a name starting with `K_`, `CLOUD_RUN_`, `SOLDECK_` or `X_GOOGLE_`.
- You can only choose a name for a workload the secret is bound to. Unbinding a workload also drops its chosen name.
- Changing a name is an ordinary change. The preview shows the variable before and after (for example `DB_PASSWORD → DB_PASS (from the Secret db-password)`), and an environment that reviews its changes holds it for you. Once applied, the service or job gets a new revision that reads the secret under the new name only.
- A secret saved before variable names could be chosen keeps exactly the variable it had. Nothing changes until you choose a name.
- Through the API, send `variables` with the secret: an object of workload name to variable name, for example `{"name": "shop-key", "boundWorkloads": ["web"], "variables": {"web": "APP_KEY"}}`. A request without `variables` keeps the names already chosen for the workloads that stay bound; `{}` sets every workload back to the default.

The secret page, its row on the **Resources** tab and the secret's **Overview** show the name each workload reads. When the workloads read it under different names, the **Overview** lists each one.

A plain environment variable of a managed service or job cannot use the same name as a bound secret's injected variable. Soldeck refuses it whichever you save second: a variable named like a secret already bound to the workload, or binding a secret to a service or job that already has a plain variable of that name. Rename the variable or unbind the secret (see [Services](services.md) and [Jobs and schedules](jobs-and-schedules.md)). Two secrets bound to the same service or job cannot give it the same variable name either. These checks use the chosen name where there is one. A secret that was already bound keeps its binding when you save it again, for example to set a new value.

## What the Secret page shows

![A secret page: name, environment variable, versions and the connected services. The value is never shown](images/secret.png)

Click any secret to open its detail page. The header shows **Set value** or **Rotate**, a link to Secret Manager in the Google Cloud Console, refresh controls and a menu. The menu holds **Edit configuration** and **Delete secret…** for managed secrets, or **Delete secret…** alone for external secrets.

The secret page has three tabs: **Overview**, **Versions** and **Settings**. Secrets do not have a Logs & Metrics tab; recent changes recorded by Google Cloud appear under **Versions**.

- **Overview**: shows **Name**, **Environment** (for managed secrets), and **Environment variable**, the name a managed secret is injected under (**Differs per workload** when its bound workloads read it under different names; the line under the bound workloads then names each one). An external secret shows the same kind of name, but Soldeck does not inject external secrets into anything. It also shows **Current version** and **Version in use** (for managed secrets) or **Latest version** (for external secrets), plus the list of bound services and jobs.
- **Versions**: lists Secret Manager versions newest first with creation time and status (never values), followed by **Recent changes in GCP**.
- **Settings**: for a managed secret, holds **Edit configuration** (to change **Bound workloads** and the variable name on each) and **Delete secret**. For an external secret, holds **Delete secret from Google Cloud**.

## Editing and deleting a Secret

- **Editing a Managed Secret**: click **Edit configuration** on the **Settings** tab or in the header menu to add or remove **Bound workloads** or change the variable name on each. Soldeck previews and applies the IAM and workload changes. External secrets cannot be edited in Soldeck beyond adding a new version with **Rotate**.
- **Deleting a Managed Secret**: requires `secretmanager.secrets.delete`. Open **Settings** and click **Delete secret…**, or choose **Delete secret…** in the page's menu or the secret's row menu on the **Resources** tab. Soldeck previews the removal and, once applied, destroys the Secret Manager secret and every version of it.
- **Deleting an External Secret**: requires `secretmanager.secrets.delete`. Use **Delete secret…** on **Settings**, in the secret page's menu, or in its row menu (on an environment's **Resources** tab when the secret is linked to that environment, otherwise under **Map → Not in any environment**), type the exact secret name and confirm. Soldeck deletes the Secret Manager secret and its versions directly in Google Cloud (see [Existing resources](existing-resources.md)).
