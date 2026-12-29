# MySQL Is a Second Engine of the Database Resource

**Status:** Accepted (2026-12-29).

A database Soldeck creates can be Cloud SQL for MySQL as well as Cloud SQL for PostgreSQL. It is the same `database` resource kind with the same form, preview, backups, replicas, cost figures and bound workloads; the engine is one choice made when the database is created.

## Decision

- **One resource kind, not two.** Almost everything a person does with a database (size it, back it up, bind a service, clone it, delete it) is the same on both engines, and Cloud SQL itself treats them as one product. A second kind would have doubled the forms, lists and permissions for a difference of a few fields.
- **The version field names the engine.** A stored spec has exactly one of `postgresVersion` or `mysqlVersion`, and no `engine` field. A spec can then never say "MySQL" next to a PostgreSQL version, and every database stored before this keeps its exact stored shape: no migration, and no change shown on an existing database. Code asks `databaseEngine(spec)` and `databaseVersion(spec)` instead of reading either field.
- **The engine is fixed when the database is created.** Cloud SQL cannot change an instance's engine, so an edit that names the other engine's version is refused when it is saved, not when it is applied.
- **MySQL 8.0 and 8.4 only.** 5.7 is in paid extended support at Google. A new MySQL database gets 8.4, the long-term support release. As with PostgreSQL, a version can go up but not down.
- **Point-in-time recovery stays one setting.** Google implements it with binary logging on MySQL and with write-ahead log archiving on PostgreSQL, and the OpenTofu module sets the engine's own switch. The rules a person sees are the same: Regional HA and read replicas need it, and it needs backups.
- **Settings that exist only in PostgreSQL are refused for MySQL, not translated.** Slow query logging, statement tracking and the two custom memory flags have MySQL cousins with other units and other side effects. Mapping one onto the other would set something the person did not ask for. They can become MySQL settings of their own when someone needs them.
- **IAM database authentication and the connection limit work on both**, with the engine's own flag name, user name (a service account signs in to MySQL as the part of its email before `@`) and allowed range.
- **Existing MySQL instances are treated like existing PostgreSQL ones.** They are listed, can be bound to services and jobs, and take the same day-to-day actions. A bound workload gets the engine's port, and a MySQL binding is marked as such in `SOLDECK_EXTERNAL_DATABASES`; what a PostgreSQL binding gives its workload is unchanged.
- **Blueprints stay PostgreSQL.** The apps they launch are set up for it.
- **The module's input is renamed `database_version`.** It is an input variable only, so no state changes, and an existing PostgreSQL database plans to no change.

## Consequences

- SQL Server, MySQL 5.7 and other Google database products (Firestore, Memorystore, AlloyDB, Spanner) are still not offered.
- To move from one engine to the other, a person creates a new database and moves the data themselves.
- A MySQL database has no slow query log or statement tracking setting in Soldeck; they can be set in Google Cloud, and Soldeck keeps flags set outside it.
- Turning point-in-time recovery on or off restarts a MySQL instance, as it does a PostgreSQL one.
- The records copy goes from format 6 to 7, because the database spec gained a field. There is no database migration.
