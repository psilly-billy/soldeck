# Database metrics: how Soldeck reads them

Reference for the **Metrics** of a Cloud SQL database: where the numbers come from, which permission they need, and how gaps and errors are shown.

> **In short**
> - Soldeck reads Cloud SQL metrics from Google Cloud Monitoring, as your Google account. It holds no PostgreSQL connection while it waits.
> - Your account needs `monitoring.timeSeries.list` on the project (in the Monitoring Viewer role).
> - Four time windows: 1 hour (the default), 6 hours, 24 hours and 7 days. Missing samples show as gaps, never as zeros.
> - One metric that fails does not hide the others: each card shows its own error.

## The address the page reads

```text
GET /api/databases/[id]/metrics?window=1h|6h|24h|7d
```

| Answer | When |
|---|---|
| `200` | The metrics, each with its own status. Partial failures still answer `200`. |
| `400` | The `window` is not one of the four, or is given more than once. |
| `403` with `code: "PERMISSION_DENIED"` | Every metric query was refused by Google (401 or 403). Soldeck returns a cleaned answer, not Google's. |
| `404` | The database does not exist, or is in a project the signed-in account cannot reach. Both get the same answer ([ADR 0006](adr/0006-show-only-reachable-projects.md)). |
| `409` | The database's project is disconnected. |

- Every answer has `Cache-Control: no-store`.
- Google Cloud decides what your account may read. Soldeck adds no permission check of its own.
- The caller cannot pass filters: Soldeck takes the project, instance name, metric types and time bounds from the database's own record and the allowed window.

## Time windows

Each window groups raw samples into fixed intervals (alignment periods) and averages each interval with `ALIGN_MEAN`:

| Window | Duration | Alignment period (`ALIGN_MEAN`) |
|---|---:|---:|
| `1h` (default) | 1 hour | 60s |
| `6h` | 6 hours | 300s |
| `24h` | 24 hours | 900s |
| `7d` | 7 days | 3600s |

Summary statistics (`min`, `avg`, `max`, `current`) are computed from the returned aligned samples rather than raw instantaneous peaks. Missing intervals stay visible as gaps instead of fabricated zeros.

## Metrics

Each metric uses a cross-series reducer (the rule that combines values across multiple time series):

| Key | Cloud Monitoring metric (`cloudsql.googleapis.com/...`) | Cross-series reducer | Unit | Notes |
|---|---|---|---|---|
| `cpu` | `database/cpu/utilization` | `REDUCE_MEAN` | `ratio` | Shown as a percentage in the UI. |
| `memory` | `database/memory/utilization` | `REDUCE_MEAN` | `ratio` | Shown as a percentage in the UI. |
| `disk` | `database/disk/utilization` | `REDUCE_MEAN` | `ratio` | Shown as a percentage in the UI. |
| `connections` | `database/postgresql/num_backends` (PostgreSQL) or `database/network/connections` (MySQL) | `REDUCE_SUM` | `count` | Labelled **Connections** (includes idle sessions, not only active queries). |
| `replicationLag` | `database/replication/replica_lag` | `REDUCE_MAX` | `seconds` | Negative Cloud SQL sentinel (placeholder) values mean replication is inactive. Soldeck sets `replicationInactive: true` and excludes negative values from numeric summaries. |

## Limits and errors

- At most **3** concurrent Monitoring API requests run per call.
- At most **2** pages are fetched per metric (`pageSize=1000`). If more pages remain, that series returns `status: "error", errorCode: "RESULT_LIMIT"` instead of showing truncated data as complete.
- Each request has a **10s** timeout, within a shared **30s** overall deadline and caller `AbortSignal` cancellation.
- Partial metric failures still return HTTP `200` with per-series error states (`PERMISSION_DENIED`, `UNAVAILABLE`, `INVALID_RESPONSE`, `RESULT_LIMIT`) so other cards keep rendering. Raw Google error payloads, URLs and tokens are never returned.

## Related pages

- [Databases](databases.md#metrics-and-logs): the **Metrics** tab in everyday use.
- [Alerts and uptime checks](alerts.md): email alerts on Cloud SQL CPU, memory and disk utilisation.
- [Fix a change that waits or failed](fix-changes.md): when Google refuses or is busy.
