# Neon Shared-State Architecture Audit

## Executive summary

This is a read-only source audit. The exact `aiChatbotIITM` repository was not present in the searched local workspace locations, so its Neon configuration, schema, migrations, and workload could not be verified. No production Neon connection was made, and no credentials or environment files were read.

A nearby `Desktop/Chatbot` repository was inspected as a possible candidate, but it is not verifiably `aiChatbotIITM`: its API identifies itself as a Sundarbans chatbot, its `package.json` uses the `pg` library rather than Prisma, and the folder did not expose a Git checkout. Its evidence is therefore reported only as candidate evidence, not attributed to `aiChatbotIITM` or the production Neon database.

Based on the available evidence, Neon may technically support distributed coordination using PostgreSQL atomic statements and transactions, but the inspected application schema does not establish suitable shared-state tables. The visible `documents` table is chatbot retrieval/content data and is not a safe place to encode gateway rate limits, backend health, circuit breakers, counters, or probe locks. No claim can be made that the production database can support these operations without schema changes. The exact repository and schema need to be supplied or inspected locally before making that determination.

## Scope and method

- Inspected the Load-Balancer-Demo repository's source, configuration, and file inventory for PostgreSQL, Prisma, schemas, migrations, and state handling.
- Searched common local development folders for an exact `aiChatbotIITM` checkout and inspected a nearby `Chatbot` candidate's package manifest, database module, SQL callers, scripts, and documentation.
- Did not open `.env` or `.env.*` files, print credentials, connect to a database, run Prisma or migration commands, install dependencies, or modify either application repository.
- A repository named `UtkarshAi` was also found, but it uses Python/Alembic-oriented structure and was not identified as `aiChatbotIITM`; it is not used as evidence for the named project.

## Existing capabilities discovered

### Load-Balancer-Demo

- Its `package.json` has no Prisma, PostgreSQL, Neon, or database-client dependency.
- No Prisma schema, SQL migration, database migration directory, or database connection module was found in the repository inventory.
- Gateway rate limiting is an in-process `Map` in `src/security/rateLimiter.js`.
- Backend health and circuit-breaker state are in process-local objects in `src/core/backendRegistry.js`; the scheduler's round-robin index is process-local in `src/core/scheduler.js`.
- The gateway currently has no shared-state storage adapter. It cannot safely coordinate those state values across separate Vercel Function instances as written.

### Exact `aiChatbotIITM` repository

- Not found in the searched local directories. The expected repository, Prisma setup, schema, migrations, database connection settings, and deployment-specific pooling configuration are therefore **not verified**.
- No production database was queried, so the actual Neon schema, indexes, extensions, constraints, row counts, workload, connection limits, and existing unused tables remain unknown.

### Nearby `Desktop/Chatbot` candidate (not verified as aiChatbotIITM)

- Its `package.json` declares `pg` and not `prisma` or `@prisma/client`.
- `src/db.js` constructs a `pg.Pool` using `process.env.DATABASE_URL`. The module loads an adjacent `.env`, which was deliberately not read. No value or credential was inspected.
- Source SQL uses a `documents` table containing content, metadata, local embeddings, and vector embeddings. Retrieval reads from that table; ingestion inserts document/content data.
- `scripts/migrate-gemini-schema.js` contains code that, if explicitly run with its apply flag, would create `document_embeddings_gemini` with a foreign key to `documents` and a lookup index. This audit did not run that script and cannot infer that the table exists in any database.
- No checked-in Prisma schema, Prisma migrations, or SQL migration files were found in this candidate's visible repository source. The directory's lack of a Git repository further limits provenance verification.

## Proposed mapping to existing tables

No existing table in Load-Balancer-Demo was found. In the nearby candidate, the only application data table established by visible SQL usage is `documents`; `document_embeddings_gemini` appears only in migration-generation and verification scripts, and its presence in a database is unverified.

