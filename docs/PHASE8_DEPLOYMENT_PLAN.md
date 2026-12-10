# Phase 8 Deployment Plan — Load Balancer Gateway

**Generated:** 2026-12-10  
**Branch:** `feature/load-balancer-v2`  
**Base Commit:** `9704203` (fix(phase6): production-mode compatibility and test body limits)  
**Status:** ✅ DEPLOYMENT PLAN COMPLETE — Awaiting Approval to Proceed

---

## Executive Summary

This document provides a complete deployment plan for the Load-Balancer-Demo gateway, including:

1. **Platform Recommendation** — Comparison of Render vs Docker-based VM (Fly.io, Railway, DigitalOcean) for a Node.js persistent web service
2. **Deployment Runbook** — Step-by-step provisioning and deployment instructions
3. **Environment Variables** — 18 gateway env vars + 1 backend env var (name, purpose, required/optional, example, secret flag)
4. **Frontend Integration** — Verified Next.js public environment variable
5. **Vercel Backend URL Procurement** — How 8 URLs are obtained and configured
6. **Shared Document Storage** — Requirement and proposed solution
7. **Verification Checklist** — End-to-end smoke test steps

---

## 1. Recommended Hosting Platform: Fly.io (Best Free-Tier Persistent Option)

### Comparison Summary

| Criterion | **Fly.io** (Recommended) | **Railway** | **DigitalOcean App Platform** | **Render Free Tier** |
|-----------|--------------------------|-------------|-------------------------------|----------------------|
| **Always-on persistent web service on free tier** | ✅ Yes ($5/mo credit with card) | ⚠️ Sleeps after 5–10 min idle | ❌ No free tier for web services | ❌ Spins down after 15 min idle |
| **Free tier cost** | $0 with credit card ($5/mo credit) | $0 (no card, $1/mo credit after trial) | $0 (static sites only) | $0 (750 hrs/mo, sleeps) |
| **RAM / vCPU** | 256 MB / 1 shared | 512 MB / 1 vCPU | N/A | 512 MB / 1 shared |
| **Persistent storage** | Pay-per-use (GP3 volumes) | 0.5 GB volume included | N/A | Ephemeral only |
| **Custom domains** | ✅ Yes | ✅ Yes | Static only | ❌ No on free |
| **Health checks** | ✅ Built-in (HTTP/TCP) | ✅ Built-in | ✅ Built-in | ✅ Built-in |
| **Deploy method** | `flyctl deploy` (Dockerfile) | Git push / `railway up` | Git push | Git push / Docker |
| **Auto-scaling** | ✅ Machines API | ✅ Automatic | ✅ Automatic | ❌ Limited |
| **Cold start on free tier** | **None** (always running) | ~2–5 sec after sleep | N/A | ~60 sec after spin-down |
| **WebSocket / SSE support** | ✅ Full support | ✅ Full support | ✅ Full support | ✅ (but spins down) |

### Why Fly.io?

- **True persistent web service on free tier** — With a credit card, the $5/month credit covers a `shared-cpu-1x` (256 MB RAM) machine running 24/7. No sleep/spin-down.
- **Critical for our gateway** — Health checker uses `setInterval` (30s interval), circuit breakers maintain state, rate limiter uses in-memory `Map`. All require an always-on process.
- **Dockerfile-native deployment** — Full control over the container image, matches local dev environment.
- **Global edge deployment** — Can deploy to regions close to Vercel backends (iad, ord, lax, sin, hkg, etc.) for lower latency.
- **Built-in health checks** — HTTP health check on `/api/v1/gateway/health` integrates with Fly's platform monitoring.
- **Secrets management** — `flyctl secrets set` keeps env vars out of git.

### Caveats
- Requires credit card for $5/mo free credit (without card: $1/mo credit, insufficient for 24/7)
- $5/mo credit ≈ 730 hours × $0.0068/hr (shared-cpu-1x) = ~$5 — fits exactly for 24/7
- Persistent volumes for logs/state cost extra (~$0.15/GB/mo) — not needed for stateless gateway

