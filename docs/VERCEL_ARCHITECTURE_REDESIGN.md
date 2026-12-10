# Vercel Architecture Redesign

## Scope and baseline

This proposal is based on `main` at `59f9b41` (`origin/main` matched after fetching on 2026-12-10). It concerns only the Load-Balancer-Demo repository. It does not authorize or propose changes to the original `aiChatbotIITM` repository, any Vercel project or production environment variables, the Neon schema, or object-storage integrations. No deployment is part of this proposal.

The gateway must retain its existing public API paths, especially `POST /api/v1/tutor/chat`, and pass through the upstream status, headers, body, and streaming response contract.

## Current issues

- `src/server/index.js` starts `healthChecker` and calls `app.listen()` during module initialization. This is a persistent-server lifecycle and is unsuitable for an on-demand Vercel Function entrypoint.
- `src/health/healthChecker.js` starts a permanent `setInterval`. Vercel instances can be suspended or terminated, so an interval cannot provide reliable monitoring.
- Health and circuit-breaker state, active connection counts, and scheduler round-robin position are held in module/process memory (`src/core/backendRegistry.js`, `src/core/scheduler.js`). The token-bucket limiter is a process-local `Map` (`src/security/rateLimiter.js`). Instances neither share nor consistently preserve these values.
- `src/proxy/proxyHandler.js` already adds `BACKEND_SHARED_SECRET` to upstream requests, but also rejects ordinary proxied requests unless the client supplies that internal header. `src/server/index.js` allows the header in CORS. This exposes an internal service credential to the browser and makes the gateway depend on clients sending a gateway-to-backend credential.
- `src/config/index.js` silently substitutes `development-shared-secret-key-change-in-production` when `BACKEND_SHARED_SECRET` is absent. A production deployment can therefore start with a known credential.
- Backend URL checks in `src/core/backendRegistry.js` log invalid URLs but do not prevent those URLs from being selected. Existing URL checks should be retained and strengthened at the actual outbound-request boundary; the current Axios request path also needs explicit redirect policy to avoid redirect-based SSRF bypasses.
- The Express JSON and URL-encoded parsers run before the proxy route and buffer request bodies. The configured production multipart limit defaults to 10 MB, which exceeds Vercel's default 4.5 MB Function request-body limit. Proxy requests should not be buffered or parsed unless a route contract requires it.
- `src/server/index.js` exposes `/api/v1/gateway/health` from only that instance's in-memory view. `/api/v1/health` is otherwise proxied. Both existing health paths must remain accessible without frontend internal authentication; the gateway must still inject backend authentication when `/api/v1/health` is proxied to a protected backend.
- `docs/ARCHITECTURE.md` currently recommends a persistent VM/container as the preferred health-monitoring host, which conflicts with the decision that every application deployment runs on Vercel.

## Proposed Vercel-compatible design

### Function entrypoint and local development

- Put Express construction, middleware, and routes in `src/app.js`, export the configured Express app as the module's default export, and start no listener, interval, or shutdown timer when it is imported. `src/index.js` is a Vercel-recognized Express entrypoint; this project's ES module configuration supports the documented default-export pattern.
- Keep `src/server/index.js` as the separate local-only listener for `npm run dev` and `npm start`; it imports `src/app.js` and is the only module that calls `app.listen()`. Vercel imports `src/index.js`, never the local listener.
- Use Vercel's zero-configuration Express discovery as the baseline. Do not add a redundant `api/index.js`, routing rewrite, or `vercel.json` just to wrap this single Express app. Add a root `vercel.json` only if a feature needs project configuration, such as the chosen Cron schedule or a function-specific `maxDuration`. If Cron is selected, its route can be handled by the Express app and the schedule declared in `vercel.json`.
- Preserve `/`, `/api/v1/gateway/health`, and catch-all `/api/v1/*` behavior. Keep the existing method, path, query, and response pass-through contract, especially `POST /api/v1/tutor/chat`; do not reshape its JSON request or response.
- Use `vercel dev` to exercise Vercel's Express integration. The local Node listener remains useful for existing test scripts but does not validate Vercel routing, body handling, or streaming by itself.

