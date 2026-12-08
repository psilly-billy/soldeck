# Soldeck Cloud SQL Observability & Metrics

Soldeck reads Cloud SQL metrics through Google Cloud Monitoring without holding PostgreSQL connections or locks while waiting on provider HTTP calls.

## Endpoint

```text
GET /api/databases/[id]/metrics?window=1h|6h|24h|7d
```

- **Authentication & Authorization**: Any signed-in user within the database's owning organisation can call this endpoint; Google Cloud enforces what that account may read. Cross-organisation IDs return `404`, disconnected Cloud Targets return `409`, and invalid or repeated `window` parameters return `400`. Responses include `Cache-Control: no-store`.
- **Required GCP Permission**: Your Google account needs `monitoring.timeSeries.list` on the target GCP project (included in `roles/monitoring.viewer`). If every metric query fails with 401/403, Soldeck returns a sanitised `403` (`code: "PERMISSION_DENIED"`).
- **No Caller-Controlled Filters**: Soldeck derives the project ID, instance name, metric types and time bounds strictly from the resolved database target and the allowlisted window.

## Time Windows & Alignment

Each window groups raw samples into fixed intervals (alignment periods) and averages each interval with `ALIGN_MEAN`:

| Window | Duration | Alignment Period (`ALIGN_MEAN`) |
|---|---:|---:|
| `1h` (default) | 1 hour | 60s |
| `6h` | 6 hours | 300s |
| `24h` | 24 hours | 900s |
| `7d` | 7 days | 3600s |

Summary statistics (`min`, `avg`, `max`, `current`) are computed from the returned aligned samples rather than raw instantaneous peaks. Missing intervals stay visible as gaps instead of fabricated zeros.

## Metrics

Each metric uses a cross-series reducer (the rule that combines values across multiple time series):

| Key | Cloud Monitoring Metric (`cloudsql.googleapis.com/...`) | Cross-Series Reducer | Unit | Notes |
|---|---|---|---|---|
| `cpu` | `database/cpu/utilization` | `REDUCE_MEAN` | `ratio` | Shown as a percentage in the UI. |
| `memory` | `database/memory/utilization` | `REDUCE_MEAN` | `ratio` | Shown as a percentage in the UI. |
| `disk` | `database/disk/utilization` | `REDUCE_MEAN` | `ratio` | Shown as a percentage in the UI. |
| `connections` | `database/postgresql/num_backends` | `REDUCE_SUM` | `count` | Labelled **Connections** (includes idle PostgreSQL backend sessions, not only active queries). |
| `replicationLag` | `database/replication/replica_lag` | `REDUCE_MAX` | `seconds` | Negative Cloud SQL sentinel (placeholder) values mean replication is inactive. Soldeck sets `replicationInactive: true` and excludes negative values from numeric summaries. |

## Operational Bounds & Error Isolation

- At most **3** concurrent Monitoring API requests run per call.
- At most **2** pages are fetched per metric (`pageSize=1000`). If more pages remain, that series returns `status: "error", errorCode: "RESULT_LIMIT"` instead of showing truncated data as complete.
- Each request has a **10s** timeout, within a shared **30s** overall deadline and caller `AbortSignal` cancellation.
- Partial metric failures still return HTTP `200` with per-series error states (`PERMISSION_DENIED`, `UNAVAILABLE`, `INVALID_RESPONSE`, `RESULT_LIMIT`) so other cards keep rendering. Raw Google error payloads, URLs and tokens are never returned.