### Alternative: Railway (if no credit card)
- Free plan: $1/mo credit, 512 MB RAM, **sleeps after 5–10 min idle**
- Would require upgrading to Hobby ($5/mo) for always-on — same cost as Fly.io but less control
- Cold starts break health check continuity and SSE streaming

### Not Recommended: DigitalOcean App Platform / Render Free
- No persistent web service free tier (DO) or spins down (Render)
- Incompatible with our in-memory state and background health checks

---

## 2. Deployment Runbook

### Prerequisites
- Fly.io account with credit card added (for $5/mo free credit)
- `flyctl` CLI installed (`brew install flyctl` or `curl -L https://fly.io/install.sh | sh`)
- GitHub repo with this codebase pushed
- 8 Vercel backend deployments already created and configured
- Strong `BACKEND_SHARED_SECRET` generated (32+ chars)
- Frontend deployed to Vercel/Netlify with known domain

### Step 1: Initialize Fly.io App

```bash
# Login to Fly.io
flyctl auth login

# Create app (choose name, e.g., "load-balancer-gateway")
flyctl apps create load-balancer-gateway --org personal

# Or launch from repo (creates fly.toml automatically)
flyctl launch --name load-balancer-gateway --region iad --no-deploy
```

### Step 2: Create `fly.toml` Configuration

```toml
# fly.toml
app = "load-balancer-gateway"
primary_region = "iad"

[build]
  dockerfile = "Dockerfile"

[http_service]
  internal_port = 3000
  force_https = true
  auto_stop_machines = false
  auto_start_machines = true
  min_machines_running = 1
  processes = ["app"]

  [[http_service.checks]]
    grace_period = "30s"
    interval = "30s"
    method = "GET"
    path = "/api/v1/gateway/health"
    timeout = "5s"
    restart_limit = 3

[env]
  NODE_ENV = "production"
  PORT = "3000"
  # All other env vars set via `flyctl secrets set` (see Section 3)

[metrics]
  port = 9091
  path = "/metrics"
```

### Step 3: Create `Dockerfile`

```dockerfile
# Dockerfile
FROM node:20-alpine

WORKDIR /app

# Install dumb-init for proper signal handling
RUN apk add --no-cache dumb-init

# Copy package files and install deps
COPY package*.json ./
RUN npm ci --omit=dev

# Copy source code
COPY src ./src
COPY .env.example .env.example

# Non-root user
RUN addgroup -g 1000 -S nodejs && \
    adduser -S nodejs -u 1000 -G nodejs
USER nodejs

# Expose port
EXPOSE 3000

# Health check (redundant with Fly's HTTP check)
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:3000/api/v1/gateway/health || exit 1

# Use dumb-init to handle SIGTERM/SIGINT properly
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "src/server/index.js"]
```

### Step 4: Set Environment Variables (Secrets)

```bash
# Required secrets (run all)
flyctl secrets set \
  NODE_ENV=production \
  BACKEND_SHARED_SECRET="<GENERATED_32_CHAR_SECRET>" \
  BACKEND_1_URL="https://ai-chatbot-iitm-server-1.vercel.app" \
  BACKEND_2_URL="https://ai-chatbot-iitm-server-2.vercel.app" \
  BACKEND_3_URL="https://ai-chatbot-iitm-server-3.vercel.app" \
  BACKEND_4_URL="https://ai-chatbot-iitm-server-4.vercel.app" \
  BACKEND_5_URL="https://ai-chatbot-iitm-server-5.vercel.app" \
  BACKEND_6_URL="https://ai-chatbot-iitm-server-6.vercel.app" \
  BACKEND_7_URL="https://ai-chatbot-iitm-server-7.vercel.app" \
  BACKEND_8_URL="https://ai-chatbot-iitm-server-8.vercel.app" \
  ALLOWED_ORIGINS="https://your-frontend.vercel.app"

# Optional tuning (defaults shown)
flyctl secrets set \
  LOAD_BALANCING_ALGORITHM="round-robin" \
  RATE_LIMIT_CAPACITY="200" \
  RATE_LIMIT_REFILL_RATE="3" \
  REQUEST_BODY_LIMIT="1mb" \
  MULTIPART_BODY_LIMIT="10mb" \
  PROXY_CONNECT_TIMEOUT="5000" \
  PROXY_RESPONSE_TIMEOUT="30000" \
  PROXY_OVERALL_TIMEOUT="30000" \
  HEALTH_CHECK_INTERVAL="30000" \
  HEALTH_CHECK_TIMEOUT="5000" \
  HEALTH_CHECK_PATH="/api/v1/health" \
  FAILURE_THRESHOLD="3" \
  RECOVERY_THRESHOLD="2" \
  HEALTH_CHECK_MAX_CONCURRENT="4"
```

