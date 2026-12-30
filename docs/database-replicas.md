# Database read replicas: how they are managed

Reference for Cloud SQL read replicas (PostgreSQL and MySQL, read-only copies of a primary database): how Soldeck creates them, what it checks, and when it promotes one.

> **In short**
> - Replicas of a database Soldeck created are part of that database's settings and change through a reviewed change, like the database itself.
> - The primary needs automated backups and point-in-time recovery turned on before it can have replicas.
> - Replicas have no public address, accept encrypted connections only, and use the primary's private network.
> - Soldeck promotes only replicas it did not create (labelled Existing in GCP); it never promotes one it manages.

Each replica has one owner for changes, so OpenTofu's records and day-to-day actions never conflict. For the everyday steps, see [Databases](databases.md#read-replicas).

## Replicas of a database Soldeck created

Define read replicas under a managed database's (created by Soldeck) `DatabaseSpec.readReplicas` field:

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

### What Soldeck checks and sets

- **Primary prerequisites**: Whenever `readReplicas` is non-empty, the primary database must have automated backups (`backupEnabled: true`) and point-in-time recovery (`pointInTimeRecovery: true`) turned on.
- **Dedicated tiers & storage**: Replicas need dedicated tiers (`small`, `medium`, `large` or `xlarge`) and an integer `storageGb >= primary.storageGb`. Existing applied replicas reject smaller storage sizes and in-place region changes. To change a replica's region, remove it and add a new one in a plan.
- **Name uniqueness**: Primary names, replica names across the project, and active clone destinations cannot collide.
- **OpenTofu addresses & outputs**: Soldeck creates replicas as `google_sql_database_instance.read_replicas["<primary-resource-id>/<replica-name>"]`. Primary `google_sql_database_instance.databases` addresses and `output.native_names` stay unchanged. Planned replicas appear in `output.database_read_replicas`.
- **Security & networking**: Every replica enforces `ipv4_enabled = false`, `ssl_mode = "ENCRYPTED_ONLY"` and the `ENTERPRISE` edition. It uses the primary's private VPC (virtual private network) and Private Service Access peering, and inherits the engine, version and IAM-auth settings. It also sets ownership labels (`managed-by=soldeck`, `soldeck-org`, `soldeck-env`, `soldeck-primary-resource`) and environment deletion protection (`deletion_protection` and `deletion_protection_enabled`). Primary backup and PITR blocks are not copied blindly onto replicas.
- **Deletion**: Remove the replica from `readReplicas` and apply the reviewed OpenTofu plan. In a Protected environment, Soldeck asks you to confirm first.
- **IAM & SQL grants**: Bound workloads keep their per-workload runtime service accounts (`sdw-<26hex>`) and `roles/cloudsql.instanceUser`. SQL `GRANT`s are applied on the primary and replicate to the replica.

## Reading replicas and their connection details

```text
GET /api/databases/[id]/replicas
```

This endpoint returns `{ replicas: DatabaseReplicaSummary[] }` scoped to the authorised primary database. Each summary provides the replica's live `connectionName`, `privateIp`, `readOnly: true`, Direct Private-VPC TLS URL template and Cloud SQL Auth Proxy command.

## Promoting a replica Soldeck did not create

Promotion (operation type `db_promote_replica`) turns a read replica into a writable standalone Cloud SQL instance using `instances.promoteReplica`.

- **External replicas only**: Soldeck refuses to promote any instance it manages, including nested replicas discovered as external resources (resources found in the project that Soldeck did not create, labelled Existing in GCP). It checks both database ownership records and live `managed-by=soldeck` labels so OpenTofu state never drifts out of sync with a promoted topology.
- **Safeguards**: Soldeck verifies that the live instance is a `READ_REPLICA_INSTANCE` with a master, and shows irreversible topology and replication-lag warnings in the preview. It keeps Protected environment confirmation where required, submits the promotion once under a durable `primary` Cloud SQL operation handle, and resumes safely after worker restarts. Workloads are never redirected automatically.

## Related pages

- [Databases](databases.md#read-replicas): adding and removing replicas from the database page.
- [Database recovery](database-recovery.md): what happens when a database change stops halfway.
