# Check what your project costs

This page helps you see about what a resource costs before you create it, scan a project for billable resources, and read your actual spend from Google.

> **In short**
> - Forms, the blueprint launch and every change preview show an approximate monthly cost, from Google's list prices bundled with Soldeck and dated.
> - A change that adds more than $100 a month, or lets a database's storage grow with no limit, asks "Are you sure?" first. Change the amount in **Settings → Expensive changes**.
> - **Run cost scan** on **Cost & Billing** prices what the project holds. It spots billable items; it does not forecast your invoice.
> - For actual spend, turn on Cloud Billing export to BigQuery in Google Cloud and point Soldeck at the table.
> - Soldeck reads billing data only. It sets no budgets or spending limits.

## Approximate cost before you create something

The forms for a database, a service and a deploy from an image, the blueprint launch form, and every change preview show about what a month costs, in US dollars, for the project's region:

| Resource | What the estimate counts |
|---|---|
| Cloud SQL database | Machine size, storage, Regional HA (about twice zonal), and each read replica in its own region. With automatic storage increases, also the growth limit and what the disk costs at that size, or that it has no limit. Point-in-time recovery adds no fixed charge, and the estimate says so. |
| Cloud Run service | Each minimum instance above 0, kept warm all month at Google's idle price. With **CPU always allocated**, each minimum instance is kept running all month at Google's instance-based price instead (for 1 vCPU and 2Gi: about $58 a month in Tier 1 regions, about $69 in Tier 2). With 0 minimum instances: "charged by use". |
| Job with a schedule | The Cloud Scheduler job, $0.10 a month (the first 3 in a billing account are free). |
| Secret with a value | About $0.06 a month per version (the first 6 are free). |
| Bucket, job without a schedule | "charged by use". |

When you edit something, the form shows the cost now and after. The change preview lists each resource whose fixed charge changes, before and after, the environment's total before and after, and every database whose storage grows without a limit.

## Asking before an expensive change

When one change adds more than a set amount to the estimated fixed charges, Soldeck asks "Are you sure?" before it records the change. The question shows each resource that costs more, before and after, how much the change adds a month, and the amount it compares with. Nothing is sent to Google until you confirm.

- The amount is $100 a month unless you change it in **Settings → Expensive changes** (one setting for the install). At $100, a micro or small database, a few warm instances, jobs, secrets and buckets are not asked about; a medium database, a Regional (HA) database or many warm instances are. Set 0 to be asked about every change that adds a fixed charge.
- The amount is per change. Several smaller changes are not added up, and raising the amount is not asked about.
- A change that lets a database's storage grow with no limit is always asked about, because Cloud SQL storage never shrinks: a new database with a growth limit of 0, removing a limit, or a clone with no limit.
- It asks in every environment, also one that does not review changes, and on every path: the forms, a deploy that creates a service, a blueprint launch, a database clone and a bare API request.
- It compares with what is in Google Cloud now. A change that lowers the cost is never asked about.
- A resource with a fixed charge but no price (a region missing from the table) is asked about too: "Soldeck has no price for this region, so it can't estimate the cost." Check Google's pricing calculator. A change that leaves its size as it is does not ask again.
- The answer, and any change of the amount, is recorded in **Activity**.

For API clients this is the `high_cost` warning: HTTP `409` with code `confirmation_required`. Send the request again with `"confirmOverrides": ["high_cost"]`. Read or change the amount with `GET` and `PATCH /api/install/settings` and `{ "costConfirmationUsd": 100 }` (a whole number from 0 to 100,000).

## Run a cost scan

![The result of a cost scan: the monthly total and one line per resource](images/cost.png)

Choose **Run cost scan** to scan the project for billable resources, estimate monthly spend, and flag anything Soldeck does not track or that was changed outside Soldeck.

The result shows four figures:

- **Estimated monthly**: the total of fixed monthly charges, in US dollars. What you use is charged on top ("Fixed charges. Use is extra.").
- **Billable**: how many resources count towards the total.
- **Untracked or changed**: resources Soldeck does not track, or that differ from what Soldeck recorded.
- **Last scan**: when the scan ran.

**Earlier reports** keeps the previous scans.

### How the scan estimate is worked out

The scan uses the same price table as the forms, for the region each resource is in. It counts the fixed charges only. It ignores usage, traffic and discounts.

