# Soldeck Cloud SQL Read Replicas

Soldeck manages Cloud SQL PostgreSQL read replicas with a single clear structural owner so Terraform/OpenTofu state and day-2 operations never fight each other.

## Managed Read Replicas (OpenTofu)

Configure read replicas nested under a Managed Database's `DatabaseSpec.readReplicas`:

```json
{
  "name": "orders-primary",
  "postgresVersion": "POSTGRES_16",
  "tierPreset": "small",
  "storageGb": 20,
  "backupEnabled": true,
  "pointInTimeRecovery": true,
  "readReplicas": [
    {
      "name": "orders-read-local",
      "tierPreset": "small",
      "storageGb": 20,
      "availabilityType": "ZONAL"
    },
    {
      "name": "orders-read-west",
      "region": "us-west1",
      "tierPreset": "medium",
      "storageGb": 50,
      "availabilityType": "REGIONAL"
    }
  ]
}
```

### Validation & Infrastructure Guarantees

- **Primary prerequisites**: Primary automated backups (`backupEnabled: true`) and point-in-time recovery (`pointInTimeRecovery: true`) are required whenever `readReplicas` is non-empty.
- **Dedicated tiers & storage**: Replicas require dedicated tiers (`small` or `medium`) and integer `storageGb >= primary.storageGb`. Existing applied replicas reject storage decreases and in-place region changes (change region via explicit remove + add plan).
- **Name uniqueness**: Primary names, replica names across the project, and active clone destinations cannot collide.
- **OpenTofu addresses & outputs**: Replicas are provisioned as `google_sql_database_instance.read_replicas["<primary-resource-id>/<replica-name>"]` so primary `google_sql_database_instance.databases` addresses and `output.native_names` stay unchanged. Planned replicas are exposed in `output.database_read_replicas`.
- **Security & networking**: Every replica enforces `ipv4_enabled = false`, the primary's private VPC & Private Service Access peering, `ssl_mode = "ENCRYPTED_ONLY"`, `ENTERPRISE` edition, ownership labels (`managed-by=soldeck`, `soldeck-org`, `soldeck-env`, `soldeck-primary-resource`), inherited PostgreSQL version & IAM-auth settings, and environment deletion protection (`deletion_protection` + `deletion_protection_enabled`). Primary backup/PITR blocks are not blindly copied onto replicas.
- **Deletion**: Remove a replica from `readReplicas` and apply the reviewed OpenTofu plan. In a Protected Environment, Soldeck asks you to confirm first.
- **IAM & SQL grants**: Bound workloads retain their per-workload runtime Service Accounts (`sdw-<26hex>`) and `roles/cloudsql.instanceUser`. PostgreSQL `GRANT`s are applied on the primary and replicate through PostgreSQL.

## Inspecting Replicas & Read-Only Connection Templates

```text
GET /api/databases/[id]/replicas
```

Returns `{ replicas: DatabaseReplicaSummary[] }` scoped to the authorized primary database. Each summary exposes the replica's actual `connectionName`, `privateIp`, `readOnly: true`, Direct Private-VPC TLS URL template, and Cloud SQL Auth Proxy command.

## External Replica Promotion (`db_promote_replica`)

Promotion (`operationType: "db_promote_replica"`) converts a read replica into a writable standalone Cloud SQL instance via `instances.promoteReplica`.

- **External replicas only**: Soldeck rejects promotion for any Soldeck-managed instance (including nested replicas discovered as external resources) using both database ownership records and live `managed-by=soldeck` labels, preventing OpenTofu state drift against a promoted topology.
- **Safeguards**: Verifies the live instance is a `READ_REPLICA_INSTANCE` with a master, shows irreversible topology & replication-lag warnings in the preview, preserves Protected Environment confirmation where applicable, submits exactly once under a durable `primary` Cloud SQL operation handle, and resumes safely across worker restarts. Workloads are never redirected automatically.
