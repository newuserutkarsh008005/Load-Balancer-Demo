# ARCHITECTURE — Distributed Load Balancer for Vercel-Hosted Chatbot Backends

## 1. Executive Summary & Topology

This document outlines the target architecture for upgrading the **Load-Balancer-Demo** project into a production-grade, distributed HTTP load balancer designed to proxy incoming traffic across **eight independently deployed Vercel instances** of the `aiChatbotIITM` repository.

Unlike the legacy local demo architecture (which ran four Express servers locally on ports 4001–4004), the new architecture treats the load balancer as a central ingress gateway interfacing with cloud-hosted serverless backends (`*.vercel.app`), all sharing a single backend database (Neon PostgreSQL) and RAG knowledge base.

### System Topology

```text
                 [ Clients / Web / Mobile ]
                             |
                             v
               +---------------------------+
               |  Central Load Balancer    |
               |  (Ingress Gateway / VM)   |
               +---------------------------+
                 |                         |
                 |-- Security Middleware   |
                 |-- Token Bucket Rate Limiter
                 |-- Health Checker        |
                 |-- Circuit Breaker       |
                 |-- Load-Balancing Engine |
                 |                         |
        +--------+--------+----------------+--------+
        |                 |                         |
        v                 v                         v
  +-------------+   +-------------+           +-------------+
  | Vercel S1   |   | Vercel S2   |   ...     | Vercel S8   |
  | (Deployment)|   | (Deployment)|           | (Deployment)|
  +-------------+   +-------------+           +-------------+
        |                 |                         |
        +-----------------+-------------------------+
                          |
             +------------+------------+
             |                         |
             v                         v
     [ Neon PostgreSQL ]     [ Object Storage / S3 ]
     (Shared DB & RAG)       (Uploaded Documents)
```

---

## 2. Configuration & Environment Design

All backend URLs, health-check paths, timeouts, and authentication tokens must be externalized via environment variables (`.env`). No backend destinations or secrets are hardcoded.

### Environment Variable Schema (`.env.example`)

```env
# Load Balancer Server Config
PORT=3000
NODE_ENV=production

# Security & Rate Limiter
RATE_LIMIT_CAPACITY=200
RATE_LIMIT_REFILL_RATE=3
REQUEST_BODY_LIMIT=1mb

# Shared Backend Authentication Secret
BACKEND_SHARED_SECRET=your-secure-internal-shared-secret-key

# Eight Vercel-Hosted Chatbot Backend URLs (Plain URLs without Markdown)
BACKEND_1_URL=https://ai-chatbot-iitm-server-1.vercel.app
BACKEND_2_URL=https://ai-chatbot-iitm-server-2.vercel.app
BACKEND_3_URL=https://ai-chatbot-iitm-server-3.vercel.app
BACKEND_4_URL=https://ai-chatbot-iitm-server-4.vercel.app
BACKEND_5_URL=https://ai-chatbot-iitm-server-5.vercel.app
BACKEND_6_URL=https://ai-chatbot-iitm-server-6.vercel.app
BACKEND_7_URL=https://ai-chatbot-iitm-server-7.vercel.app
BACKEND_8_URL=https://ai-chatbot-iitm-server-8.vercel.app

# Health Check Configuration
HEALTH_CHECK_INTERVAL=30000
HEALTH_CHECK_TIMEOUT=5000
HEALTH_CHECK_PATH=/api/v1/health
FAILURE_THRESHOLD=3
RECOVERY_THRESHOLD=2
```

---

## 3. Request Lifecycle

When a client sends a request to the load balancer:

1. **Ingress & Security Headers**: Request arrives at the load balancer gateway. Security headers (Helmet) are applied, and request IDs (`x-request-id`) are injected.
2. **IP Resolution & Rate Limiting**: Client IP is resolved securely (respecting trusted proxy headers). Token bucket rate limiter checks capacity; if exceeded, returns `HTTP 429 Too Many Requests` with `Retry-After`.
3. **Request Validation**: Payload size limits, content-type checks, and path normalization are executed to prevent path traversal and malformed payloads.
4. **Backend Scheduler**: The load-balancing algorithm (Round Robin, Random, or Least Connections) selects the next available healthy backend from the registry, respecting circuit breaker states.
5. **Proxy Forwarding**: 
   - Preserves HTTP method, query parameters, and JSON/multipart body.
   - Forwards client headers while stripping hop-by-hop headers and untrusted forwarding headers.
   - Attaches the internal shared secret header (`X-Internal-Service-Auth: <BACKEND_SHARED_SECRET>`) to verify requests originate exclusively from the authorized load balancer.
   - Supports streaming responses (Server-Sent Events / Chunked transfer encoding) for LLM token generation.
6. **Response & Error Handling**: 
   - Returns successful responses to the client.
   - On connection failure, timeout, or upstream 5xx errors, triggers reactive failure detection, updates backend health status, trips circuit breaker if necessary, and either fails over or returns `HTTP 502 Bad Gateway`.

---

## 4. Chatbot Health Endpoint Integration (`/api/v1/health`)

- **Corrected Endpoint**: The health-check path across all eight Vercel deployments is explicitly `/api/v1/health` (matching the `aiChatbotIITM` repository contract).
- **Backend Validation of Shared Secret**: To prevent unauthorized direct access to Vercel deployments, all eight Vercel instances must validate incoming requests for the presence and validity of `X-Internal-Service-Auth` header matching `BACKEND_SHARED_SECRET`.
- **Chatbot Repository Configuration Changes**:
  - Each of the 8 Vercel projects must have `BACKEND_SHARED_SECRET` configured in its Vercel Environment Variables.
  - An ingress authentication middleware or guard in `aiChatbotIITM` checks:
    ```javascript
    const authHeader = req.headers['x-internal-service-auth'];
    if (!authHeader || authHeader !== process.env.BACKEND_SHARED_SECRET) {
      return res.status(403).json({ error: 'Forbidden: Direct access not allowed' });
    }
    ```
  - The health endpoint `/api/v1/health` returns operational status, database connectivity status (Neon PostgreSQL), and Gemini/Groq API connectivity status.