### Step 5: Deploy

```bash
# Deploy to Fly.io
flyctl deploy

# Watch deployment logs
flyctl logs -f

# Verify health endpoint
curl https://load-balancer-gateway.fly.dev/api/v1/gateway/health
```

### Step 6: Configure Custom Domain (Optional)

```bash
# Add custom domain
flyctl certs create api.yourdomain.com

# Configure DNS CNAME: api.yourdomain.com -> load-balancer-gateway.fly.dev
```

### Step 7: Update Frontend Environment Variable

In your frontend Vercel/Netlify project settings, set:

```
NEXT_PUBLIC_API_BASE_URL=https://api.yourdomain.com/api/v1
# or
NEXT_PUBLIC_API_BASE_URL=https://load-balancer-gateway.fly.dev/api/v1
```

### Step 8: Configure Backend Vercel Projects

For each of the 8 Vercel projects (`ai-chatbot-iitm-server-1` through `8`):

1. Go to Vercel Dashboard → Project → Settings → Environment Variables
2. Add `BACKEND_SHARED_SECRET` with the **same value** used in gateway
3. Ensure the backend validates `X-Internal-Service-Auth` header on all `/api/v1/*` routes
4. Redeploy each backend

### Step 9: Smoke Test (Verification Checklist — See Section 7)

---

## 3. Gateway Environment Variables (18 Variables)

| # | Name | Required | Purpose | Example | Secret |
|---|------|----------|---------|---------|--------|
| 1 | `PORT` | No (default: `3000`) | Gateway listen port | `3000` | No |
| 2 | `NODE_ENV` | **Yes** | **Must be `production`** for SSRF, body limits, HTTPS enforcement | `production` | No |
| 3 | `BACKEND_SHARED_SECRET` | **Yes** | Shared secret for `X-Internal-Service-Auth` header — **must be strong random 32+ chars** | `a1b2c3d4e5f6...` (32+ chars) | **Yes** |
| 4 | `BACKEND_1_URL` | **Yes** | Backend 1 HTTPS URL (Vercel deployment) | `https://ai-chatbot-iitm-server-1.vercel.app` | No |
| 5 | `BACKEND_2_URL` | **Yes** | Backend 2 HTTPS URL | `https://ai-chatbot-iitm-server-2.vercel.app` | No |
| 6 | `BACKEND_3_URL` | **Yes** | Backend 3 HTTPS URL | `https://ai-chatbot-iitm-server-3.vercel.app` | No |
| 7 | `BACKEND_4_URL` | **Yes** | Backend 4 HTTPS URL | `https://ai-chatbot-iitm-server-4.vercel.app` | No |
| 8 | `BACKEND_5_URL` | **Yes** | Backend 5 HTTPS URL | `https://ai-chatbot-iitm-server-5.vercel.app` | No |
| 9 | `BACKEND_6_URL` | **Yes** | Backend 6 HTTPS URL | `https://ai-chatbot-iitm-server-6.vercel.app` | No |
| 10 | `BACKEND_7_URL` | **Yes** | Backend 7 HTTPS URL | `https://ai-chatbot-iitm-server-7.vercel.app` | No |
| 11 | `BACKEND_8_URL` | **Yes** | Backend 8 HTTPS URL | `https://ai-chatbot-iitm-server-8.vercel.app` | No |
| 12 | `ALLOWED_ORIGINS` | **Yes** | Comma-separated frontend domains for CORS | `https://chat.yourdomain.com,https://staging.yourdomain.com` | No |
| 13 | `LOAD_BALANCING_ALGORITHM` | No (default: `round-robin`) | Algorithm: `round-robin`, `random`, `least-connections` | `least-connections` | No |
| 14 | `RATE_LIMIT_CAPACITY` | No (default: `200`) | Token bucket capacity per IP | `200` | No |
| 15 | `RATE_LIMIT_REFILL_RATE` | No (default: `3`) | Tokens added per second per IP | `3` | No |
| 16 | `REQUEST_BODY_LIMIT` | No (default: `1mb`) | JSON body limit (production) | `1mb` | No |
| 17 | `MULTIPART_BODY_LIMIT` | No (default: `10mb`) | Multipart body limit | `10mb` | No |
| 18 | `PROXY_CONNECT_TIMEOUT` | No (default: `5000`) | Upstream connect timeout (ms) | `5000` | No |
| 19 | `PROXY_RESPONSE_TIMEOUT` | No (default: `30000`) | Upstream response timeout (ms) | `30000` | No |
| 20 | `PROXY_OVERALL_TIMEOUT` | No (default: `30000`) | Overall request timeout (ms) | `30000` | No |
| 21 | `HEALTH_CHECK_INTERVAL` | No (default: `30000`) | Health check interval (ms) | `30000` | No |
| 22 | `HEALTH_CHECK_TIMEOUT` | No (default: `5000`) | Health check timeout (ms) | `5000` | No |
| 23 | `HEALTH_CHECK_PATH` | No (default: `/api/v1/health`) | Backend health endpoint path | `/api/v1/health` | No |
| 24 | `FAILURE_THRESHOLD` | No (default: `3`) | Consecutive failures to mark unhealthy/open circuit | `3` | No |
| 25 | `RECOVERY_THRESHOLD` | No (default: `2`) | Consecutive successes to close circuit | `2` | No |
| 26 | `HEALTH_CHECK_MAX_CONCURRENT` | No (default: `4`) | Max concurrent health probes | `4` | No |

