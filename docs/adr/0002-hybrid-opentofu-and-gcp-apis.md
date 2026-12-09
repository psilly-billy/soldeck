# Hybrid Execution Engine: OpenTofu for Infrastructure, GCP APIs for Operations

We will use OpenTofu (with per-Environment remote state) for structural provisioning, updates, and teardown of `Managed Resources`, and call GCP APIs directly for live discovery, status/log reads, and safe day-2 operational actions (rollbacks, backups, job triggers, secret rotations).

## Considered Options

- **Pure Direct GCP APIs (Custom Reconciler):** Rejected because building and maintaining our own dependency graph, drift detection, dry-run diffing, and partial-failure teardown logic duplicates what IaC engines already solve.
- **Pure IaC for Everything:** Rejected because running plan/apply cycles for interactive day-2 actions (like triggering a backup, rolling back a revision, or reading live state) is too slow and awkward.
- **Terraform instead of OpenTofu:** Rejected because OpenTofu avoids HashiCorp's BSL licensing constraints if this evolves into a commercial SaaS product.

## Consequences

- Structural changes naturally support dry-run previews (`plan`), drift detection, and a clean future path to adopt `External Resources` (`import`).
- Because day-2 API calls (like revision rollbacks or secret version additions) mutate live state outside OpenTofu, OpenTofu modules must ignore live-managed fields (e.g., active image/revision or secret payload values) to avoid fighting day-2 operations.
- Soldeck takes OpenTofu's state lock itself. For every command that can change the records, it creates the lock object in OpenTofu's format, only if none exists, runs OpenTofu with `-lock=false`, and removes that object, only while its generation is still the one Soldeck created, once the OpenTofu process has ended. A lock written by OpenTofu carries nothing Soldeck can tie to its own command, so after a hard stop (taskkill on Windows, SIGKILL, a time limit, a cancel) Soldeck could not tell its own leftover lock from that of a program still working, and the Environment stayed locked until someone removed it by hand. A lock Soldeck did not take is never removed; the message names it and the troubleshooting guide says how to release it.
