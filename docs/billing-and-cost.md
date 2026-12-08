# Billing and cost

This page covers the **Cost & Billing** tab of a project. It has two separate views: a rough estimate that Soldeck works out by scanning the project, and your actual spend as Google reports it through a billing export. It also explains what Soldeck does not tell you about cost.

## In short

- Soldeck offers two read-only views: a rough monthly estimate from a project scan, and actual spend read from a BigQuery billing export.
- The estimate uses a small fixed price table per resource to help you spot billable items, not to forecast your invoice.
- To see actual spend, you enable Cloud Billing export to BigQuery in Google Cloud and point Soldeck at the table.
- Soldeck does not show prices before you create resources, and it does not set budgets or spending limits.

## Two views, two sources

| View | Where the numbers come from | How exact |
|---|---|---|
| **Estimated monthly cost** | A scan of the resources in the project, priced from a small fixed table inside Soldeck | Rough. Not Google's prices. |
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

The estimate uses a fixed figure per resource. It ignores usage, traffic, storage size, region and discounts.

| Resource | Figure used, per month |
|---|---|
| Service | $12 |
| Job | $2 |
| Bucket | $2 |
| Secret | $0 |
| Database, tier name contains `f1-micro` | $10 |
| Database, tier name contains `g1-small` | $30 |
| Database, tier name contains `custom-1` | $45 |
| Database, tier name contains `custom-2` | $90 |
| Database, any other size | $50 |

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
| Budgets | Billing Budgets, Cloud Resource Manager | Billing Account Viewer on the billing account, and Browser on the project |
| Actual spend | BigQuery | BigQuery Job User on the export project, and BigQuery Data Viewer on the dataset |

The **Billing** capability on the **Access & setup** tab (see [Access](access.md)) shows **Full** when your account holds `billing.resourceCosts.get`, and **None** when it does not. Turn APIs on in the [APIs](apis.md) tab.

## What Soldeck does not tell you

- No price is shown before you create a service, a database, a bucket or a replica. Blueprints carry a note such as "Cloud SQL incurs charges while the instance runs", without a figure.
- The estimate is not based on Google's price list or on your usage.
- Soldeck sets no budgets and no spending limits, and it stops nothing when a budget is passed.
- A new service starts with a minimum of 0 instances. A database has no such setting: Cloud SQL charges while the instance runs.

See [Known limits](known-limits.md) for the full list.
