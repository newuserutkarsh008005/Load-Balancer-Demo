import assert from "assert";
import http from "http";
import express from "express";
import { scheduler } from "../../src/core/scheduler.js";
import { backendRegistry } from "../..//src/core/backendRegistry.js";
import { proxyHandler } from "../../src/proxy/proxyHandler.js";
import { config } from "../../src/config/index.js";

// Override config secret for tests since config module was already loaded by earlier tests
config.backendSharedSecret = "test-secret";

const PORT = 9876;
let server;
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
    const upstreamPort = 9880 + i;
    const app = express();
    app.use(express.json());

    app.all("/api/v1/health", (req, res) => {
      res.status(200).json({ status: "OK", serverId: i });
    });

    app.all("/api/v1/tutor/chat", (req, res) => {
      res.status(200).json({ reply: `Hello from server ${i}`, serverId: i });
    });

    // Use async handler with actual delay
    app.all("/api/v1/slow", async (req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      res.status(200).json({ reply: "slow response", serverId: i });
    });

    app.all("/api/v1/error", (req, res) => {
      res.status(500).json({ error: "Internal Server Error", serverId: i });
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

function makeRequest(path = "/api/v1/tutor/chat", method = "POST", headers = {}) {
  // Internal auth header required by Phase 6 security hardening
  const authHeaders = {
    "Content-Type": "application/json",
    "X-Internal-Service-Auth": process.env.BACKEND_SHARED_SECRET || "test-secret",
    ...headers,
  };
  return new Promise((resolve, reject) => {
    const req = http.request(
      `http://localhost:${PORT}${path}`,
      { method, headers: authHeaders },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            resolve({ status: res.statusCode, headers: res.headers, body: parsed });
          } catch (e) {
            resolve({ status: res.statusCode, headers: res.headers, body });
          }
        });
      }
    );
    req.on("error", reject);
    if (method === "POST") req.write(JSON.stringify({ message: "Test" }));
    req.end();
  });
}

