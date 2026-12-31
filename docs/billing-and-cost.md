# Check what your project costs

This page helps you see about what a resource costs before you create it, scan a project for billable resources, and find your actual spend in Google's billing report.

> **In short**
> - Forms, the blueprint launch and every change preview show an approximate monthly cost, from Google's list prices bundled with Soldeck and dated.
> - A change that adds more than $100 a month, or lets a database's storage grow with no limit, asks "Are you sure?" first. Change the amount in **Soldeck settings → Expensive changes**.
> - **Run cost scan** on **Cost & Billing** prices what the project holds. It spots billable items; it does not forecast your invoice.
> - Soldeck shows estimates. Your actual spend is in Google's billing report, linked from **Cost & Billing**.
> - You can create, edit and delete monthly budget alerts for this project from **Cost & Billing**. A budget alert emails you; it never caps or stops spending.

## Approximate cost before you create something

The forms for a database, a service and a deploy from an image, the blueprint launch form, and every change preview show about what a month costs, in US dollars, for the project's region:

| Resource | What the estimate counts |
|---|---|
| Cloud SQL database | Machine size, storage, Regional HA (about twice zonal), and each read replica in its own region. With automatic storage increases, also the growth limit and what the disk costs at that size, or that it has no limit. Point-in-time recovery adds no fixed charge, and the estimate says so. |
| Cloud Run service | Each minimum instance above 0, kept warm all month at Google's idle price. With **CPU always allocated**, each minimum instance is kept running all month at Google's instance-based price instead (for 1 vCPU and 2Gi: about $58 a month in Tier 1 regions, about $69 in Tier 2). With 0 minimum instances: "charged by use". When a service has domains on the environment's load balancer, the load balancer's fixed charge (about $18 a month covers the project's first 5 forwarding rules; Soldeck uses 2 per environment with domains, so up to 2 environments share that $18, a 3rd adds 1 extra rule at about $7 a month, and each further environment adds 2 rules at about $15 a month) is counted once. When a service has domain firewall rules, Soldeck adds its Cloud Armor security policy (about $5 a month) and each rule (about $1 a month, including the default rule and any rate-limit catch-all rule); requests checked are charged by use (about $0.75 per million, no free allowance). Caching on its domains (Cloud CDN) adds no fixed monthly charge and is charged by use (about $0.08 per GB served from the cache, $0.01 per GB copied into it, and $0.0075 per 10,000 cache lookups). When an environment has an Internal service with callers, Soldeck creates one private Cloud DNS zone for `run.app` (about $0.20 a month). |
| Job with a schedule | The Cloud Scheduler job, $0.10 a month (the first 3 in a billing account are free). |
| Secret with a value | About $0.06 a month per version (the first 6 are free). |
| Bucket, job without a schedule | "charged by use". |
| Pub/Sub topic | "charged by use" (first 10 GB of message data a month free per billing account, then about $40 per TB). |
| Alert or uptime check | Alerts are free today. An uptime check runs about 130,000 times a month (1 million runs a month free per project, about 7 checks, then $0.30 per 1,000 runs); from September 2027 at the earliest Google plans to charge $0.35 a month for each non-uptime alert. See [Google Cloud Monitoring pricing](https://cloud.google.com/stackdriver/pricing) and [Alerts and uptime checks](alerts.md). |

When you edit something, the form shows the cost now and after. The change preview lists each resource whose fixed charge changes, before and after, the environment's total before and after, and every database whose storage grows without a limit.

## Asking before an expensive change

When one change adds more than a set amount to the estimated fixed charges, Soldeck asks "Are you sure?" before it records the change. The question shows each resource that costs more, before and after, how much the change adds a month, and the amount it compares with. Nothing is sent to Google until you confirm.

- The amount is $100 a month unless you change it in **Soldeck settings → Expensive changes** (one setting for the install). At $100, a micro or small database, a few warm instances, jobs, secrets and buckets are not asked about; a medium, large or xlarge database, a Regional (HA) database or many warm instances are. Set 0 to be asked about every change that adds a fixed charge.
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

The scan counts fixed monthly charges for **databases** and **services with always-on minimum instances** only. It does not count load balancers, firewall rules or DNS zones (those appear in the forms and change previews instead).

The result shows four figures:

- **Estimated monthly**: the total of fixed monthly charges counted by the scan (databases and always-on minimum instances), in US dollars. What you use, and resources the scan does not price (load balancers, firewall rules, DNS), are extra ("Fixed charges. Use is extra.").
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

## See your actual spend

Soldeck shows estimates. Your actual spend is in Google's billing report.

At the top of **Cost & Billing**, **Google billing report** and **Google budgets** open Google's own pages for the project's billing account in a new tab (Google's billing home while Soldeck does not know the account). When no budget applies to the project, the page adds a note pointing to **New budget alert** under **Configured budgets** below.

The **Billing account and budgets** section shows the project's billing link and the budgets that apply to it.

### Billing connection

**Billing connection** shows whether billing is on for the project: **Billing enabled**, **Billing disabled**, **Unlinked**, or **Unavailable**. It also shows the linked billing account, or "None linked". Soldeck links a billing account only when it creates a project. To change the link later, use the Google Cloud console.

### Configured budgets

**Configured budgets** lists the Cloud Billing budgets that apply to this project and lets you set, change and delete monthly budget alerts for it.

- **Create a budget alert:** click **New budget alert**. Choose an optional name (the default is `<project> monthly budget`), a monthly amount in the billing account's currency, and 1 to 5 alert levels as whole percents from 1% to 500% on **Actual spend** or **Forecast spend** (default: 50%, 90% and 100% of actual spend). You can have up to 5 budget alerts for this project.
- **Who gets the emails:** Google emails the billing account's administrators and users when spend reaches each level. Tick **Also email the project's owners** to notify the project's owners as well. This is chosen when you create the budget alert: Google does not let it be changed afterwards, so to change it, delete the budget alert and create it again.
- **Alerts do not cap spending:** a budget alert only sends emails. Google never stops resources or caps charges when a budget is passed, and figures in Google's billing can lag by a day or so.
- **Edit or delete:** click **Edit** or **Delete** on a budget in the list. Soldeck edits only monthly budgets with a set amount that cover this project alone with no extra filters, and deletes budgets that cover this project alone. Budgets that cover multiple projects, the whole billing account, custom periods, last-period spend or extra filters keep their buttons disabled with a reason and are changed in Google Cloud through **Budgets Console**.

Things to keep in mind:

- Soldeck reads the billing link and the budgets again after 15 minutes, and reads them again straight after you create, edit or delete a budget alert. **Refresh billing** reads them at once, and is accepted once every 5 minutes.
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
| **Google billing report** (linked) | Google's own record of your charges | Google's own figures, hours behind |

Neither view changes anything in Google Cloud. Only creating, editing or deleting a budget alert writes to Google's Cloud Billing Budgets API.

### Where the prices come from

The figures come from a price table inside Soldeck (`packages/core/src/gcp-prices.ts`), copied from Google's public pricing pages on the date shown under each estimate. They are list prices: no discounts, no committed use, no free allowances, no taxes. They leave out what you pay by use: requests, CPU and memory while handling them, network traffic, backups, and bucket storage. For a region Soldeck has no prices for, it says so and shows no figure. Check a plan with [Google's pricing calculator](https://cloud.google.com/products/calculator). Why a bundled table: [ADR 0011](adr/0011-approximate-prices-from-a-bundled-table.md).

### Image storage

| Repository | Cost |
|---|---|
| `soldeck` (images built from GitHub) | Artifact Registry storage. [Image cleanup](image-cleanup.md) deletes old images and old revisions with no traffic, so it does not grow without end. Follows the project's scanning setting. |
| `soldeck-ghcr`, `soldeck-quay` (ghcr.io and quay.io images) | About $0.10 per GB a month; the first 0.5 GB a month per billing account is free. Copies cached more than 30 days ago are deleted, except the 3 most recent of each image. Created with vulnerability scanning off, so no scanning charge (Artifact Analysis charges about $0.26 per image it scans when the Container Scanning API is on). |

## What your account needs

| To do | APIs that must be on | Access your account needs |
|---|---|---|
| See the billing link | Cloud Billing | Browser on the project |
| See budgets | Billing Budgets (in the project you look at), Cloud Resource Manager | Billing Account Viewer on the billing account, Browser on the project, and `serviceusage.services.use` on the project (Owner, Editor and Service Usage Consumer have it) |
| Create, edit or delete budget alerts | Billing Budgets (in the project you look at), Cloud Resource Manager | Billing Account Costs Manager (`roles/billing.costsManager`) on the billing account, Browser on the project, and `serviceusage.services.use` on the project |

Budgets belong to the billing account, but Google counts every budgets request against a project of your choosing. Soldeck names the project you are looking at, so the Billing Budgets API must be on in that project. If it is off, the page says "The billingbudgets.googleapis.com API is turned off in `<project>`" and offers to turn it on. If your account may not use that project for this, the page says so and names the role to ask for. It never tells you to turn on an API in a project that is not yours.

The **Billing** capability on the **Access & setup** tab (see [Access](access.md)) shows **Full** when your account holds `billing.resourceCosts.get`, and **None** when it does not. Turn APIs on in the [APIs](apis.md) tab.

## What can go wrong

| Symptom | Fix |
|---|---|
| "The billingbudgets.googleapis.com API is turned off in `<project>`" | Turn it on when offered, or in [APIs](apis.md). |
| The page says your account may not use the project for budgets | Ask for the role it names. |
| **New budget alert**, **Edit** or **Delete** is disabled saying your account needs Billing Account Costs Manager | Ask a billing account administrator for the Billing Account Costs Manager role (`roles/billing.costsManager`) on this project's billing account. |
| "This budget changed in Google Cloud. Refresh and try again." | Someone changed the budget in Google Cloud since Soldeck read it. Click **Refresh billing** and try again. |
| **May be out of date** | The data could not be refreshed. Try **Refresh billing** again (once every 5 minutes). |
| A row shows **No estimate** | Soldeck has no list price for that machine type or region. |

More: [Google Cloud refused or was busy](fix-changes.md#google-cloud-refused-or-was-busy).

## What Soldeck does not tell you

- The price shown before you create something is approximate: list prices of the date shown, for the fixed charges only.
- The scan's estimate counts fixed charges only, from the list prices of the date shown. It does not include your usage.
- Budget alerts only send emails. Soldeck sets no spending limits, and Google stops nothing when a budget is passed.
- A new service starts with a minimum of 0 instances. A database has no such setting: Cloud SQL charges while the instance runs.

See [Known limits](known-limits.md) for the full list.

## Related pages

- [Databases](databases.md): the main fixed cost.
- [Image cleanup](image-cleanup.md): storage of old images.
- [Settings](settings.md): the expensive-change amount.
- [Known limits](known-limits.md#cost): cost limits.
