# Store and use secrets

This page helps you keep API keys, tokens and passwords in Secret Manager and hand them to your services and jobs.

> **In short**
> - Choose **New resource → Secret**, then **Set value**. A new secret starts empty.
> - Tick services or jobs under **Bound workloads**: each gets read access and receives the secret as an environment variable once it has a value.
> - Choose the variable name per workload, or keep the default (`stripe-key` becomes `STRIPE_KEY`).
> - Soldeck sends values straight to Secret Manager. It never stores, logs or shows them.
> - A new value is written at once (Secret Manager has no drafts), so in an environment that reviews changes Soldeck asks you first.

A **managed secret** is one Soldeck created. An **external secret** was found in the project and is labelled **Existing in GCP** (see [Existing resources](existing-resources.md)).

## Create a secret

1. Open an environment, go to **Resources** and choose **New resource → Secret** (needs `secretmanager.secrets.create`).
2. Enter a **Name**: up to 48 lower-case letters, numbers or hyphens, starting with a letter and ending with a letter or number (for example `stripe-key`). It cannot be changed later.
3. Optionally tick **Bound workloads**: managed services and jobs in the same environment that should get the secret.
4. Optionally fill in **Variable name on each bound workload** (see [Choosing the variable name](#choosing-the-variable-name)).
5. Save. Soldeck creates the secret with automatic replication and its own labels.
6. Set its first value (next section). Bound workloads cannot read it before that.

## Set or rotate a value

1. Open the secret and choose **Set value** (no value yet) or **Rotate** (it has one). Needs `secretmanager.versions.add`.
2. Enter the **New value**: 1 byte to 64 KiB, stored exactly as typed, spaces included. **Show value** / **Hide value** let you check it.
3. Choose **Set value** or **Rotate**. Earlier versions stay in Secret Manager.

What follows for a **managed secret**:

| Situation | What happens |
|---|---|
| A managed service or job uses it | Soldeck also prepares a change that gives bound workloads the new version number. Until it is applied, the page shows **Pending apply**. If you discard that change, the secret keeps its new version, and workloads keep the version they run until the secret's next change. |
| Nothing uses it yet | Only the value changes, so no change follows and nothing waits. The page shows the new version at once. A workload bound later gets this version. |
| The environment is Protected or reviews changes | Soldeck asks you to confirm first, because the value is written before any review. A workload that reads the latest version gets the new value at its next start. |
| Another change holds the environment | Setting the value waits until it finishes. |

Activity records the new version number, never the value. For an **external secret**, **Rotate** adds a version in Secret Manager and changes no workload.

## Choosing the variable name

Many apps expect a secret under a fixed name, such as `N8N_ENCRYPTION_KEY` or `DATABASE_URL`.

1. Open **Edit configuration** on the secret.
2. Fill in **Variable name on** each bound workload. An empty field gets the default (see [Reference](#default-variable-names)).
3. Save. The preview shows the variable before and after (for example `DB_PASSWORD → DB_PASS (from the Secret db-password)`); an environment that reviews changes holds it for you. Once applied, the workload gets a new revision that reads the secret under the new name only.

Rules:

- The name follows the plain variable rule: letters, numbers and underscores, not starting with a number, and not `PORT` or a name starting with `K_`, `CLOUD_RUN_`, `SOLDECK_` or `X_GOOGLE_`.
- You can only name a variable for a workload the secret is bound to. Unbinding drops its name.
- A secret saved before names could be chosen keeps exactly the variable it had.
- A plain variable cannot use the same name as a bound secret's variable, whichever you save second. Two secrets bound to the same workload cannot use the same name either. These checks use the chosen name where there is one.
- Through the API, send `variables` with the secret, for example `{"name": "shop-key", "boundWorkloads": ["web"], "variables": {"web": "APP_KEY"}}`. Without `variables`, names already chosen stay for workloads that stay bound; `{}` sets every workload back to the default.

The secret page, its **Resources** row and its **Overview** show the name each workload reads.

## Edit or delete a secret

- **Edit a managed secret**: **Edit configuration** on **Settings** or in the header menu. Change **Bound workloads** or variable names; Soldeck previews and applies the access and workload changes. A secret already bound keeps its binding when you save it again, for example to set a new value. External secrets can only get a new version with **Rotate**.
- **Delete a managed secret**: needs `secretmanager.secrets.delete`. Choose **Delete secret…** on **Settings**, in the page's menu or in its **Resources** row. Soldeck previews the removal and, once applied, deletes the secret and every version.
- **Delete an external secret**: needs `secretmanager.secrets.delete`. Choose **Delete secret…** on **Settings**, the page's menu or its row (on **Resources** when linked to an environment, otherwise under **Map → Not in any environment**), type the exact name and confirm. Soldeck deletes it and its versions directly.

## Reference

### How secrets reach services and jobs

- **Permission**: each bound workload's runtime service account gets `roles/secretmanager.secretAccessor` on that secret only.
- **Environment variable**: once the secret has a value, Soldeck mounts the recorded version into each bound workload as a variable. A secret with no value is not injected until you set one and apply the change.
- **When a bound service or job is deleted**: deleting a service or job also removes it from the secrets it was attached to (along with any custom variable name chosen for it), so a new service or job with the same name gets nothing until you attach it again.

### Default variable names

Soldeck takes the secret name, replaces `-` with `_` and converts to upper case. A new secret whose variable would be one Cloud Run or Soldeck sets is refused: `PORT`, or a name starting with `K_`, `CLOUD_RUN_`, `SOLDECK_` or `X_GOOGLE_` (for example `k-config` or `x-google-key`). A blueprint refuses a prefix that would give its secret such a name.

Secrets created before that rule keep their name and variable, with a `SOLDECK_SECRET_` prefix where the name clashed:

| Secret name pattern | Example secret | Variable |
|---|---|---|
| Standard name | `stripe-key` | `STRIPE_KEY` |
| `PORT`, `K_SERVICE`, `K_REVISION`, `K_CONFIGURATION` or `SOLDECK_EXTERNAL_DATABASES` (older secrets) | `port` | `SOLDECK_SECRET_PORT` |
| Starts with `CLOUD_RUN_` (older secrets) | `cloud-run-token` | `SOLDECK_SECRET_CLOUD_RUN_TOKEN` |
| Starts with `SOLDECK_SECRET_` (older secrets) | `soldeck-secret-key` | `SOLDECK_SECRET_SOLDECK_SECRET_KEY` |

### The secret page

![A secret page: name, environment variable, versions and the connected services. The value is never shown](images/secret.png)

The header has **Set value** or **Rotate**, a link to Secret Manager in the console, refresh controls and a menu (**Edit configuration** and **Delete secret…** for managed secrets; **Delete secret…** for external ones).

| Tab | What it holds |
|---|---|
| **Overview** | **Name**, **Environment** (managed), **Environment variable** (**Differs per workload** when workloads use different names; the line under the bound workloads names each), **Current version** and **Version in use** (managed) or **Latest version** (external), and the bound services and jobs. An external secret shows a variable name too, but Soldeck injects external secrets into nothing. |
| **Versions** | Versions newest first with creation time and status (never values), then **Recent changes in GCP**. |
| **Settings** | Managed: **Edit configuration** and **Delete secret**. External: **Delete secret from Google Cloud**. |

Secrets have no Logs & Metrics tab.

## What can go wrong

When Google refuses a new version, Soldeck shows Google's reason and changes nothing. Every check runs before the value is sent, so a refused request leaves no version behind.

| Symptom | Fix |
|---|---|
| Your account lacks `secretmanager.versions.add` | Ask for the permission, or use an account that has it. |
| The Secret Manager API is turned off | Turn it on in the project's **APIs** tab, then try again. |
| The Secret Manager write quota is used up | Wait a minute and try again. |
| Soldeck cannot tell whether the value was written (Google did not answer) | Set the value again; that is safe. |
| A variable name is refused | It is reserved, or a plain variable or another secret on that workload already uses it. Rename one or unbind the secret. |
| A secret is named but a workload does not see it | It has no value yet, or the change after **Set value** is not applied (**Pending apply**). |

More: [Google Cloud refused or was busy](fix-changes.md#google-cloud-refused-or-was-busy).

## How it works

Soldeck sends the value straight to Secret Manager. It never writes it to its own database, its logs or **Activity**, and never displays it back. See [Security](../SECURITY.md).

## Related pages

- [Services](services.md) and [Jobs and schedules](jobs-and-schedules.md): what you bind a secret to.
- [Blueprints](blueprints.md#the-database-setup): secrets a blueprint fills for you.
- [Billing and cost](billing-and-cost.md): what a stored version costs.
