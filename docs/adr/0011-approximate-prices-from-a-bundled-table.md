# Approximate Prices From a Bundled Table, and a Finite Storage Growth Limit

Before something billable is created or made bigger, Soldeck shows about what it costs a month, from a dated table of Google's list prices that ships with Soldeck. New databases get a storage growth limit by default (decided 2026-12-10).

Before this decision, the forms for a database or a service, the blueprint launch and the change preview showed no amount. In a Standard environment a change applies as soon as its preview is ready, so a Regional HA database with two read replicas could be created without the user ever seeing a figure. New databases also grew their disk without a limit, and Cloud SQL storage can never be made smaller.

## Decision

- **A bundled, dated price table.** `packages/core/src/gcp-prices.ts` holds Google's list prices in US dollars for every region in it: Cloud SQL Enterprise edition (shared-core `db-f1-micro`, vCPU and memory, SSD storage, each zonal and Regional HA, backups), Cloud Run idle minimum instances (request-based billing, which is how Soldeck creates services), Cloud Scheduler jobs and Secret Manager versions. The rows were read from Google's public pricing pages on the date in `GCP_PRICES_AS_OF`. `packages/core/src/cost-estimate.ts` turns a resource's settings into lines and a monthly total.
- **Only fixed charges get a number.** A database's instance and disk, a minimum instance kept warm, a schedule and a stored secret version are charged whether the resource is used or not. Everything else (requests, CPU and memory while handling them, network traffic, backups, bucket storage) is "charged by use". Every estimate says what it leaves out, that prices differ by region, the date of the prices, and links Google's pricing calculator.
- **Shown where the decision is made.** The resource form (database, service, job, secret, bucket) and the deploy-from-image form update the figure as the user chooses; an edit shows now and after. The blueprint preview response carries `cost` for the project's region, and the launch form shows each resource and the total. The worker adds the cost lines to every change preview: each resource whose fixed charge or storage growth the change makes different, before and after, the environment's total before and after, and each database that keeps growing without a limit. The fake OpenTofu adapter adds the same lines.
- **No figure for a region without prices.** A resource in such a region (or with a read replica in one) says so and is left out of the total, which is marked incomplete.
- **A test keeps the table complete.** `tests/cost-estimate.test.ts` fails when a region Soldeck offers (the region list of the project forms, and the custom-domain regions) has no prices, when a database size has no price in any priced region, and when a database size and the OpenTofu module's machine type disagree. A new region or size cannot ship without a price.
- **A finite storage growth limit for new databases.** When none is chosen, the limit is twice the chosen size and at least 100 GB (`defaultDiskGrowthLimitGb`). Twice leaves room for real growth; the 100 GB floor keeps small databases from reaching their limit in normal use. The disk then costs at most a known amount, which the form and the preview show. The limit can be changed, or set to 0 for no limit.
- **Existing databases keep what they have.** The default applies only where a new spec names no limit. An edit that names none keeps the stored one, and a database stored without one keeps none (`keptGrowthLimit` in `packages/db/src/managed-extras.ts`; the form loads such a database as "No limit"). Nothing changes in Google Cloud by itself. Each change preview names such a database, and the database page says so, until someone sets a limit. An edit that would make the disk larger than the kept limit is refused with the reason, instead of raising the limit silently. The OpenTofu module is unchanged: a missing limit still means none.

## Considered Options

- **Google's Cloud Billing Catalog API.** It is live, but it needs the Cloud Billing API turned on in a quota project, and its SKUs are named by description text per region and edition. Mapping them to Soldeck's sizes would be guessed from strings that Google changes, and a failed read would leave the form without a figure. Out of scope until it needs no new API and no new permission.
- **The pricing calculator.** It has no API.
- **One price for all regions.** Prices differ by up to about half between regions, so one figure would be wrong by more than the user's choices change it.
- **A per-region factor on one region's prices.** Google's regional differences are not one factor across products: Cloud Run has two price tiers, Cloud SQL several. The table has the real numbers.
- **Applying the default limit to existing databases.** That would change running databases on the next unrelated change, and Soldeck names what happens to existing resources instead of doing it silently.
- **A limit equal to the chosen size plus a margin.** A fixed margin is too small for large databases and too large for small ones; twice the size scales with them.

## Consequences

- The table goes stale. Refreshing it means reading the same pricing pages again, replacing the rows and the date, and running the cost tests. The date is shown with every estimate, so a stale table is visible.
- A database that reaches its limit stops growing, and a full disk can take it offline. The databases guide says so and tells the user to raise the limit before; the limit is visible on the form and the database page.
- The cost scan on the **Cost & Billing** tab uses the same table for what it finds: a database's machine and disk, and warm minimum instances. What is charged by use gets no amount.
- Tests: `tests/cost-estimate.test.ts`, `tests/cost-estimate-ui.test.tsx`, `tests/plan-cost-lines.test.ts`, `tests/database-growth-limit-db.test.ts`, `tests/blueprints-db.test.ts`, `tests/blueprints-ui.test.tsx`.
