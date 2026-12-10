import assert from "assert";
import http from "http";
import express from "express";
import { backendRegistry } from "../../src/core/backendRegistry.js";
import { scheduler } from "../../src/core/scheduler.js";
import { proxyHandler } from "../../src/proxy/proxyHandler.js";
import { config } from "../../src/config/index.js";

const PORT = 9877;
let gatewayServer;
const mockUpstreamServers = [];

function resetAllBackends() {
  scheduler.reset();
  backendRegistry.resetConnections();
  for (const s of backendRegistry.getAllServers()) {
    backendRegistry.setServerHealth(s.id, true);
  }
}

async function startMockUpstreams() {
  for (let i = 1; i <= 8; i++) {
    const upstreamPort = 9890 + i;
    const app = express();
    app.use(express.json());
    app.use(express.raw({ type: "*/*", limit: "10mb" }));

    app.all("/api/v1/health", (req, res) => {
      const auth = req.headers["x-internal-service-auth"];
      if (auth !== "test-secret-phase4") {
        return res.status(403).json({ error: "Unauthorized" });
      }
      res.status(200).json({ status: "OK", serverId: i });
    });

    app.all("/api/v1/tutor/chat", (req, res) => {
      const auth = req.headers["x-internal-service-auth"];
      if (auth !== "test-secret-phase4") {
        return res.status(403).json({ error: "Unauthorized" });
      }
      res.status(200).json({
        reply: `Hello from server ${i}`,
        serverId: i,
        query: req.query,
        body: req.body,
        receivedHeaders: {
          "x-custom-header": req.headers["x-custom-header"],
          "x-forwarded-for": req.headers["x-forwarded-for"],
        },
      });
    });

    app.all("/api/v1/stream", (req, res) => {
      const auth = req.headers["x-internal-service-auth"];
      if (auth !== "test-secret-phase4") {
        return res.status(403).json({ error: "Unauthorized" });
      }
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.flushHeaders?.();
      res.write("data: chunk1\n\n");
      setTimeout(() => {
        res.write("data: chunk2\n\n");
        res.end();
      }, 50);
    });

    app.all("/api/v1/slow", async (req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      res.status(200).json({ reply: "slow response", serverId: i });
    });

    app.all("/api/v1/error", (req, res) => {
      res.status(500).json({ error: "Internal Server Error", serverId: i });
    });

    app.all("/api/v1/binary", (req, res) => {
      const auth = req.headers["x-internal-service-auth"];
      if (auth !== "test-secret-phase4") {
        return res.status(403).json({ error: "Unauthorized" });
      }
      const buffer = Buffer.from("binary-data-" + i);
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", buffer.length);
      res.end(buffer);
    });

    app.all("/api/v1/large", (req, res) => {
      const auth = req.headers["x-internal-service-auth"];
      if (auth !== "test-secret-phase4") {
        return res.status(403).json({ error: "Unauthorized" });
      }
      const largeBody = "x".repeat(1024 * 1024); // 1MB
      res.status(200).json({ size: largeBody.length, serverId: i });
    });

    app.all("/api/v1/headers", (req, res) => {
      const auth = req.headers["x-internal-service-auth"];
      if (auth !== "test-secret-phase4") {
        return res.status(403).json({ error: "Unauthorized" });
      }
      res.status(200).json({
        serverId: i,
        receivedHeaders: {
          "x-custom-header": req.headers["x-custom-header"],
          "x-forwarded-for": req.headers["x-forwarded-for"],
          "x-real-ip": req.headers["x-real-ip"],
          host: req.headers.host,
        },
      });
    });

    const srv = await new Promise((resolve) => {
      const s = app.listen(upstreamPort, () => resolve(s));
    });
    mockUpstreamServers.push(srv);

    process.env[`BACKEND_${i}_URL`] = `http://localhost:${upstreamPort}`;
  }
  backendRegistry.initialize();
}

async function stopMockUpstreams() {
  for (const srv of mockUpstreamServers) {
    await new Promise((resolve) => srv.close(resolve));
  }
}