| Gateway operation | Existing table mapping established by evidence? | Assessment |
| --- | --- | --- |
| Distributed token-bucket rate limits | No | `documents` is user/content retrieval data, with no demonstrated atomic per-client bucket contract. Reusing content or embedding rows would create unsafe coupling and unsuitable contention. |
| Backend health and last-probe timestamps | No | No backend registry/health table or matching columns were found in the inspected source. |
| Circuit state, failure counts, open/recovery timestamps | No | No circuit-breaker table or matching fields were found. Circuit values should not be hidden in chatbot document metadata. |
| Atomic round-robin counter | No | No counter table or coordination row was found. A shared atomic counter would need a dedicated row/table or an approved alternative. |
| Probe lock/lease | No | No lock/lease record or coordination facility was found in application schema. PostgreSQL advisory locks exist at the database-engine level, but their safe use depends on connection/session semantics and is not demonstrated by the inspected application. |

**Conclusion on mapping:** there is no evidence-based mapping of these gateway operations to existing chatbot tables. Treat the existing content and embedding tables as unavailable for gateway coordination unless the owner explicitly approves and a schema review establishes a safe contract.

## Exact missing capabilities in the inspected source

These are missing from the inspected Load-Balancer-Demo and candidate chatbot application source; the production database itself was not inspected:

- A durable shared representation for rate-limit bucket tokens, refill timestamps, and expiry.
- Atomic per-key rate-limit updates safe under concurrent requests from multiple Function instances.
- A backend-health record with health status, last probe/observation timestamp, response time, and freshness/expiry policy.
- Circuit-breaker state, failure/success counters, open timestamp, recovery/cooldown time, and atomic transition rules.
- A policy for stale or missing health data and state-store outages.
- Shared atomic round-robin state if deterministic cross-instance rotation is required. Random eligible-backend choice could avoid this requirement.
- A probe lease/lock or equivalent duplicate-safe coordination if scheduled checks may overlap.
- A Vercel/Neon-aware persistence adapter and connection-pool lifecycle/configuration in the gateway.
- Verified Prisma setup, Prisma schema, and Prisma migrations for the named `aiChatbotIITM` repository. These were not available to inspect; do not infer them from the candidate project.

## PostgreSQL and Neon suitability

PostgreSQL can implement these primitives safely in principle when designed with appropriate transactions and constraints:

- A conditional `UPDATE` or `INSERT ... ON CONFLICT DO UPDATE` can atomically mutate one token-bucket row or increment a counter. A read followed by a separate write without a transaction/locking strategy is not safe under concurrent Function instances.
- Row locks, conditional updates, transaction isolation, uniqueness constraints, and advisory locks can coordinate competing updates. Probe leases need owner/expiry semantics and fencing or conditional release to avoid one invocation clearing another invocation's lock.
- These guarantees depend on correctly scoped SQL transactions and the connection mode. Transaction-pooling proxies can change session semantics; session-level advisory locks and assumptions about connection affinity need special care. Prefer atomic SQL or transaction-scoped coordination and verify behavior against the actual Neon pooling endpoint/configuration.
- A `pg.Pool` or Prisma client reused in a warm Function process can reduce connection churn, but module reuse is not guaranteed and each instance can create its own pool. Pool size and connection limits must be set for aggregate Vercel concurrency. Do not equate serverless driver support or Neon pooling with unlimited connections.
- No local evidence shows the exact Neon endpoint, pooled/direct URL strategy, Prisma adapter/driver, transaction mode, maximum pool settings, or whether the target runtime shares a connection pool. Credentials and production settings were not examined.

These capabilities establish technical feasibility, not operational suitability. They do not prove that the existing production Neon project has free capacity or an appropriate schema.

## Performance and workload impact

The candidate chatbot uses PostgreSQL for document insertion and retrieval, including vector similarity queries and metadata filtering. If the gateway writes a rate-limit bucket for every inbound request to the same database, it could add one or more database operations per chat request and compete with retrieval/ingestion for connections, I/O, CPU, locks, and query capacity. The actual impact cannot be quantified without workload measurements, database metrics, query plans, and the real project configuration; none were accessed.

Health and circuit writes would be less frequent if limited to scheduled probes and state transitions, but request-driven health observations could become hot-key writes on popular backends. Shared round-robin counters and probe locks can also serialize traffic on individual rows. Neon may be acceptable at low rates with compact tables, suitable indexes, bounded connection pools, and load tests; high-frequency limiter writes are a stronger fit for a dedicated low-latency coordination store or an edge/API rate-limiting product.

If Neon is considered, implementation planning should estimate peak gateway requests per second, writes per request, probe cadence, concurrent Function count, database connection budgets, and chatbot query latency under load. This audit made no such production measurements.