### Health monitoring without a resident process

- Remove `setInterval`-based monitoring from the Vercel request path. Use passive health observations from real upstream requests, with bounded timeouts and circuit-breaker updates persisted in Upstash Redis.
- If Vercel Cron is selected and available on the plan, add an authenticated, bounded health-probe route. It probes configured backend `/api/v1/health` endpoints, supplies the internal secret itself, and writes timestamped results and circuit state to Redis. Cron is an HTTP trigger, not a durable worker: it can be delayed or invoked more than once, and must finish within Function duration. Use idempotent writes and an atomic Redis lease where duplicate concurrent probes could corrupt state.
- Current Cron scheduling is plan-dependent: Hobby permits once-daily execution, with per-hour timing precision (up to 59 minutes of timing variance); Pro and Enterprise permit once-per-minute schedules with per-minute precision. Do not assume a plan. On Hobby, Cron-derived detection can lag roughly a day or more and is unsuitable for timely failover; passive request observations must carry detection, and stale records must not be trusted. Pro/Enterprise can refresh on a minute cadence, but delayed or duplicated invocations mean health is still not instantaneous or guaranteed.
- If Cron is unavailable or delayed, do not start an in-process timer as a substitute. Use passive observations and conservative routing. If Cron runs late or more than once, use record timestamps/TTLs and idempotent updates. If Redis is unavailable, do not convert the failure into an all-healthy registry or silently accept stale health.
- `/api/v1/gateway/health` stays public to frontend callers and does not require `X-Internal-Service-Auth`. It should report gateway availability plus shared backend-health data and freshness. A failed/missing state-store read should return an explicit degraded/unknown backend status rather than falsely reporting every backend healthy. `/api/v1/health` must also remain public at the gateway boundary and proxy to the configured backend with the gateway-injected secret. Backend probes themselves continue to send the gateway-injected secret.
- Route only to backends with fresh, confirmed healthy state. For stale or missing records, perform at most one bounded probe of an allowlisted candidate for that invocation; route to it only if the probe succeeds and its Redis update succeeds. If no backend can be confirmed, return the existing `503 Service Unavailable` gateway error contract. If Redis is unavailable, fail closed for controls that require shared coordination and do not route based on stale health. A request-time probe is evidence only for that invocation unless its result can be persisted. Never fan out to all backends on each user request.

### Process-local state and scheduling

No correctness, security, or quota guarantee may rely on a Vercel instance's in-memory state. Upstash Redis is the selected global coordination store for the gateway. Module-level caches may be used only as short-lived performance hints and must never be treated as globally authoritative.

#### Client and environment configuration

- Use the official `@upstash/redis` HTTP/REST client. It is connectionless and designed for serverless runtimes; do not use a long-lived TCP Redis client for Vercel Functions.
- Install/link Upstash Redis through the Vercel Marketplace: select the Upstash Redis integration, link the Load-Balancer-Demo Vercel project, then select an existing Upstash database or create one through that integration. Vercel/Marketplace supplies environment variables for the linked project. This is a future operator action and is not performed by this document.
- Support either complete variable pair: `UPSTASH_REDIS_REST_URL` plus `UPSTASH_REDIS_REST_TOKEN`, or `KV_REST_API_URL` plus `KV_REST_API_TOKEN`. The SDK's `Redis.fromEnv()` natively reads the Upstash pair. When only the Vercel KV aliases are present, resolve that complete pair on the server and pass `{ url, token }` to the documented `Redis` constructor. If both pairs are present, require them to match or fail configuration; reject partial pairs. Never expose these variables to client bundles or browser APIs.
- Required server-side variables are one complete REST URL/token pair and the existing gateway `BACKEND_SHARED_SECRET`; optional `REDIS_KEY_PREFIX` distinguishes deployment/environment namespaces. Never log variable values, authorization headers, full REST requests, or Redis command arguments containing user identifiers.

#### Key namespace and operation model

