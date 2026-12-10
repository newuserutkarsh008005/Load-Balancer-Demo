# INITIAL AUDIT — Load Balancer Demo

## Repository Inspection

- **Cloned repository**: `Load-Balancer-Demo` into `/Users/utkarshprakash/Desktop/loadBalancer`
- **Git status**: On branch `main`, up to date with `origin/main`, clean working tree
- **Git history**: 4 commits — Initial, Architectural Drawing, RateLimiting & Graceful ShutDown, ADDED README
- **Current branch**: `feature/load-balancer-v2` has NOT been created yet (first phase)

## Baseline Architecture (Current State)

### Directory Structure

```
src/
  load_balancer.js    — Main Express app, load balancing logic, health checks, proxy
  rateLimiter.js      — Token bucket rate limiter (shared Map state)
  test.js             — CLI test script for rate limiter
  server/
    server1.js        — Express backend on port 4001
    server2.js        — Express backend on port 4002
    server3.js        — Express backend on port 4003
    server4.js        — Express backend on port 4004
.env                  — Per-server environment config
```

### Existing Backend Servers (4 total)

| Server | Port | API Prefix | Routes (GET/POST/PUT/PATCH/DELETE) | Health Endpoint |
|--------|------|------------|-------------------------------------|-----------------|
| server1 | 4001 | /s1/req/user/check | GET, GET /get, POST, PUT, PATCH, DELETE | /s1/req/user/check/health |
| server2 | 4002 | /s2/req/user/check | GET, POST, PUT, PATCH, DELETE | /s2/req/user/check/health |
| server3 | 4003 | /s3/req/user/check | GET, POST, PUT, PATCH, DELETE | /s3/req/user/check/health |
| server4 | 4004 | /s4/req/user/check | GET, POST, PUT, PATCH, DELETE | /s4/req/user/check/health |

Each server supports: GET, POST, PUT, PATCH, DELETE. Server1 also has a `/slow` endpoint (15s delay).

### Main Load Balancer (`src/load_balancer.js`)

Key observations:

1. **4 backends hardcoded** — `servers` array has only servers 1-4 with fixed URLs/health checks
2. **Round-robin selection** — `getServer()` cycles through servers using `currentIndex`, skipping unhealthy ones
3. **Proactive health checks** — `checkStatus()` runs every 25s via `setTimeout`, checks all backends concurrently with axios (2s timeout)
4. **Reactive failure detection** — On proxy error (ECONNREFUSED, ECONNABORTED, ETIMEDOUT), backend marked unhealthy after 3 consecutive failures
5. **Token bucket rate limiter** — `rateLimiter.js` uses shared Map with lazy refill; capacity 200, initial 100 tokens, refill 3/sec, cost 1 per request
6. **Graceful shutdown** — SIGINT/SIGTERM handler stops accepting new connections, drains active requests with 10s grace period
7. **Express middleware flow** — Rate limiting → Server selection → Axios proxy → Response

### Configuration (`.env` file)

```
PORT_LOAD=3000
PORT_S1=4001
PORT_S2=4002
PORT_S3=4003
PORT_S4=4004
BASE_URL_API=/req/user/check
```

### npm Scripts

| Script | Command |
|--------|---------|
| `test` | `node src/test.js` |
| `dev` | `nodemon src/server/server1.js` |
| `start` | `node src/server/server1.js` |

### Tests

- `npm test` runs `node src/test.js` — tests token bucket rate limiter with burst and refill scenarios
- Test output confirms: 120 requests → 100 allowed, 20 rejected; after 10s refill → 40 requests → 30 allowed, 10 rejected

### Security

- `.env` tracked in repo (should not be — noted in README but `.env` exists at `src/server/.env`)
- No Helmet, no CORS configuration, no input validation, no request-size limits
- No SSRF protection, no path traversal prevention
- Headers like Host, X-Forwarded-For not validated or normalized

### Dependencies

```
axios: ^1.20.0
cors: ^2.8.6
dotenv: ^17.4.2
express: ^5.2.1
nodemon: ^3.1.14
```

### Key Bugs & Limitations Identified

1. **Only 4 backends** — Project requires 8 backends per the objective
2. **Hardcoded server configuration** — Backend URLs, ports, health-check paths embedded in code
3. **Round-robin only** — No support for Random or Least Connections algorithms
4. **Rate limiter issues**:
   - `checkStatus()` returns `true` when bucket doesn't exist (allows all first requests)
   - `rateLimiter(ip)` has inverted logic: when `!checkStatus(ip, mp)` is true, it sets token to `INITIAL_TOKENS - COST_PER_REQUEST` and returns `true` — this allows requests even when it should block
   - Client IP detection uses `req.ip` which may not be trustworthy behind proxies
5. **Graceful shutdown issues**:
   - 10-second grace period may be too short for slow requests
   - `server.closeAllConnections()` may not exist on Express server object
   - Active count (`curreq`) decrement in `finally` block runs even if server selection threw before `server` variable was assigned
6. **Proxy request handling**:
   - `server.url + req.path` concatenation may produce double paths (e.g., `/s1/req/user/check//user/det`)
   - No path normalization or traversal prevention
   - No query parameter forwarding in the proxy (req.query is read but may not be forwarded correctly)
   - Method preservation uses `req.method` but may not handle all HTTP methods
7. **No circuit breaker** — No CLOSED/OPEN/HALF_OPEN states
8. **No observability/metrics** — No request counters per backend, no latency tracking, no Prometheus metrics
9. **No input validation** — No port validation, no backend URL validation
10. **No structured logging** — ad hoc console.log statements

### Architectural Limitations

1. **Tight coupling** — loadBalancer.js contains config, health checking, proxy logic, rate limiting, shutdown
2. **No separation of concerns** — config, algorithms, health, proxy all in one file
3. **No configurable backend registry** — All backends hardcoded
4. **No algorithm pluggability** — Round-robin is the only option, hardcoded
5. **No health states beyond healthy/unhealthy** — No RECOVERING, DRAINING states
6. **No circuit breaker integration** — No protection against repeated failures
7. **No observability** — No metrics endpoint, no request tracking beyond active count

### Files to Create (for Phase 0)

- `docs/INITIAL_AUDIT.md` — This file ✓

### Next Steps

Create development branch `feature/load-balancer-v2` and begin Phase 1 — Architecture Redesign.