## Would Neon work without schema changes?

**Not established; do not assume yes.** No suitable gateway state tables or columns were found in the local evidence. The visible `documents` data model is not a safe substitute. Therefore, reusing Neon for the full set of shared operations would likely require new dedicated tables, constraints/indexes, and migration work unless inspection of the actual `aiChatbotIITM` schema reveals an existing approved coordination surface.

A likely additive design, only after approval and exact-schema review, would use dedicated records for:

- Rate-limit keys and token/refill/expiry data, with a unique key and an atomic update operation.
- Backend health and circuit state, keyed by configured backend ID, with probe timestamps, failure state, and expiry/freshness fields.
- A small coordination table for counters and expiring probe leases only where those behaviors are required.

The exact table/column/index design is intentionally not prescribed here because the named repository and production schema are unavailable. It would require explicit approval before any migration or database write. No schema change was performed or proposed as an already-approved action.

## Neon versus Upstash Redis

| Concern | Existing Neon PostgreSQL | Upstash Redis |
| --- | --- | --- |
| Additional managed provider | No additional provider if the existing Neon project is reused | Yes; this is an additional managed service requiring explicit approval, credentials, cost review, and operations ownership |
| Existing schema fit | No suitable gateway state tables were established; likely requires additive schema unless an existing surface is found | Key/value and TTL semantics naturally fit ephemeral health, circuit, bucket, counter, and lease records |
| Atomic coordination | Strong via transactions, conditional writes, constraints, and SQL counters; must avoid unsafe read-modify-write and account for pooling mode | Atomic commands/scripts and expirations fit token buckets, counters, and leases; script/command semantics and service limits must be verified |
| Chatbot workload coupling | Gateway writes share database capacity and can affect vector retrieval/ingestion latency | Separates gateway coordination load from chatbot database workload |
| Per-request limiter writes | Feasible but can add substantial transaction and connection load | Typically better suited to frequent low-latency ephemeral coordination |
| Durability/query model | Durable relational transactions and SQL observability | Fast ephemeral coordination with TTLs; durability/backup semantics differ by service configuration |
| Operational risks | Pool exhaustion, database contention, schema/migration coordination, Neon availability dependency | New provider dependency, credentials, pricing, service quotas, and cross-provider outage modes |

Neither option is approved by this audit. Upstash is not present in the current project and must not be added without explicit approval. Neon cannot be declared schema-free until the exact schema is reviewed.

## Risks, limitations, and recommendation

- **Repository identity gap:** the exact `aiChatbotIITM` repository was unavailable. The nearby `Chatbot` source may not represent the repository or production deployment named in the request.
- **Schema gap:** no production schema, Prisma schema, migrations, indexes, or constraints were inspected. Existing table suitability and schema-change requirements cannot be conclusively verified.
- **Credential/configuration gap:** no `.env` or secrets were read. The DB URL type, Neon pooled endpoint, Prisma datasource configuration, and connection limits remain unknown.
- **Production capacity gap:** no connection or query was made. Neon connection budgets, workload headroom, latency, table sizes, and contention are unknown.
- **Concurrency correctness risk:** naïve read-modify-write application logic would lose limiter tokens, counters, or circuit transitions under concurrent Functions. Operations must be atomic, tested with parallel invocations, and compatible with the selected pool mode.
- **Availability coupling:** using Neon for rate limiting can make chatbot access depend on database availability before application retrieval would otherwise need that database. The failure policy must be explicit; silently failing open can remove abuse protection, while failing closed can reject chats during a database outage.
- **Recommendation:** do not approve Neon as a schema-free shared-state backend from the evidence currently available. First obtain the exact `aiChatbotIITM` source/schema and review the Neon pooling configuration without revealing secrets. If an existing safe table/primitive is absent, compare an explicitly approved additive Neon migration against the additional-service cost and isolation benefits of Upstash. If frequent per-request rate-limit writes are required, benchmark both paths using representative concurrency and chatbot queries before selecting Neon.

## Approval gate

This audit is informational only. Approval is still required to select Neon or Upstash, add shared-state dependencies/adapters, alter any schema, or change gateway behavior. No implementation or deployment was performed. No database was contacted, no credentials were read, no migrations were run, and neither repository was modified by this audit.