| Resource | What is counted, per month |
|---|---|
| Database | Its machine (from the tier Google reports: `db-f1-micro`, `db-g1-small`, `db-custom-…`, `db-n1-standard-…`, `db-n1-highmem-…`, `db-perf-optimized-N-…`), at Regional HA rates when it has a standby, and its disk at its current size. A stopped database is counted as if it ran. |
| Service with minimum instances | The minimum instances kept warm while idle, for their CPU and memory (with CPU always allocated: kept running, at the instance-based price) |
| Service without minimum instances, job, bucket | No amount: shown as **Pay per use**, with what it is charged by: "$0 while idle" (service), "$0 while not running" (job), "By storage and traffic" (bucket), "By storage" (images and files) |

An Enterprise Plus database of the N2 series (`db-perf-optimized-N-…`) is priced at its own Enterprise Plus rates. A machine type Soldeck has no list price for (such as the Enterprise Plus C4, C4A and C4D series), or a database or service in a region it has no prices for, shows **No estimate** and a note that says why. A multi-region bucket is charged by use and has no amount either.

A secret and a suspended resource do not count as billable. Use the estimate to spot billable items that exist, such as a database you forgot. Do not use it as a forecast of your invoice.

Tearing down an environment also runs a cost scan afterwards and reports anything billable that is left.

## Read your actual spend