async function runTests() {
  console.log("=== STARTING PHASE 3 LOAD-BALANCING ALGORITHM TESTS ===");

  // Set shared secret for Phase 6 internal auth validation
  process.env.BACKEND_SHARED_SECRET = "test-secret";

  await startMockUpstreams();

  const app = express();
  app.use(express.json());
  app.all("/api/v1/*path", proxyHandler);

  server = await new Promise((resolve) => {
    const srv = app.listen(PORT, () => resolve(srv));
  });

  try {
    // Test 1: Round Robin scheduling
    resetAllBackends();
    const rrSequence = [];
    for (let i = 0; i < 16; i++) {
      const s = scheduler.selectServer("round-robin");
      rrSequence.push(s.id);
    }
    const expectedRR = [1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4, 5, 6, 7, 8];
    assert.deepStrictEqual(rrSequence, expectedRR);
    console.log("✓ Test 1 Passed: Round Robin rotation.");

    // Test 2: Backend health state transitions
    resetAllBackends();
    backendRegistry.setServerHealth(2, false);
    backendRegistry.setServerHealth(5, false);
    const filteredRR = [];
    for (let i = 0; i < 6; i++) {
      const s = scheduler.selectServer("round-robin");
      filteredRR.push(s.id);
    }
    assert.deepStrictEqual(filteredRR, [1, 3, 4, 6, 7, 8]);
    backendRegistry.setServerHealth(2, true);
    // Verify recovery: collect next 8 selections and check server 2 reappears
    const recoveredRR = [];
    for (let i = 0; i < 8; i++) {
      const s = scheduler.selectServer("round-robin");
      recoveredRR.push(s.id);
    }
    assert(recoveredRR.includes(2));
    console.log("✓ Test 2 Passed: Backend health transitions.");

    // Test 3: Random distribution
    resetAllBackends();
    const counts = {};
    for (let i = 0; i < 800; i++) {
      const s = scheduler.selectServer("random");
      counts[s.id] = (counts[s.id] || 0) + 1;
    }
    assert.strictEqual(Object.keys(counts).length, 8);
    for (let id = 1; id <= 8; id++) {
      assert(counts[id] >= 40 && counts[id] <= 180);
    }
    console.log("✓ Test 3 Passed: Random distribution.");

    // Test 4: Least Connections
    resetAllBackends();
    const servers = backendRegistry.getAllServers();
    // Set all other servers to have higher connections so only servers 1 and 2 compete
    for (let i = 0; i < servers.length; i++) {
      if (i !== 1 && i !== 2) {
        servers[i].activeConnections = 10; // higher than the candidates
      }
    }
    servers[0].activeConnections = 5;
    servers[1].activeConnections = 2;
    servers[2].activeConnections = 2;
    const selected = scheduler.selectServer("least-connections");
    assert.strictEqual(selected.id, 2);
    servers[1].activeConnections = 1;
    assert.strictEqual(scheduler.selectServer("least-connections").id, 2);
    console.log("✓ Test 4 Passed: Least Connections with tie-breaking.");

    // Test 5: Invalid algorithm fallback
    resetAllBackends();
    assert.strictEqual(scheduler.selectServer("NON_EXISTENT_ALGO_123").id, 1);
    console.log("✓ Test 5 Passed: Algorithm fallback.");

    // Test 6: Zero healthy backends
    resetAllBackends();
    for (let id = 1; id <= 8; id++) {
      backendRegistry.setServerHealth(id, false);
    }
    assert.strictEqual(scheduler.selectServer("round-robin"), null);
    const response503 = await makeRequest("/api/v1/tutor/chat", "POST");
    assert.strictEqual(response503.status, 503);
    assert.strictEqual(response503.body.error, "Service Unavailable");
    console.log("✓ Test 6 Passed: Zero healthy backends → 503.");

    // Test 7: Single healthy backend
    resetAllBackends();
    for (let id = 1; id <= 8; id++) {
      backendRegistry.setServerHealth(id, false);
    }
    backendRegistry.setServerHealth(4, true);
    for (let i = 0; i < 5; i++) {
      assert.strictEqual(scheduler.selectServer("round-robin").id, 4);
      assert.strictEqual(scheduler.selectServer("least-connections").id, 4);
      assert.strictEqual(scheduler.selectServer("random").id, 4);
    }
    console.log("✓ Test 7 Passed: Single healthy backend.");

    // Test 8: Concurrent active connection tracking
    resetAllBackends();
    config.algorithm = "least-connections";

    const reqPromises = [
      makeRequest("/api/v1/slow", "POST"),
      makeRequest("/api/v1/slow", "POST"),
      makeRequest("/api/v1/slow", "POST"),
      makeRequest("/api/v1/slow", "POST"),
    ];

    await new Promise((r) => setTimeout(r, 100));

    const activeStats = backendRegistry.getAllServers().map((s) => ({ id: s.id, conns: s.activeConnections }));
    const totalActive = activeStats.reduce((sum, s) => sum + s.conns, 0);
    assert.strictEqual(totalActive, 4);

    const results = await Promise.all(reqPromises);
    for (const res of results) {
      assert.strictEqual(res.status, 200);
    }

    const finalActive = backendRegistry.getAllServers().reduce((sum, s) => sum + s.activeConnections, 0);
    assert.strictEqual(finalActive, 0, `Final active: ${finalActive}`);
    console.log("✓ Test 8 Passed: Concurrent connections tracked and cleaned.");

    // Test 9: Error cleanup and non-negative guard
    resetAllBackends();
    const errorRes = await makeRequest("/api/v1/error", "POST");
    assert.strictEqual(errorRes.status, 500);

    const activeAfterError = backendRegistry.getAllServers().reduce((sum, s) => sum + s.activeConnections, 0);
    assert.strictEqual(activeAfterError, 0);

    backendRegistry.decrementConnections(1);
    assert.strictEqual(backendRegistry.getServerById(1).activeConnections, 0);
    console.log("✓ Test 9 Passed: Error cleanup and non-negative guard.");

    console.log("=== ALL PHASE 3 LOAD-BALANCING ALGORITHM TESTS PASSED SUCCESSFULLY ===");
  } finally {
    if (server) await new Promise((r) => server.close(r));
    await stopMockUpstreams();
  }
}

runTests().catch((err) => {
  console.error("❌ PHASE 3 TEST FAILED:", err);
  process.exit(1);
});