Use a versioned prefix such as `lb:v1:<environment>:` where `<environment>` is a normalized deployment scope (for example `production` or `preview`). Keys contain no raw IP, authorization token, chat content, or other sensitive identifier. Hash client IPs with a keyed/server-only HMAC or a stable one-way digest before using them in rate-limit keys; ensure preview and production never share a namespace.

| State | Example key | TTL and lifecycle | Atomicity / use |
| --- | --- | --- | --- |
| Rate-limit bucket | `lb:v1:<env>:rate:<client-key-hash>` | 1 hour idle expiry, refreshed atomically on use | One Lua `EVAL` per rate-limited request atomically refills, consumes, and sets/refreshes expiry. Never implement as separate `GET` then `SET`. |
| Backend health | `lb:v1:<env>:backend:<id>:health` | 120-second freshness TTL; successful bounded probes refresh it; expiry means `UNKNOWN`, never implicitly healthy | Store status, `checkedAt`, duration, and source in a compact value. Read all configured backend health keys with one `MGET`/equivalent REST request. |
| Circuit breaker | `lb:v1:<env>:backend:<id>:circuit` | 24-hour safety TTL, refreshed on transition/update; open cooldown initially 30 seconds; expired record means `UNKNOWN` and requires a probe | A Lua script atomically increments failures, transitions CLOSED→OPEN at threshold, permits only one HALF_OPEN probe after cooldown, and closes after a successful probe. Success/failure updates must compare expected state/lease token to avoid racing stale invocations. Thresholds/cooldowns are initial tuning values, not final production SLOs. |
| Round-robin counter (optional) | `lb:v1:<env>:scheduler:<pool>:rr` | No TTL while configuration is stable; namespace/version changes rotate/reset it | Redis `INCR` is atomic across instances. One `INCR` per selection, then modulo the stable ordered eligible set. Prefer random selection if strict round-robin is not required to avoid this request. |
| Probe lease | `lb:v1:<env>:lock:probe:<id>` | 10-second lease initially; set with `NX` and `PX`; must exceed the bounded probe timeout with small cleanup margin | Unique random owner token. Release with Lua compare-token-and-`DEL`; never unconditional delete. Expiry handles crashes/terminated Functions. Duplicate scheduled triggers that lose the lease do not probe or mutate state. |
| In-flight backend lease (only if least-connections is later approved) | `lb:v1:<env>:lease:<backend>:<request-id>` plus `lb:v1:<env>:leases:<backend>` index | 60-second lease initially, renewed only for a progressing stream; removal on completion/disconnect; TTL is crash recovery | Exact least-connections needs atomic lease creation/removal, expiry pruning, and count/selection in a script. If this complexity is not implemented and stress-tested, least-connections is unsupported on Vercel; use random or round-robin instead. |

All TTL values are proposed starting values and require concurrency/latency tests before implementation. Configure them centrally. Health TTL must be short enough to exclude stale backends; a TTL expiry is unknown, not a healthy state. Redis expiry performs normal key cleanup; no background cleanup interval or full-keyspace `KEYS` scan is required. Any lease index must remove expired members atomically during its bounded count/selection operation or use a data structure with supported expiry semantics.

#### Request-path Redis budget and consistency

- Required rate limiting costs one REST call per request: a single atomic script handles refill, consume, and expiry. If Vercel edge/platform rate limiting is later approved, this Redis operation may be removable, but do not assume that is configured.
- Backend eligibility and circuit state are read together in one `MGET` over the small configured backend set, not one request per backend. Do not cache health, circuit, or rate-limit decisions for routing; caching could conceal a newly opened circuit or expired health record. Static backend configuration and algorithm settings can be cached because they are immutable for a deployment.
- Mutate circuit state only on upstream failures, probe outcomes, or explicit half-open transitions, not on every successful chatbot response. Successful health probes refresh health TTL; ordinary successes need not perform a separate write unless a future health policy explicitly requires it.
- Strict round-robin adds one atomic `INCR` request per selection. Random selection from the Redis-read eligible set avoids this extra round trip and is the preferred default unless the existing algorithm contract requires strict rotation.
- Do not use a REST pipeline when multiple commands must be indivisible: Upstash documents pipelines as non-atomic. Use one Lua script or an atomic transaction for coupled state transitions. Treat each request's Redis budget and bytes as a cost to measure; avoid independent GET/SET/EXPIRE sequences.
- For unknown/stale health, use the probe lease to allow only one bounded probe per backend. Other invocations may choose another fresh-healthy backend; if none exists or Redis cannot coordinate the probe, return `503 Service Unavailable` rather than stampeding all backends.