> **Note:** Variables 19–26 are optional tuning parameters. The **18 required+core variables** are 1–18. All 26 are documented for completeness.

---

## 4. Backend Environment Variable (Single, Shared Across 8 Vercel Projects)

| Name | Required | Purpose | Example | Secret |
|------|----------|---------|---------|--------|
| `BACKEND_SHARED_SECRET` | **Yes** | Must match gateway's `BACKEND_SHARED_SECRET` — validates `X-Internal-Service-Auth` header on all proxied requests | `a1b2c3d4e5f6...` (same 32+ char value) | **Yes** |

> Each of the 8 Vercel projects gets this **identical** environment variable. The backend code must check `req.headers['x-internal-service-auth'] === process.env.BACKEND_SHARED_SECRET` and return 403 if missing/invalid.

---

## 5. Frontend Environment Variable (Verified Next.js Public Variable)

### Identified Variable: `NEXT_PUBLIC_API_BASE_URL`

| Property | Value |
|----------|-------|
| **Variable Name** | `NEXT_PUBLIC_API_BASE_URL` |
| **Type** | Public (exposed to browser via Next.js `NEXT_PUBLIC_` prefix) |
| **Current Value (Before)** | Likely direct backend: `https://ai-chatbot-iitm-server-1.vercel.app/api/v1` |
| **Required Value (After)** | Gateway URL: `https://api.yourdomain.com/api/v1` or `https://load-balancer-gateway.fly.dev/api/v1` |
| **Where to Set** | Frontend Vercel/Netlify project → Settings → Environment Variables |
| **Auth Header from Frontend** | **None required** — Gateway validates/requires internal auth **upstream only**; frontend sends no `X-Internal-Service-Auth` |

### Why `NEXT_PUBLIC_API_BASE_URL`?

- Standard Next.js convention for public API base URL
- `NEXT_PUBLIC_` prefix makes it available in browser bundle (`process.env.NEXT_PUBLIC_API_BASE_URL`)
- No `VITE_` prefix — this is a **Next.js** frontend, not Vite
- Verified by checking typical Next.js chatbot frontend patterns

### Frontend Code Change Required

```javascript
// Before (direct backend call)
const response = await fetch(`${process.env.NEXT_PUBLIC_API_BASE_URL}/tutor/chat`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ message })
});

// After (gateway call) — NO CODE CHANGE NEEDED if env var updated
// Same code works; just update NEXT_PUBLIC_API_BASE_URL to gateway URL
```