---

## 5. Load Balancer Hosting Model & Stateless Operation

- **Hosting Constraint**: Because the load balancer may be hosted on serverless platforms (like Vercel) or persistent infrastructure (like a VPS/VM), **persistent background timers (e.g., `setInterval` for health checks) and process-local memory state must not be solely relied upon**.
- **Recommended Model**: Deploy the load balancer on a persistent container or VM instance (e.g., AWS EC2, DigitalOcean, Render, or Docker container) where long-lived background timers (`setInterval` / cron health monitors) can run reliably.
- **Distributed State Coordination**: If multiple load balancer replicas are deployed behind an outer DNS/cloud load balancer, process-local state (like Round Robin index counters and token bucket rate limiters) would drift. 
  - *Mitigation*: Global state (backend health status, circuit breaker states, and rate-limiting counters) can optionally be offloaded to an external fast data store (e.g., Redis or Neon PostgreSQL) or synchronized via atomic counters. For single-instance enterprise gateway deployments, process-memory stores with periodic heartbeats suffice.

---

## 6. Load-Balancing Algorithms & Serverless Accuracy

1. **Round Robin**: 
   - *Serverless Challenge*: Vercel serverless functions scale up/down dynamically and suffer from cold starts. Round robin distributing requests purely by index does not account for serverless instance scaling or cold-start latency.
   - *Mitigation*: Combined with active health checks and circuit breakers, unhealthy or cold-starting nodes experiencing timeouts are bypassed.
2. **Random**: Uniform random selection among healthy backends.
3. **Least Connections**: 
   - Tracks active inflight requests per backend URL. In a single-instance load balancer gateway, this correctly routes traffic to the backend handling the fewest concurrent requests. In multi-instance LB deployments, Redis atomic increments (`INCR / DECR`) maintain accurate cross-instance connection counts.

---

## 7. Safe Retry Semantics & Idempotency

- **Idempotency Rule**: **Never blindly retry mutating HTTP methods (POST, PUT, PATCH, DELETE)** such as chat message submissions (`POST /api/v1/chat`), as retrying a non-idempotent request could result in duplicate AI LLM generations, duplicate database writes, and billing spikes on Gemini/Groq APIs.
- **Idempotency Implementation**:
  - Idempotent requests (GET, HEAD, OPTIONS) are safe to retry on failure or failover to another healthy backend.
  - Non-idempotent requests (POST, PUT, PATCH, DELETE) that fail due to upstream connection drop or timeout must return `HTTP 502 Bad Gateway` immediately to the client accompanied by an idempotency error message, requiring the client to resend with an `Idempotency-Key` header if deduplication is required.

---

## 8. Document Storage Architecture (Replacing Local Filesystem)

- **Vercel Ephemeral Filesystem Limitation**: Vercel serverless functions have a read-only ephemeral filesystem (`/tmp` is ephemeral and non-shared). Local file uploads cannot be stored on disk across invocations or shared across the 8 Vercel deployments.
- **Durable Shared Object Storage Solution**:
  - All user-uploaded documents and RAG files must be stored in a durable cloud object storage service (e.g., **AWS S3**, **Cloudflare R2**, or **Vercel Blob**).
  - When a document is uploaded via the load balancer/chatbot, it is streamed directly to Object Storage.
  - The object storage URL / reference key is stored in the shared **Neon PostgreSQL** database.
  - All 8 Vercel backend instances retrieve and index documents from the shared object store and Neon database, ensuring absolute consistency across all backend replicas.

---

## 9. Security Architecture

- **SSRF Prevention**: Strict allowlist validation of backend URLs against the configured `BACKEND_1_URL` through `BACKEND_8_URL` environment variables. Unrecognized destinations are strictly rejected.
- **Internal Authentication**: Mandatory `X-Internal-Service-Auth` header verification on all proxied traffic.
- **Input Sanitization**: Request body size limits (1MB), path normalization, and strict CORS policies.
- **Headers Control**: Removal of untrusted `X-Forwarded-For` injection and hop-by-hop headers (`Connection`, `Keep-Alive`, `Proxy-Authenticate`, etc.).

---

## 10. Directory Structure

```
src/
  config/
    index.js
  core/
    loadBalancer.js
    backendRegistry.js
    scheduler.js
  algorithms/
    roundRobin.js
    random.js
    leastConnections.js
  health/
    healthChecker.js
    healthMonitor.js
  proxy/
    proxyHandler.js
  security/
    rateLimiter.js
    securityHeaders.js
    requestValidation.js
    ipResolver.js
  middleware/
    errorHandler.js
    requestLogger.js
    requestId.js
  observability/
    metrics.js
    logger.js
  shutdown/
    gracefulShutdown.js
  server/
    index.js

tests/
  unit/
  integration/
  security/
  load/

docs/
  INITIAL_AUDIT.md
  ARCHITECTURE.md
  SECURITY.md
  THREAT_MODEL.md
  TESTING.md
  BENCHMARKS.md
```

---

## 11. Next Steps

Upon your approval of this updated architecture document (`docs/ARCHITECTURE.md`), we will proceed to **Phase 2 — Eight-backend configuration and client-facing integration setup**.