#### Redis outage policy

- No process-local fallback may be presented as globally coordinated. If Redis is unavailable or times out, fail closed for distributed rate limiting and routing decisions that require shared health/circuit state. Return a bounded `503 Service Unavailable` response with a generic dependency-unavailable message; do not expose Redis endpoint, token, or provider error details.
- Do not forward a chatbot request when rate-limit evaluation cannot be performed. Do not treat unknown/stale backend state as healthy, and do not route around an OPEN circuit using local memory. Existing in-flight streams may continue; if Redis fails mid-request, allow the already-selected upstream stream to complete unless its own connection fails, and do not begin new globally coordinated attempts.
- The public gateway health route must remain reachable without internal frontend auth and report the Redis dependency as degraded (and an appropriate non-healthy status) when it cannot read coordination state. It must not claim all backends healthy.
- Restore normal handling automatically when Redis responds again; expired keys remain unknown and are re-established through bounded probes. Log only sanitized error class/request correlation data, never credentials or Redis URLs.

#### Neon boundary

Neon PostgreSQL remains exclusively for the existing chatbot data and RAG knowledge base. Do not add gateway rate limits, health records, circuits, scheduler counters, or locks to Neon. Do not change Neon schema, connection settings, Prisma configuration, or the chatbot repository. This decision removes Neon from gateway shared-state coordination.

- Health and circuit records need timestamps, TTLs, bounded writes, and safe cold-start behavior. A cold instance must not initialize all backends as healthy merely because its local registry is new.
- Keep configuration immutable per invocation where possible. Do not mutate shared module objects to represent request-specific state.

## Exact files to change after approval

| File | Proposed change |
| --- | --- |
| `src/index.js` | New Vercel-recognized Express entrypoint that default-exports the import-safe app from `src/app.js`; use zero-configuration framework discovery. |
| `src/app.js` | New module containing the Express app, middleware, public gateway health route, proxy route, and (if Cron is selected) a bounded health-probe route; importing it must not listen or start timers. |
| `src/server/index.js` | Keep as the local-only development listener importing `src/app.js`; it is the only module that calls `app.listen()`. |
| `src/app.js` | New module containing the Express app, middleware, public gateway health route, proxy route, and (if Cron is selected) a bounded health-probe route; importing it must not listen or start timers. |
| `vercel.json` | Add only if project configuration is needed, for example the selected Cron schedule or an explicit function `maxDuration`; no custom routing wrapper is proposed by default. |
| `src/config/index.js` | Remove the insecure secret fallback; validate required production configuration and resolve one server-only Upstash REST credential pair with explicit conflict/partial-pair handling. |
| `src/proxy/proxyHandler.js` | Remove client-side internal-secret validation; strip any client-supplied internal auth header and overwrite it with the server secret upstream. Preserve path checks, SSRF validation, and response streaming. Make retries safe for streamed/non-idempotent requests and fit within duration limits. |
| `src/core/backendRegistry.js` | Keep and strengthen backend URL validation; reject invalid configured targets. Replace authoritative local health/circuit state with Upstash-backed health records and atomic circuit transitions. |
| `src/core/scheduler.js` | Remove process-local round-robin/least-connection assumptions; default to random selection or use an Upstash atomic `INCR` if strict round-robin is retained. Least-connections is unsupported unless implemented using expiring distributed leases. |
| `src/health/healthChecker.js` | Replace interval lifecycle with a callable bounded probe operation using Upstash health/circuit records and expiring probe leases; no timer starts on import. |
| `src/security/rateLimiter.js` | Replace the process-local `Map` with an atomic Upstash REST script for distributed token-bucket decisions. |
| `package.json` | Add the official `@upstash/redis` dependency and local validation scripts; keep existing test scripts available and extend them. |
| `tests/integration/phase2.test.js`, `tests/integration/phase2_hardening.test.js`, `tests/integration/phase3_algorithms.test.js`, `tests/integration/phase4_proxy.test.js`, `tests/integration/phase6_security.test.js`, `tests/integration/phase7_load_testing.test.js` | Update legacy expectations and add tests for Vercel handler import, client-secret stripping, server-side injection, state-store behavior, bounds, and streaming. Preserve existing route and response-contract assertions. |
| `docs/ARCHITECTURE.md` | Align the deployment and state model with Vercel-only application deployments; do not make changes to the chatbot repository. |
| `.env.example` | Document one supported server-side Upstash REST variable pair and gateway secrets using placeholders only; never add real credentials. |