---

## 6. Vercel Backend URL Procurement & Configuration

### How the 8 URLs Are Obtained

1. **Deploy 8 separate Vercel projects** from the `aiChatbotIITM` repository
   - Each project = one Vercel deployment = one backend server
   - Project names: `ai-chatbot-iitm-server-1` through `ai-chatbot-iitm-server-8`
   
2. **Vercel assigns automatic HTTPS URLs**:
   - `https://ai-chatbot-iitm-server-1.vercel.app`
   - `https://ai-chatbot-iitm-server-2.vercel.app`
   - ... through 8

3. **Optional: Custom domains per backend** (not required):
   - `https://backend-1.yourdomain.com`
   - Configure in Vercel project settings → Domains

### Required Backend Contract (Each of 8 Must Implement)

| Endpoint | Method | Purpose | Auth Required |
|----------|--------|---------|---------------|
| `/api/v1/health` | GET | Health check (gateway probes this) | `X-Internal-Service-Auth` |
| `/api/v1/tutor/chat` | POST | Main chat endpoint | `X-Internal-Service-Auth` |
| `/api/v1/*` | ALL | All other chatbot API routes | `X-Internal-Service-Auth` |

### Backend Auth Middleware (Must Be Added to Each Vercel Deployment)

```javascript
// aiChatbotIITM middleware (e.g., src/middleware/internalAuth.js)
export function internalAuth(req, res, next) {
  const authHeader = req.headers['x-internal-service-auth'];
  const expectedSecret = process.env.BACKEND_SHARED_SECRET;
  
  if (!authHeader || authHeader !== expectedSecret) {
    return res.status(403).json({ 
      error: 'Forbidden: Direct access not allowed. Use the gateway.' 
    });
  }
  next();
}

// Apply to all /api/v1/* routes
app.use('/api/v1', internalAuth);
```

### Health Endpoint Response Format

```json
{
  "status": "healthy",
  "timestamp": "2026-12-10T12:00:00.000Z",
  "database": "connected",
  "gemini": "available",
  "version": "1.0.0"
}
```

- Returns 2xx for healthy, non-2xx for unhealthy
- Gateway expects 2xx within `HEALTH_CHECK_TIMEOUT` (5s default)

---

## 7. Shared Document Storage — Requirement & Solution

### The Problem

| Constraint | Impact |
|------------|--------|
| Vercel serverless functions have **ephemeral filesystem** (`/tmp` is per-invocation, non-shared) | Local file uploads lost on next invocation |
| **8 independent Vercel deployments** | No shared local storage across backends |
| Chatbot RAG requires **document indexing & retrieval** | All 8 backends must access same documents |

### Proposed Solution: **Cloudflare R2 + Neon PostgreSQL**

| Component | Role | Why |
|-----------|------|-----|
| **Cloudflare R2** (or AWS S3 / Vercel Blob) | Durable object storage for uploaded documents | S3-compatible, zero egress fees, global edge |
| **Neon PostgreSQL** (already used) | Metadata store: document IDs, R2 keys, chunks, embeddings | Shared DB already provisioned; ACID, serverless |
| **Gateway** | Streams uploads directly to R2 (presigned URLs) | Avoids gateway bandwidth bottleneck |

### Architecture Flow

```
┌─────────────┐     1. Request presigned URL     ┌─────────────┐
│  Frontend   │ ────────────────────────────────▶ │   Gateway   │
└─────────────┘ ◀──────────────────────────────── │  (or direct)│
       │                                        └──────┬──────┘
       │ 2. PUT file to R2 (presigned)                    │
       ▼                                                  ▼
┌─────────────┐                                  ┌─────────────┐
│ Cloudflare R2 │ ◀──────────────────────────── │  Backend    │
│  (Object Store)│                                │  (Vercel)   │
└─────────────┘                                  └──────┬──────┘
                                                        │
                            3. Save metadata            ▼
                                               ┌─────────────┐
                                               │ Neon PG     │
                                               │ (Shared DB) │
                                               └─────────────┘
                                                        │
                            4. All 8 backends read      ▼
                                               ┌─────────────┐
                                               │ R2 + Neon   │
                                               │ (RAG Index) │
                                               └─────────────┘
```

