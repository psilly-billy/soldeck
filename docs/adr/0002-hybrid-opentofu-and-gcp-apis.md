# Hybrid Execution Engine: OpenTofu for Infrastructure, GCP APIs for Operations

We will use OpenTofu (with per-Environment remote state) for structural provisioning, updates, and teardown of `Managed Resources`, and call GCP APIs directly for live discovery, status/log reads, and safe day-2 operational actions (rollbacks, backups, job triggers, secret rotations).

## Considered Options

- **Pure Direct GCP APIs (Custom Reconciler):** Rejected because building and maintaining our own dependency graph, drift detection, dry-run diffing, and partial-failure teardown logic duplicates what IaC engines already solve.
- **Pure IaC for Everything:** Rejected because running plan/apply cycles for interactive day-2 actions (like triggering a backup, rolling back a revision, or reading live state) is too slow and awkward.
- **Terraform instead of OpenTofu:** Rejected because OpenTofu avoids HashiCorp's BSL licensing constraints if this evolves into a commercial SaaS product.

## Consequences

- Structural changes naturally support dry-run previews (`plan`), drift detection, and a clean future path to adopt `External Resources` (`import`).
- Because day-2 API calls (like revision rollbacks or secret version additions) mutate live state outside OpenTofu, OpenTofu modules must ignore live-managed fields (e.g., active image/revision or secret payload values) to avoid fighting day-2 operations.