Implementation should keep the change to this repository. It must not alter production Vercel settings or variables as part of coding or testing.

## Security changes

- Treat `X-Internal-Service-Auth` strictly as gateway-to-backend authentication. Frontend clients do not send it, CORS does not advertise it, and the gateway deletes any client-supplied value before setting its own value on the upstream request. Never return or log the secret.
- In production, fail startup/invocation closed with a clear configuration error if `BACKEND_SHARED_SECRET` is missing or empty. Do not supply a built-in fallback. Local tests must inject an explicit test-only secret.
- Keep the public gateway health route outside frontend internal-auth checks. If backend health endpoints require the secret, only the server-side probe/proxy adds it.
- Preserve the existing path traversal checks and production restrictions on protocols, credentials, localhost, private, loopback, and link-local destinations. Validate every configured backend and refuse to serve traffic if its target is invalid. Constrain destinations to the configured backend allowlist; validate DNS-resolved addresses and re-check redirects, or disable redirects for upstream requests, so a valid-looking hostname cannot redirect to a prohibited target. Do not weaken development tests that intentionally use local mock servers.
- Do not trust client-supplied forwarding headers as authoritative identity. Use Vercel's trusted request metadata/proxy chain deliberately, sanitize `X-Forwarded-For` and `X-Real-IP`, and configure Express proxy trust narrowly.
- Protect the scheduled probe endpoint with Vercel Cron authorization/secret verification (and constant-time comparison where applicable); it must not expose internal state mutations to public callers.

## Payload and streaming limitations

- Keep Vercel's standard **4.5 MB request-body limit** as the architecture default. Vercel announced a **20 MiB request-body Public Beta on November 20, 2026**; enabling it requires `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1`, Fluid Compute, and **4 GB Performance memory** (on eligible Pro/Enterprise projects). This is plan- and project-dependent and is not an architectural prerequisite. Requests larger than the active platform ingress limit are rejected by Vercel with HTTP **413** (`FUNCTION_PAYLOAD_TOO_LARGE`) before Express can handle them; application/parser limits should also return a clear 413 for bodies that reach the Function but exceed the application's smaller limit.
- The 20 MiB beta does not remove platform constraints and is not a substitute for object storage. For future large uploads, consider direct-to-object-storage uploads using short-lived scoped upload authorization, then send only the resulting object reference through the chatbot API. That is a future option only: do not implement R2 or Vercel Blob integration in this phase.
- The non-streamed response-body limit is also documented as **4.5 MB**. Vercel exempts streamed responses from that response-size cap. Preserve the existing chatbot JSON request/response contract and body shape for `POST /api/v1/tutor/chat`; do not convert it to SSE or change its response format. For any future route whose contract explicitly streams, pipe the upstream Node stream with backpressure and preserve content type/status/headers as allowed; do not JSON-parse, buffer, or serialize SSE/binary data.
- Keep distinct timeout controls instead of a single short total Axios timeout: (1) **connection timeout** bounds DNS/TCP/TLS establishment; (2) **response-start timeout** bounds waiting for upstream response headers/first byte; (3) **idle timeout** bounds the gap between stream chunks and should reset on progress (SSE heartbeat chunks can keep a stream active); and (4) **Function `maxDuration`** is the hard wall-clock cap for the entire invocation, including time spent sending the response. Set the first three to values appropriate to the route and require their combined work to fit within the selected Function duration. A slow but progressing stream must not be killed by a fixed 30-second total proxy timeout, but no HTTP connection can outlive Vercel's Function maximum duration.
- Vercel's June 2026 duration announcement allows Pro/Enterprise Functions up to **30 minutes** under the extended-duration beta. The generally available maximum is **800 seconds** for Pro/Enterprise; durations above 800 seconds and up to 1,800 seconds are beta and require supported runtimes/configuration and project eligibility. Hobby's documented maximum is 300 seconds. Do not assume plan, Fluid Compute, runtime eligibility, or beta access; use a conservative duration until confirmed. Function `maxDuration` is not a guarantee that every client, intermediary, or upstream HTTP connection stays open that long: HTTP protocol and network idle limits remain independent. For HTTP/1.1 streams, send periodic progress/heartbeat data where the protocol contract allows; test the actual Vercel path and clients.
- On client disconnect, abort/cancel the upstream request and stream, stop timers, and release any distributed lease exactly once. Do not retry after response headers or stream bytes have begun. Never retry a non-idempotent chatbot POST; if a future idempotent route retries, permit it only before any downstream response has started and within the remaining Function time budget.