At the top of **Cost & Billing**, **Google billing report** and **Google budgets** open Google's own pages for the project's billing account in a new tab (Google's billing home while Soldeck does not know the account). When no budget applies to the project, the page adds: "No budget alert is set. Google can email you when spending passes an amount."

The **Billing export** section shows the project's billing link, the budgets that apply to it, and, once set up, your actual charges.

### Billing connection

**Billing connection** shows whether billing is on for the project: **Billing enabled**, **Billing disabled**, **Unlinked**, or **Unavailable**. It also shows the linked billing account, or "None linked". Soldeck links a billing account only when it creates a project. To change the link later, use the Google Cloud console.

### Configured budgets

**Configured budgets** lists the Cloud Billing budgets that apply to this project. If there are none, you see "No Cloud Billing budgets apply to this project." Soldeck shows budgets, and does not create or change them.

### Set up the billing export

Google can write every charge to a BigQuery table (Cloud Billing export), and Soldeck can read that table.

1. Turn the export on in the Google Cloud console.
2. Under **BigQuery billing export table**, enter the **Billing export project ID** (the project that holds the dataset), the **BigQuery dataset ID** and the **Export table name**.
3. Choose **Save export config**. No query runs yet.
4. Choose **Refresh actual costs** to read the data.

**Actual spend (BigQuery Billing Export)** then shows:

- **MTD net spend**, with the invoice month in brackets: your month-to-date spend for this invoice month so far, after credits.
- **Previous invoice month total**, with that month in brackets.
- **Latest export timestamp**: how fresh the data is.
- A table per day for the last 30 days (dates in UTC) with gross, credits and net.
- The top 10 services and the top 10 SKUs (the individual billable items Google charges for).

Things to keep in mind:

- The export lags. The tab says: "Billing exports update throughout the day and commonly lag usage by hours. Credits and adjustments can change totals after month-end."
- An empty result is not proof of a zero bill: "This does not guarantee a zero bill if export data is still lagging."
- Each query is capped at 1 GiB of data billed and stops after 35 seconds.
- Soldeck reads the billing link and the budgets again after 15 minutes. A manual refresh is accepted once every 5 minutes.
- A pill reading **May be out of date** marks data that could not be refreshed.

## Google's free trial

Soldeck cannot tell whether a project's billing account is a Google Cloud free trial or a paid account. If you are on Google's free trial:

- The trial ends after 90 days or when the $300 credit is used, whichever comes first. Google does not charge you automatically when it ends.
- Unless you upgrade to a paid billing account before it ends, Google closes the trial billing account, disables billing on the project and stops all resources created during the trial.
- Your account then enters a 30-day grace period: if you upgrade to a paid billing account within those 30 days, you might be able to recover your stopped resources and data. After 30 days without upgrading, Google permanently deletes them.
- Upgrading before the trial ends keeps your resources running without interruption, and any unused credit stays available until 90 days after you signed up.

See [Google's free trial documentation](https://docs.cloud.google.com/free/docs/free-cloud-features) for the current terms and how to upgrade to a paid billing account.

## Reference

### Two views, two sources

| View | Where the numbers come from | How exact |
|---|---|---|
| **Estimated monthly cost** | A scan of the resources in the project, priced from Google's list prices bundled with Soldeck | Approximate. Fixed charges only, no usage. |
| **Billing export** | Cloud Billing, your budgets, and a BigQuery table that Google fills with your charges | Google's own figures, hours behind |

Neither view changes anything in Google Cloud. Soldeck reads billing data and never changes it.

### Where the prices come from

The figures come from a price table inside Soldeck (`packages/core/src/gcp-prices.ts`), copied from Google's public pricing pages on the date shown under each estimate. They are list prices: no discounts, no committed use, no free allowances, no taxes. They leave out what you pay by use: requests, CPU and memory while handling them, network traffic, backups, and bucket storage. For a region Soldeck has no prices for, it says so and shows no figure. Check a plan with [Google's pricing calculator](https://cloud.google.com/products/calculator). Why a bundled table: [ADR 0011](adr/0011-approximate-prices-from-a-bundled-table.md).

### Image storage

| Repository | Cost |
|---|---|
| `soldeck` (images built from GitHub) | Artifact Registry storage. [Image cleanup](image-cleanup.md) deletes old images and old revisions with no traffic, so it does not grow without end. Follows the project's scanning setting. |
| `soldeck-ghcr`, `soldeck-quay` (ghcr.io and quay.io images) | About $0.10 per GB a month; the first 0.5 GB a month per billing account is free. Copies cached more than 30 days ago are deleted, except the 3 most recent of each image. Created with vulnerability scanning off, so no scanning charge (Artifact Analysis charges about $0.26 per image it scans when the Container Scanning API is on). |

## What your account needs

| To see | APIs that must be on | Access your account needs |
|---|---|---|
| The billing link | Cloud Billing | Browser on the project |
| Budgets | Billing Budgets (in the project you look at), Cloud Resource Manager | Billing Account Viewer on the billing account, Browser on the project, and `serviceusage.services.use` on the project (Owner, Editor and Service Usage Consumer have it) |
| Actual spend | BigQuery | BigQuery Job User on the export project, and BigQuery Data Viewer on the dataset |

Budgets belong to the billing account, but Google counts every budgets request against a project of your choosing. Soldeck names the project you are looking at, so the Billing Budgets API must be on in that project. If it is off, the page says "The billingbudgets.googleapis.com API is turned off in `<project>`" and offers to turn it on. If your account may not use that project for this, the page says so and names the role to ask for. It never tells you to turn on an API in a project that is not yours.

The **Billing** capability on the **Access & setup** tab (see [Access](access.md)) shows **Full** when your account holds `billing.resourceCosts.get`, and **None** when it does not. Turn APIs on in the [APIs](apis.md) tab.

## What can go wrong

| Symptom | Fix |
|---|---|
| "The billingbudgets.googleapis.com API is turned off in `<project>`" | Turn it on when offered, or in [APIs](apis.md). |
| The page says your account may not use the project for budgets | Ask for the role it names. |
| **May be out of date** | The data could not be refreshed. Try **Refresh actual costs** again (once every 5 minutes). |
| A row shows **No estimate** | Soldeck has no list price for that machine type or region. |
| Actual spend looks empty | The export lags by hours; an empty result is not proof of a zero bill. |

More: [Google Cloud refused or was busy](fix-changes.md#google-cloud-refused-or-was-busy).

## What Soldeck does not tell you

- The price shown before you create something is approximate: list prices of the date shown, for the fixed charges only.
- The scan's estimate counts fixed charges only, from the list prices of the date shown. It does not include your usage.
- Soldeck sets no budgets and no spending limits, and it stops nothing when a budget is passed.
- A new service starts with a minimum of 0 instances. A database has no such setting: Cloud SQL charges while the instance runs.

See [Known limits](known-limits.md) for the full list.

## Related pages

- [Databases](databases.md): the main fixed cost.
- [Image cleanup](image-cleanup.md): storage of old images.
- [Settings](settings.md): the expensive-change amount.
- [Known limits](known-limits.md#cost): cost limits.