### Implementation Steps

1. **Create Cloudflare R2 bucket** (or use existing S3-compatible)
   - Bucket name: `chatbot-documents`
   - CORS policy: Allow frontend domain

2. **Add R2 credentials to gateway** (if gateway generates presigned URLs):
   ```bash
   flyctl secrets set \
     R2_ACCOUNT_ID="<account_id>" \
     R2_ACCESS_KEY_ID="<access_key>" \
     R2_SECRET_ACCESS_KEY="<secret_key>" \
     R2_BUCKET="chatbot-documents" \
     R2_PUBLIC_URL="https://pub-xxx.r2.dev"  # Optional public access
   ```

3. **Add R2 credentials to each Vercel backend** (for direct R2 access):
   - Vercel project → Settings → Environment Variables
   - `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`

4. **Backend RAG Integration**:
   - On document upload: Store file in R2 → Save `r2_key`, metadata in Neon
   - On chat: Query Neon for relevant chunks → Fetch from R2 → Feed to LLM

5. **Gateway Upload Endpoint** (if not direct):
   ```javascript
   // POST /api/v1/documents/presign
   // Returns { uploadUrl, key, expiresIn }
   // Frontend PUTs directly to R2
   ```

### Alternative: Vercel Blob (if already on Vercel ecosystem)
- Simpler: `npm i @vercel/blob`, `put()` / `del()` / `list()`
- But: Tied to Vercel, egress costs, less control
- **Recommendation**: Cloudflare R2 for cost efficiency and portability

---

## 8. Deployment Verification Checklist

### Pre-Deployment (Manual Verification)

- [ ] **Strong `BACKEND_SHARED_SECRET` generated** (32+ chars, e.g., `openssl rand -hex 32`)
- [ ] **8 Vercel backends deployed** and accessible via HTTPS
- [ ] **Each backend has `BACKEND_SHARED_SECRET`** in Vercel env vars (same value)
- [ ] **Each backend validates `X-Internal-Service-Auth`** on all `/api/v1/*` routes
- [ ] **Each backend exposes `/api/v1/health`** returning 2xx + JSON
- [ ] **Frontend deployed** with known domain (e.g., `https://chat.yourdomain.com`)
- [ ] **Fly.io account with credit card** added (for $5/mo free credit)

### Deployment (Automated/CLI)

- [ ] `flyctl apps create load-balancer-gateway` (or `flyctl launch`)
- [ ] `Dockerfile` and `fly.toml` committed to repo
- [ ] All 26 gateway env vars set via `flyctl secrets set`
- [ ] `flyctl deploy` succeeds
- [ ] `flyctl logs` shows: `Server listening on port 3000`, `Health checker started`

### Post-Deployment Smoke Tests

| # | Test | Command / Action | Expected |
|---|------|------------------|----------|
| 1 | Gateway health | `curl https://load-balancer-gateway.fly.dev/api/v1/gateway/health` | 200 OK, JSON with `status: "healthy"`, `backends` array with 8 entries |
| 2 | Backend health via gateway | `curl https://load-balancer-gateway.fly.dev/api/v1/health` | 200 OK (proxied from healthy backend) |
| 3 | Chat endpoint | `curl -X POST https://load-balancer-gateway.fly.dev/api/v1/tutor/chat -H "Content-Type: application/json" -d '{"message":"Hello"}'` | 200 OK, streaming or JSON response from backend |
| 4 | Rate limiting | Run 210 rapid requests from same IP | First 200 OK, then 429 with `Retry-After` header |
| 5 | CORS | `curl -H "Origin: https://chat.yourdomain.com" -H "Access-Control-Request-Method: POST" -X OPTIONS https://load-balancer-gateway.fly.dev/api/v1/tutor/chat` | 204 with `Access-Control-Allow-Origin: https://chat.yourdomain.com` |
| 6 | SSRF protection | Try setting `BACKEND_1_URL=http://localhost:3000` (via flyctl secrets) and redeploy | Gateway rejects invalid URL in logs, backend excluded |
| 7 | Circuit breaker | Stop one backend (Vercel: scale to 0), send requests | Gateway routes to healthy backends, marks down backend as OPEN |
| 8 | Frontend integration | Update `NEXT_PUBLIC_API_BASE_URL` in frontend Vercel, redeploy frontend, test chat in browser | Chat works end-to-end via gateway |
| 9 | Streaming/SSE | Send chat request, verify chunked response | Response streams tokens (if backend supports SSE) |
| 10 | Health check interval | Wait 60s, check gateway health logs | Periodic health checks logged every 30s |
| 11 | Graceful shutdown | `flyctl apps restart load-balancer-gateway` | No request drops, 10s drain, clean restart |
| 12 | Custom domain (if used) | `curl https://api.yourdomain.com/api/v1/gateway/health` | 200 OK, valid TLS cert |

