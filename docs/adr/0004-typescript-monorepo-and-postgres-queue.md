# TypeScript Monorepo with PostgreSQL-Backed Worker Queue

The control plane will be built as a single TypeScript monorepo (Next.js web/API, PostgreSQL database, and a decoupled TypeScript Worker executing OpenTofu and `@google-cloud/*` SDK calls) using a Postgres-backed job queue (`pg-boss`) rather than introducing Redis or a second backend language in v1.

## Considered Options

- **Go Backend/Worker + Next.js Frontend:** Rejected for v1 because maintaining two languages and syncing API contracts slows early iteration more than Go's worker runtime benefits justify.
- **Separate Redis/Temporal Queue:** Rejected for v1 to keep self-hosted deployment and maintenance minimal (Web/API + Worker + Postgres only).

## Consequences

- Shared domain types and validation across UI, API, and Worker reduce drift and maintenance overhead.
- Because the Worker is decoupled behind the job queue, it can be replaced with a Go runner later if execution concurrency demands it, without changing the UI or database schema.
