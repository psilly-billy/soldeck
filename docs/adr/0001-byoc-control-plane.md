# BYOC Control Plane (Single-Org First, SaaS-Ready)

**Status:** Accepted, narrowed by [ADR 0005](0005-act-as-the-signed-in-google-account.md). Soldeck stays bring-your-own-cloud, but it is no longer heading towards a hosted or multi-tenant service. It is a program that one person runs on their own computer, acting as their own Google account (see [ADR 0005](0005-act-as-the-signed-in-google-account.md) and [ADR 0008](0008-access-key-for-the-local-port.md)). The `Organization` boundary below still exists in the code, but there is always one, and nothing is planned that would host several people's installs in one service. The text below is kept for history.

We will build a Bring Your Own Cloud (BYOC) control plane rather than a hosted/resold cloud. Users connect their own GCP projects and pay Google directly, while our platform orchestrates their workloads and day-2 operations inside their GCP accounts.

We will start as a self-hosted, single-organization deployment, but model tenant boundaries (`Organization`) and GCP credential bindings explicitly from day one so the platform can evolve into a multi-tenant SaaS without rewriting core domain logic.

## Considered Options

- **Hosted / Resold Cloud (Vercel-style):** Rejected because owning customer workloads inside our own GCP Organization introduces heavy cloud-reselling billing, abuse prevention, and tenant-isolation overhead before core workflows are validated, and clashes with GCP engineers who already own GCP projects.
- **Multi-tenant SaaS from day one:** Rejected to avoid building auth, billing, and cross-org onboarding before proving the core operational abstractions.

## Consequences

- Every resource and operation must be scoped to an `Organization` and a connected GCP target, even when only one exists initially.
- Users retain direct escape-hatch access to their own GCP Console, which means the control plane must tolerate and detect out-of-band drift.