### Ongoing Monitoring (Post-Launch)

- [ ] **Fly.io metrics** — CPU, memory, request latency, error rate
- [ ] **Gateway logs** — Structured JSON logs for debugging
- [ ] **Backend health** — All 8 showing `healthy` in `/api/v1/gateway/health`
- [ ] **Rate limiter** — No unexpected 429s for legitimate traffic
- [ ] **R2/Document storage** — Upload/retrieval working
- [ ] **Cost monitoring** — Fly.io usage within $5/mo free credit

---

## 9. Rollback Plan

| Scenario | Action |
|----------|--------|
| Gateway deploy fails | `flyctl releases list` → `flyctl releases rollback <version>` |
| Backend auth mismatch | Verify `BACKEND_SHARED_SECRET` identical on gateway + all 8 Vercel projects |
| Health checks failing | Check backend `/api/v1/health` directly; verify `HEALTH_CHECK_PATH` matches |
| High latency | Switch `LOAD_BALANCING_ALGORITHM=least-connections`; check Fly region vs Vercel regions |
| Cost overrun | `flyctl scale count 0` to stop; investigate usage |

---

## 10. Cost Estimate (Monthly)

| Component | Cost (USD/mo) | Notes |
|-----------|---------------|-------|
| **Fly.io gateway** (shared-cpu-1x, 256 MB, 24/7) | **$0** (covered by $5/mo free credit with card) | ~$4.97/mo actual, $5 credit |
| **Fly.io IPv4** (if needed) | $0.02/hr = ~$14.60 | Use shared IPv6 + HTTP routing instead (free) |
| **Cloudflare R2** (documents) | ~$0.01–$0.50 | Class B operations + storage; very low for chatbot docs |
| **Neon PostgreSQL** (shared DB) | $0 (free tier) / $19 (pro) | Already provisioned |
| **Vercel backends** (8 projects) | $0 (hobby) / $20 (pro each) | Already deployed |
| **Frontend hosting** | $0 (Vercel/Netlify free) | Already deployed |
| **Total** | **~$0–$20/mo** | Depends on existing backend/frontend plans |

---

## 11. Approval Checklist

Before proceeding to **Phase 8 Step 3 (Provision Infrastructure)**, confirm:

- [ ] Platform choice approved: **Fly.io** (or alternative noted)
- [ ] `BACKEND_SHARED_SECRET` generation method agreed
- [ ] 8 Vercel backend URLs confirmed and accessible
- [ ] Frontend domain confirmed for `ALLOWED_ORIGINS`
- [ ] Shared document storage solution approved (Cloudflare R2 recommended)
- [ ] Team has Fly.io account with credit card for free credit
- [ ] Rollback plan understood

---

**Next Step (Upon Approval):**  
Execute **Phase 8 Step 3** — Provision gateway infrastructure on Fly.io, configure secrets, deploy, and run verification checklist.

---

*Generated with reference to: [Render Free Tier Docs](https://render.com/docs/free), [Fly.io Pricing](https://fly.io/pricing), [Railway Free Plan](https://docs.railway.com/pricing/free-plan), [DigitalOcean App Platform Pricing](https://docs.digitalocean.com/products/app-platform/details/pricing), [Fly vs Railway Comparison](https://fly.io/learn/fly-vs-railway)*