## Testing plan

1. Run existing integration suites after updating their security assumptions. The current phase 6 and phase 4 helpers explicitly send `X-Internal-Service-Auth`; change tests to omit it from the client and assert that the mock backend receives the configured test secret.
2. Add function-entry tests that import `src/index.js` without opening a listening socket or starting intervals, and verify local `npm start` still serves the same routes. Use `vercel dev` to verify zero-configuration Express discovery and the routes without deploying.
3. Test `POST /api/v1/tutor/chat` and representative existing `/api/v1/*` routes for unchanged method/path/query/body forwarding, status codes, JSON shape, relevant headers, and no secret leakage. Verify both public `/api/v1/gateway/health` and `/api/v1/health` work without frontend internal authentication, and that proxied `/api/v1/health` receives the gateway-injected backend secret.
4. Test upstream SSE and binary streaming with chunk timing, backpressure, client disconnect/abort, error before headers, and no retry after headers have been sent.
5. Test payload boundaries at the assumed 4.5 MB limit, 413 behavior, JSON and raw/multipart forwarding, and connection, response-start, and idle timeouts independently from the configured `maxDuration`. Do not enable or depend on the 20 MiB beta for this architecture validation.
6. Test SSRF validation for localhost, IPv4/IPv6 loopback, private/link-local/metadata addresses, URL credentials, invalid protocols, encoded traversal, DNS resolving to prohibited addresses, and redirects to prohibited destinations; ensure invalid configured backends are not selected.
7. Test Upstash Redis outage behavior for rate limiting, routing, public health, and in-flight streams; verify there is no process-local fallback. Test concurrent atomic rate-limit consumption across many simulated Function instances, circuit transitions under racing success/failure observations, health and circuit TTL expiry, stale/missing state, strict round-robin `INCR` uniqueness if retained, and random routing if selected instead.
8. Test probe-lock `SET NX PX` contention, expiry after simulated Function termination, owner-token compare-and-delete release, duplicated/delayed probes, and lease renewal/expiry. If least-connections is implemented, test distributed lease expiry, disconnect cleanup, concurrent selection, and stale lease pruning; otherwise assert that the algorithm is rejected/disabled.
9. Run multi-instance tests with independently initialized app/handler modules against one test Redis instance to verify shared state and avoid accidental reliance on module memory. Test Redis REST timeout/error handling, credential-pair validation, environment-key precedence, sanitized logging, and recovery after Redis returns.
10. Run `vercel dev` or the supported local Vercel runtime against test-only environment values and mock backends. Verify zero-configuration entrypoint discovery, health endpoint access, streamed SSE, and configured duration behavior. This is local validation only; do not link, deploy, or modify any Vercel project.
11. Keep Neon schema and connection configuration untouched; verify Neon is used only by the existing chatbot/RAG system, and no test or implementation requires R2/Blob or changes outside this repository.

