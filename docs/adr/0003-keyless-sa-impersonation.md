# Keyless Service Account Impersonation for Cloud Targets

**Status: Superseded by round 17 ([ADR 0005](0005-act-as-the-signed-in-google-account.md)).** Soldeck no longer impersonates a `soldeck-operator` service account. It acts as the signed-in Google account. This record is kept for history.

The control plane will authenticate to every `Cloud Target` exclusively via keyless Service Account Impersonation (short-lived tokens via `roles/iam.serviceAccountTokenCreator`), bootstrapped by a single user-run command in their GCP project. We will never store uploaded Service Account JSON keys, even in Phase 1.

## Considered Options

- **Uploaded Service Account JSON Keys:** Rejected because long-lived static keys violate enterprise GCP Org Policies (`iam.disableServiceAccountKeyCreation`) and create severe credential-leak blast radius for a future multi-tenant SaaS.
- **User Personal OAuth Tokens:** Rejected because interactive user tokens cannot reliably power background deployments, scheduled jobs, or drift detection.
