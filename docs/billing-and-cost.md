# Billing and cost

This page covers the approximate cost Soldeck shows before you create or change something, and the **Cost & Billing** tab of a project. The tab has two separate views: an approximate estimate that Soldeck works out by scanning the project, and your actual spend as Google reports it through a billing export. It also explains what Soldeck does not tell you about cost.

## In short

- Soldeck offers two read-only views: an approximate monthly estimate from a project scan, and actual spend read from a BigQuery billing export.
- The scan prices what it finds from the same bundled list prices as the forms. It helps you spot billable items; it does not forecast your invoice.
- To see actual spend, you enable Cloud Billing export to BigQuery in Google Cloud and point Soldeck at the table.
- Before you create or change something, the forms, the blueprint launch and the change preview show an approximate monthly cost from Google's list prices, bundled with Soldeck and dated.
- A change that adds more than $100 a month to that estimate, or lets a database's storage grow with no limit, asks "Are you sure?" first. You can change the amount in **Settings**.
- Soldeck does not set budgets or spending limits.
- Old deployment images, and old revisions with no traffic, are deleted by image cleanup, so Artifact Registry storage does not grow without end. Rollback then reaches only the newest ready revisions. See [Services](services.md#image-cleanup).
- ghcr.io and quay.io images are pulled through a remote repository in your project (`soldeck-ghcr`, `soldeck-quay`). It stores copies at Artifact Registry's storage price, about $0.10 per GB a month, and the first 0.5 GB a month of each billing account is free. Copies cached more than 30 days ago are deleted, except the 3 most recent of each image. Soldeck creates it with vulnerability scanning off, so it adds no scanning charge (Artifact Analysis charges about $0.26 for each image it scans when the Container Scanning API is on). Soldeck's own image repository `soldeck`, which holds images it builds from GitHub, follows the project's scanning setting.

## Approximate cost before you create something

The forms for a database, a service and a deploy from an image, the blueprint launch form, and the preview of every change show about what a month costs, in US dollars, for the project's region:

- **Cloud SQL database**: the machine size, the storage, Regional HA (about twice the price of zonal), and each read replica in its own region. With automatic storage increases, also the growth limit and what the disk costs at that size, or that it has no limit. Point-in-time recovery adds no fixed charge: Google keeps its logs at no extra cost, and the estimate says so when it is on.
- **Cloud Run service**: each minimum instance above 0, kept warm all month at Google's idle price. A service with 0 minimum instances says "charged by use".
- **Job with a schedule**: the Cloud Scheduler job, $0.10 a month (the first 3 in a billing account are free). **Secret** with a stored value: about $0.06 a month per version (the first 6 are free). **Bucket** and a job without a schedule: "charged by use".

When you edit something, the form shows the cost now and after the change. The change preview lists each resource whose fixed charge the change makes different, before and after, the total of the environment before and after, and every database whose storage grows without a limit.

## Asking before an expensive change

When a change adds more than a set amount to the estimated fixed charges, Soldeck asks "Are you sure?" before it records the change. The question shows the estimate of each resource that costs more, before and after, how much the change adds a month, and the amount it compares with. Nothing is sent to Google Cloud until you confirm.

- The amount is $100 a month unless you change it in **Settings → Expensive changes**. It is one setting for the whole install. At $100, a micro or small database, a few warm service instances, jobs, secrets and buckets are not asked about. A medium database, a Regional (HA) database or many warm instances are. Set 0 to be asked about every change that adds a fixed charge.
- The amount is what one change adds. Several changes that each add less are not asked about, even when together they add more; and raising the amount in **Settings** is not asked about.
- A change that lets a database's storage grow with no limit is always asked about, because Cloud SQL storage can never be made smaller. This covers a new database with a growth limit of 0, removing the limit of an existing one, and a clone with no limit.
- Soldeck asks in every environment, also one that does not review its changes, where the change would otherwise apply as soon as its preview is ready. It asks on every path that adds cost: the forms, a deploy that creates a service, a blueprint launch, a database clone and a bare API request.
- The comparison is with what is in Google Cloud now (the last applied settings). A change that lowers the cost is never asked about.
- A resource with a fixed monthly charge that Soldeck has no price for (a region missing from its table, for example) is asked about too: "Soldeck has no price for this region, so it can't estimate the cost." Check Google's pricing calculator before you go on. A change that leaves such a resource's size as it is does not ask again.
- The answer is recorded with the change in **Activity**. Changing the amount is recorded in **Activity** too.

For API clients this is the `high_cost` warning: the server answers HTTP `409` with code `confirmation_required`. Send the same request again with `"confirmOverrides": ["high_cost"]`. Read or change the amount with `GET` and `PATCH /api/install/settings` and the body `{ "costConfirmationUsd": 100 }` (a whole number of US dollars from 0 to 100,000).

The figures come from a price table inside Soldeck (`packages/core/src/gcp-prices.ts`), copied from Google's public pricing pages on the date shown under each estimate. They are list prices: no discounts, no committed use, no free allowances, no taxes. They leave out what you pay by use: requests, CPU and memory while handling them, network traffic, backups, and storage a bucket uses. Prices differ by region. For a region Soldeck has no prices for, it says so and shows no figure. Check a plan with [Google's pricing calculator](https://cloud.google.com/products/calculator). Why a bundled table and not Google's price API: [the decision record](adr/0011-approximate-prices-from-a-bundled-table.md).

## Two views, two sources

| View | Where the numbers come from | How exact |
|---|---|---|
| **Estimated monthly cost** | A scan of the resources in the project, priced from Google's list prices bundled with Soldeck | Approximate. Fixed charges only, no usage. |
| **Billing export** | Cloud Billing, your budgets, and a BigQuery table that Google fills with your charges | Google's own figures, hours behind |

Neither view changes anything in Google Cloud. Soldeck reads billing data and never changes it.

## Estimated monthly cost

![The result of a cost scan: a total of about 85 dollars a month and one line per resource](images/cost.png)

Choose **Run cost scan** to scan the project for billable resources, estimate monthly spend, and flag anything Soldeck does not track or that was changed outside Soldeck.

The result shows four figures:

- **Estimated monthly**: the total, in US dollars, for billable resources only.
- **Billable**: how many resources count towards the total.
- **Untracked or changed**: resources Soldeck does not track, or that differ from what Soldeck recorded.
- **Last scan**: when the scan ran.

**Earlier reports** keeps the previous scans.

### How the estimate is worked out

The scan uses the same price table as the forms, for the region each resource is in. It counts the fixed charges only. It ignores usage, traffic and discounts.

| Resource | What is counted, per month |
|---|---|
| Database | Its machine (from the tier Google reports: `db-f1-micro`, `db-g1-small`, `db-custom-…`, `db-n1-standard-…`, `db-n1-highmem-…`, `db-perf-optimized-N-…`), at Regional HA rates when it has a standby, and its disk at its current size. A stopped database is counted as if it ran. |
| Service with minimum instances | The minimum instances kept warm while idle, for their CPU and memory |
| Service without minimum instances, job, bucket, secret | No amount: shown as **Billable**, charged by use |

An Enterprise Plus database of the N2 series (`db-perf-optimized-N-…`) is priced at its own Enterprise Plus rates. A machine type Soldeck has no list price for (such as the Enterprise Plus C4, C4A and C4D series), or a database or service in a region it has no prices for, shows **Billable** with no amount and a note that says why. A multi-region bucket is charged by use and has no amount either.

A secret and a suspended resource do not count as billable. Use the estimate to spot billable items that exist, such as a database you forgot. Do not use it as a forecast of your invoice.

Tearing down an environment also runs a cost scan afterwards and reports anything billable that is left.

## Billing export: your actual spend

The **Billing export** section shows the project's billing link, the budgets that apply to it, and, once set up, your actual charges.

### Billing connection

**Billing connection** shows whether billing is on for the project: **Billing enabled**, **Billing disabled**, **Unlinked**, or **Unavailable**. It also shows the linked billing account, or "None linked". Soldeck links a billing account only when it creates a project. To change the link later, use the Google Cloud console.

### Configured budgets

**Configured budgets** lists the Cloud Billing budgets that apply to this project. If there are none, you see "No Cloud Billing budgets apply to this project." Soldeck shows budgets, and does not create or change them.

### Actual spend

Google can write every charge to a BigQuery table (Cloud Billing export), and Soldeck can read that table. Turn the export on in the Google Cloud console, then tell Soldeck where the table is under **BigQuery billing export table**:

- **Billing export project ID**: the project that holds the dataset.
- **BigQuery dataset ID**
- **Export table name**

Choose **Save export config** to store the reference. No query runs at that point. Choose **Refresh actual costs** to read the data.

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

## What your account needs

| To see | APIs that must be on | Access your account needs |
|---|---|---|
| The billing link | Cloud Billing | Browser on the project |
| Budgets | Billing Budgets (in the project you look at), Cloud Resource Manager | Billing Account Viewer on the billing account, Browser on the project, and `serviceusage.services.use` on the project (Owner, Editor and Service Usage Consumer have it) |
| Actual spend | BigQuery | BigQuery Job User on the export project, and BigQuery Data Viewer on the dataset |

Budgets belong to the billing account, but Google counts every budgets request against a project of your choosing. Soldeck names the project you are looking at, so the Billing Budgets API must be on in that project. If it is off, the page says "The billingbudgets.googleapis.com API is turned off in `<project>`" and offers to turn it on. If your account may not use that project for this, the page says so and names the role to ask for. It never tells you to turn on an API in a project that is not yours.

The **Billing** capability on the **Access & setup** tab (see [Access](access.md)) shows **Full** when your account holds `billing.resourceCosts.get`, and **None** when it does not. Turn APIs on in the [APIs](apis.md) tab.

## What Soldeck does not tell you

- The price shown before you create something is approximate: list prices of the date shown, for the fixed charges only.
- The scan's estimate counts fixed charges only, from the list prices of the date shown. It does not include your usage.
- Soldeck sets no budgets and no spending limits, and it stops nothing when a budget is passed.
- A new service starts with a minimum of 0 instances. A database has no such setting: Cloud SQL charges while the instance runs.

See [Known limits](known-limits.md) for the full list.