## Decisions requiring approval

- Upstash Redis is selected. Marketplace linking/database provisioning is a separate operator action and has not been performed; confirm the selected database and service plan before setup.
- Confirm whether strict round-robin is a required public behavior. If not, random selection is the lower-request-cost default; if yes, retain the shared `INCR` counter.
- Confirm whether `least-connections` should be omitted (recommended) or separately implemented with expiring distributed leases and the associated extra Redis operations.
- Review the proposed initial TTLs and thresholds during implementation/testing: limiter idle expiry 1 hour, health freshness 120 seconds, circuit record safety TTL 24 hours, open cooldown 30 seconds, probe lease 10 seconds, and optional in-flight lease 60 seconds. These are tunable starting values, not production SLOs.
- Confirm whether Vercel Cron will be used for scheduled probes. If selected, approve the health-probe route and schedule; the authorization secret must be set server-side and the cadence must fit the actual plan.
- Confirm the policy for conflicting complete Upstash/KV environment pairs (they must match) and whether deployment-specific `REDIS_KEY_PREFIX` will be set explicitly.
- The proposed Redis-unavailable policy is fail closed with bounded `503` for new requests requiring rate-limit or routing coordination; existing upstream streams may complete. Confirm this availability tradeoff before implementation.
- Separately approve any future direct-to-object-storage design and provider. R2/Blob is not part of this proposal.
- Confirm the intended public route/auth behavior for the existing chatbot API and whether any client-facing authentication other than the internal shared secret applies. The internal shared secret itself must remain server-to-server only.

## Assumptions dependent on Vercel plan

- Cron cadence: Hobby is once daily with per-hour precision (up to 59 minutes variance); Pro/Enterprise support once per minute with per-minute precision. The plan is unknown, so no timely health-detection interval is assumed.
- Function duration: Hobby maximum is documented as 300 seconds; Pro/Enterprise generally available maximum is 800 seconds. Up to 1,800 seconds (30 minutes) is an extended beta above 800 seconds and depends on runtime/project eligibility and configuration. No extended duration is assumed.
- 20 MiB request payloads: Public Beta only, requiring `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1`, Fluid Compute, and 4 GB Performance memory on eligible Pro/Enterprise projects. The architecture assumes the standard 4.5 MB body limit.
- Function/runtime configuration, Fluid Compute availability, scheduling configuration, and actual HTTP/proxy/stream idle behavior must be verified for the target project before choosing production timeout values. This document does not inspect or change Vercel projects.

## Vercel references

- [Express on Vercel](https://vercel.com/docs/frameworks/backend/express) describes zero-configuration discovery, recognized app entrypoints, default app exports, and `vercel dev`.
- [Cron Jobs usage and pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing) documents plan-specific scheduling frequency and precision.
- [Function duration configuration](https://vercel.com/docs/functions/configuring-functions/duration) documents current duration limits and the extended-duration beta.
- [Function limitations](https://vercel.com/docs/functions/limitations) documents request and response payload limits, including the 20 MiB Public Beta requirements.
- [Upstash Redis TypeScript SDK](https://upstash.com/docs/redis/sdks/ts/overview) documents the HTTP/REST client for serverless runtimes; [REST API](https://upstash.com/docs/redis/features/restapi) documents commands, transactions, scripts, and non-atomic pipeline semantics.
- [Connect with `@upstash/redis`](https://upstash.com/docs/redis/howto/connect-with-upstash-redis) documents `Redis.fromEnv()` for the Upstash environment variables and the `{ url, token }` constructor.
- [Upstash on Vercel Marketplace](https://vercel.com/marketplace/upstash) documents linking an existing database or selecting a database through the integration and provisioning project environment variables.

## Completion status

Upstash Redis is the selected global shared-state provider. Neon remains exclusively for the existing chatbot data and RAG knowledge base; do not change its schema or connection configuration. No implementation or deployment has been performed. No application code, tests, package manifest, Vercel configuration, environment variables, Marketplace integration, Redis database, production project, Neon database, chatbot repository, or object-storage integration has been changed. Stop here and wait for approval before implementation or operational setup.
