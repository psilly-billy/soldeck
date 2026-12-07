# Soldeck Cloud SQL Observability & Metrics

Soldeck provides read-only Cloud SQL telemetry via Google Cloud Monitoring without holding PostgreSQL connections or locks during provider HTTP calls.

## Endpoint

```text
GET /api/databases/[id]/metrics?window=1h|6h|24h|7d
```

- **Authentication & Authorization**: Accessible to anyone signed in, within the database's owning organization; Google decides what the account may read. Cross-organization IDs return `404`; disconnected Cloud Targets return `409`; invalid or repeated `window` parameters return `400`. Responses set `Cache-Control: no-store`.
- **Required GCP Permission**: Your Google account needs `monitoring.timeSeries.list` on the target GCP project (in `roles/monitoring.viewer`). If all metric queries fail with 401/403, Soldeck returns a sanitized `403` (`code: "PERMISSION_DENIED"`).
- **No Caller-Controlled Filters**: Project ID, instance name, metric types, and time bounds are derived strictly from the resolved database target and allowlisted window.

## Time Windows & Alignment

| Window | Duration | Alignment Period (`ALIGN_MEAN`) |
|---|---:|---:|
| `1h` (default) | 1 hour | 60s |
| `6h` | 6 hours | 300s |
| `24h` | 24 hours | 900s |
| `7d` | 7 days | 3600s |

Summary statistics (`min`, `avg`, `max`, `current`) describe the returned aligned samples rather than raw instantaneous peaks. Missing intervals remain visible gaps rather than fabricated zeros.

## Metrics

| Key | Cloud Monitoring Metric (`cloudsql.googleapis.com/...`) | Cross-Series Reducer | Unit | Notes |
|---|---|---|---|---|
| `cpu` | `database/cpu/utilization` | `REDUCE_MEAN` | `ratio` | Displayed as percentage in the UI. |
| `memory` | `database/memory/utilization` | `REDUCE_MEAN` | `ratio` | Displayed as percentage in the UI. |
| `disk` | `database/disk/utilization` | `REDUCE_MEAN` | `ratio` | Displayed as percentage in the UI. |
| `connections` | `database/postgresql/num_backends` | `REDUCE_SUM` | `count` | Labeled **Connections** (includes idle PostgreSQL backend sessions, not only active queries). |
| `replicationLag` | `database/replication/replica_lag` | `REDUCE_MAX` | `seconds` | Negative Cloud SQL sentinel values indicate inactive replication; Soldeck sets `replicationInactive: true` and excludes negative values from numeric summaries. |

## Operational Bounds & Error Isolation

- At most **3** concurrent Monitoring API requests per call.
- At most **2** pages per metric (`pageSize=1000`). If more pages remain, that series returns `status: "error", errorCode: "RESULT_LIMIT"` rather than presenting truncated data as complete.
- Per-request timeout of **10s** combined with a shared **30s** deadline and caller `AbortSignal` cancellation.
- Partial metric failures return HTTP `200` with per-series error states (`PERMISSION_DENIED`, `UNAVAILABLE`, `INVALID_RESPONSE`, `RESULT_LIMIT`) while other cards continue rendering. Raw Google error payloads, URLs, and tokens are never returned.