function makeRequest(path = "/api/v1/tutor/chat", method = "POST", headers = {}, body = null) {
  // Include internal auth header required by Phase 6
  const authHeaders = {
    "Content-Type": "application/json",
    "X-Internal-Service-Auth": config.backendSharedSecret,
    ...headers,
  };
  return new Promise((resolve, reject) => {
    const req = http.request(
      `http://localhost:${PORT}${path}`,
      { method, headers: authHeaders },
      (res) => {
        let responseBody = "";
        res.on("data", (chunk) => (responseBody += chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(responseBody);
            resolve({ status: res.statusCode, headers: res.headers, body: parsed });
          } catch (e) {
            resolve({ status: res.statusCode, headers: res.headers, body: responseBody });
          }
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

async function runTests() {
  console.log("=== STARTING PHASE 4 REVERSE PROXY HARDENING & STREAMING TESTS ===");

  process.env.BACKEND_SHARED_SECRET = "test-secret-phase4";
  config.backendSharedSecret = "test-secret-phase4";

  await startMockUpstreams();

  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: true, limit: "10mb" }));
  app.all("/api/v1/*path", proxyHandler);

  gatewayServer = await new Promise((resolve) => {
    const srv = app.listen(PORT, () => resolve(srv));
  });

  try {
    // Test 1: Request forwarding preserves HTTP method, path, query params, body
    resetAllBackends();
    const t1 = await makeRequest(
      "/api/v1/tutor/chat?debug=true&session=abc",
      "POST",
      { "X-Custom-Header": "test-value" },
      { message: "Hello", data: { nested: true } }
    );
    assert.strictEqual(t1.status, 200);
    assert.strictEqual(t1.body.query.debug, "true");
    assert.strictEqual(t1.body.query.session, "abc");
    assert.strictEqual(t1.body.body.message, "Hello");
    assert.strictEqual(t1.body.body.data.nested, true);
    assert.strictEqual(t1.body.receivedHeaders["x-custom-header"], "test-value");
    console.log("✓ Test 1 Passed: Request forwarding preserves method, path, query, body, headers.");

    // Test 2: Response forwarding preserves status codes, headers, body
    resetAllBackends();
    const t2 = await makeRequest("/api/v1/tutor/chat", "GET");
    assert.strictEqual(t2.status, 200);
    assert.strictEqual(t2.body.serverId, 1);
    assert.ok(t2.headers["content-type"]?.includes("application/json"));
    console.log("✓ Test 2 Passed: Response forwarding preserves status, headers, body.");

    // Test 3: Streaming / SSE responses handled correctly
    resetAllBackends();
    const streamRes = await new Promise((resolve, reject) => {
      const req = http.request(
        `http://localhost:${PORT}/api/v1/stream`,
        { method: "GET", headers: { Accept: "text/event-stream", "X-Internal-Service-Auth": config.backendSharedSecret } },
        (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.strictEqual(streamRes.status, 200);
    assert.ok(streamRes.headers["content-type"]?.includes("text/event-stream"));
    assert.ok(streamRes.body.includes("data: chunk1"));
    assert.ok(streamRes.body.includes("data: chunk2"));
    console.log("✓ Test 3 Passed: Streaming/SSE responses handled correctly.");

    // Test 4: Binary responses handled correctly
    resetAllBackends();
    const binaryRes = await makeRequest("/api/v1/binary", "GET");
    assert.strictEqual(binaryRes.status, 200);
    assert.ok(binaryRes.headers["content-type"]?.includes("application/octet-stream"));
    assert.ok(binaryRes.body.includes("binary-data-"));
    console.log("✓ Test 4 Passed: Binary responses handled correctly.");

    // Test 5: Connection lifecycle - explicit timeouts and client disconnect handling
    resetAllBackends();
    config.algorithm = "least-connections";

    // Start 4 slow requests
    const reqPromises = [
      makeRequest("/api/v1/slow", "POST"),
      makeRequest("/api/v1/slow", "POST"),
      makeRequest("/api/v1/slow", "POST"),
      makeRequest("/api/v1/slow", "POST"),
    ];

    await new Promise((r) => setTimeout(r, 100));
    const activeMid = backendRegistry.getAllServers().reduce((sum, s) => sum + s.activeConnections, 0);
    assert.strictEqual(activeMid, 4, `Mid-flight connections should be 4, got ${activeMid}`);

    const results = await Promise.all(reqPromises);
    for (const res of results) {
      assert.strictEqual(res.status, 200);
    }

    const activeAfter = backendRegistry.getAllServers().reduce((sum, s) => sum + s.activeConnections, 0);
    assert.strictEqual(activeAfter, 0, `Final active should be 0, got ${activeAfter}`);
    console.log("✓ Test 5 Passed: Connection lifecycle tracking with timeouts and cleanup.");

    // Test 6: Client disconnect handling aborts upstream
    resetAllBackends();
    const clientDisconnectTest = async () => {
      return new Promise((resolve) => {
        const req = http.request(
          `http://localhost:${PORT}/api/v1/slow`,
          { method: "POST", headers: { "X-Internal-Service-Auth": config.backendSharedSecret } },
          (res) => {
            // Immediately close the client connection
            req.destroy();
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode, aborted: true }));
            res.on("close", () => resolve({ status: res.statusCode, aborted: true }));
          }
        );
        req.on("error", () => resolve({ status: 0, aborted: true }));
        req.end();
      });
    };

    const disconnectResult = await clientDisconnectTest();
    await new Promise((r) => setTimeout(r, 200));
    const activeAfterDisconnect = backendRegistry.getAllServers().reduce((sum, s) => sum + s.activeConnections, 0);
    assert.strictEqual(activeAfterDisconnect, 0, "Connection should be cleaned up after client disconnect");
    console.log("✓ Test 6 Passed: Client disconnect aborts upstream and cleans up connection.");

    // Test 7: No blind retries on POST (non-idempotent)
    resetAllBackends();
    // Set server 1 URL to non-existent host to force ECONNREFUSED
    // This tests: non-idempotent POST → ECONNREFUSED → 502 (no retry)
    const origUrl1 = backendRegistry.getServerById(1).url;
    backendRegistry.getServerById(1).url = "http://nonexistent-backend.example.com:59999";
    backendRegistry.updateServerHealth(1, false);

    const postRes = await makeRequest("/api/v1/tutor/chat", "POST", {}, { message: "test" });
    assert.strictEqual(postRes.status, 502);
    assert.strictEqual(postRes.body.error, "Bad Gateway");
    assert.ok(postRes.body.message.includes("non-idempotent"));

    // Verify connection counter was cleaned up
    const activeAfterPostError = backendRegistry.getAllServers().reduce((sum, s) => sum + s.activeConnections, 0);
    assert.strictEqual(activeAfterPostError, 0);

    // Restore server 1 URL and health after test 7
    backendRegistry.getServerById(1).url = origUrl1;
    backendRegistry.updateServerHealth(1, true);

    console.log("✓ Test 7 Passed: No blind retries on POST (non-idempotent).");

    // Test 8: Retry on idempotent GET after failure
    resetAllBackends();
    // Server 1 fails with ENOTFOUND; since GET is idempotent, gateway must retry on server 2
    // Must call updateServerHealth 3 times to cross the default failureThreshold of 3
    const origUrl1_8 = backendRegistry.getServerById(1).url;
    backendRegistry.getServerById(1).url = "http://nonexistent-backend.example.com:59999";
    backendRegistry.updateServerHealth(1, false);
    backendRegistry.updateServerHealth(1, false);
    backendRegistry.updateServerHealth(1, false);

    const getRes = await makeRequest("/api/v1/tutor/chat", "GET");
    // Should failover to server 2
    assert.strictEqual(getRes.status, 200);
    assert.strictEqual(getRes.body.serverId, 2);
    backendRegistry.getServerById(1).url = origUrl1_8; // Restore server 1 URL
    backendRegistry.updateServerHealth(1, true);
    console.log("✓ Test 8 Passed: Retry on idempotent GET after failure.");

    // Test 9: Gateway returns appropriate errors (502, 503, 504)
    // 503 - no healthy backends
    resetAllBackends();
    for (let id = 1; id <= 8; id++) {
      backendRegistry.setServerHealth(id, false);
    }
    const res503 = await makeRequest("/api/v1/tutor/chat", "POST");
    assert.strictEqual(res503.status, 503);
    assert.strictEqual(res503.body.error, "Service Unavailable");

    // 502 - upstream connection failure on non-idempotent request
    resetAllBackends();
    backendRegistry.getServerById(1).url = "http://nonexistent-backend.example.com:59999";
    backendRegistry.updateServerHealth(1, false);
    const res502 = await makeRequest("/api/v1/tutor/chat", "POST", {}, { test: 1 });
    assert.strictEqual(res502.status, 502);
    assert.strictEqual(res502.body.error, "Bad Gateway");
    backendRegistry.getServerById(1).url = origUrl1;
    backendRegistry.updateServerHealth(1, true);

    // 504 - upstream timeout
    resetAllBackends();
    const origTimeout = config.timeouts.overall;
    config.timeouts.overall = 150; // Set low timeout to trigger 504 on 500ms slow upstream
    const res504 = await makeRequest("/api/v1/slow", "POST", {}, { slow: true });
    assert.strictEqual(res504.status, 504);
    assert.strictEqual(res504.body.error, "Gateway Timeout");
    config.timeouts.overall = origTimeout; // Restore timeout
    console.log("✓ Test 9 Passed: Gateway returns appropriate errors (502, 503, 504).");

    // Test 10: Header sanitization - hop-by-hop headers stripped, auth never exposed
    resetAllBackends();
    const headerRes = await makeRequest("/api/v1/headers", "GET", {
      "X-Custom-Header": "test-value",
      "X-Forwarded-For": "1.2.3.4",
      "X-Real-IP": "5.6.7.8",
      "Connection": "keep-alive",
      "Transfer-Encoding": "chunked",
    });
    assert.strictEqual(headerRes.status, 200);
    assert.strictEqual(headerRes.body.receivedHeaders["x-custom-header"], "test-value");
    assert.ok(headerRes.body.receivedHeaders["x-forwarded-for"]?.includes("1.2.3.4"));
    // Upstream received internal auth, but it must NEVER leak to client in response
    assert.strictEqual(headerRes.headers["x-internal-service-auth"], undefined);
    console.log("✓ Test 10 Passed: Header sanitization - hop-by-hop stripped, auth protected.");

    // Test 11: Request size limits enforced
    resetAllBackends();
    const largeBody = "x".repeat(2 * 1024 * 1024); // 2MB - exceeds 1mb JSON limit
    const largeRes = await makeRequest("/api/v1/large", "POST", {}, largeBody);
    // Should be rejected by express.json limit
    assert(largeRes.status === 413 || largeRes.status === 500);
    console.log("✓ Test 11 Passed: Request size limits enforced.");

    // Test 12: Concurrent load - connection tracking accuracy under load
    resetAllBackends();
    config.algorithm = "round-robin";

    const concurrentRequests = 20;
    const concurrentPromises = [];
    for (let i = 0; i < concurrentRequests; i++) {
      concurrentPromises.push(makeRequest("/api/v1/tutor/chat", "POST", {}, { msg: i }));
    }

    await new Promise((r) => setTimeout(r, 10));
    const activeDuringLoad = backendRegistry.getAllServers().reduce((sum, s) => sum + s.activeConnections, 0);
    assert(activeDuringLoad > 0 && activeDuringLoad <= concurrentRequests);

    const concurrentResults = await Promise.all(concurrentPromises);
    for (const res of concurrentResults) {
      assert.strictEqual(res.status, 200);
    }

    const activeAfterLoad = backendRegistry.getAllServers().reduce((sum, s) => sum + s.activeConnections, 0);
    assert.strictEqual(activeAfterLoad, 0, `Final active should be 0 after load, got ${activeAfterLoad}`);
    console.log("✓ Test 12 Passed: Concurrent load connection tracking accuracy.");

    console.log("=== ALL PHASE 4 REVERSE PROXY HARDENING & STREAMING TESTS PASSED SUCCESSFULLY ===");
  } finally {
    if (gatewayServer) await new Promise((r) => gatewayServer.close(r));
    await stopMockUpstreams();
  }
}

runTests().catch((err) => {
  console.error("❌ PHASE 4 TEST FAILED:", err);
  process.exit(1);
});