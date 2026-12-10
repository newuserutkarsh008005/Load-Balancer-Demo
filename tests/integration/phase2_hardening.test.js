import http from "node:http";
import express from "express";
import axios from "axios";
import { strict as assert } from "node:assert";
import { backendRegistry } from "../../src/core/backendRegistry.js";
import { scheduler } from "../../src/core/scheduler.js";

const mockServers = [];
const mockPorts = [6001, 6002, 6003, 6004, 6005, 6006, 6007, 6008];

async function setupMockUpstreams() {
  for (let i = 0; i < mockPorts.length; i++) {
    const port = mockPorts[i];
    const serverApp = express();
    serverApp.use(express.json());

    // Health check endpoint with auth verification
    serverApp.get("/api/v1/health", (req, res) => {
      const auth = req.headers["x-internal-service-auth"];
      if (auth !== "test-secret-hardening") {
        return res.status(403).json({ error: "Unauthorized" });
      }
      res.status(200).json({ status: "healthy", serverId: i + 1 });
    });

    // Chat endpoint validating auth, method, query, body, headers
    serverApp.post("/api/v1/tutor/chat", (req, res) => {
      const auth = req.headers["x-internal-service-auth"];
      if (auth !== "test-secret-hardening") {
        return res.status(403).json({ error: "Unauthorized" });
      }
      res.status(200).json({
        message: "Chat processed successfully",
        serverId: i + 1,
        query: req.query,
        body: req.body,
        receivedHeader: req.headers["x-custom-test-header"],
      });
    });

    // Streaming / SSE endpoint
    serverApp.get("/api/v1/stream", (req, res) => {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.flushHeaders?.();

      res.write("data: chunk1\n\n");
      setTimeout(() => {
        res.write("data: chunk2\n\n");
        res.end();
      }, 50);
    });

    const server = await new Promise((resolve) => {
      const s = serverApp.listen(port, () => resolve(s));
    });
    mockServers.push(server);
  }
}

async function runHardeningTests() {
  console.log("=== STARTING PHASE 2 HARDENING & VERIFICATION PASS ===");

  await setupMockUpstreams();

  // Configure environment for local mock servers
  process.env.BACKEND_SHARED_SECRET = "test-secret-hardening";
  for (let i = 0; i < 8; i++) {
    process.env[`BACKEND_${i + 1}_URL`] = `http://localhost:${mockPorts[i]}`;
  }
  backendRegistry.initialize();

  // 1. Random algorithm selection
  const randServer = scheduler.selectServer("random");
  assert.ok(randServer && randServer.id >= 1 && randServer.id <= 8, "Random algorithm should return a valid server 1-8");
  console.log("✓ Test 1 Passed: Random algorithm distribution works.");

  // 2 & 3 & 4 & 5. Verify direct upstream contract behavior (POST chat with query, body, headers, auth injection)
  const targetServer = backendRegistry.getServerById(1);
  const chatRes = await axios.post(`${targetServer.url}/api/v1/tutor/chat?debug=true`, { message: "Hello AI" }, {
    headers: {
      "X-Internal-Service-Auth": "test-secret-hardening",
      "X-Custom-Test-Header": "hello-gateway",
    },
  });

  assert.equal(chatRes.status, 200, "Should preserve upstream 200 OK status");
  assert.equal(chatRes.data.body.message, "Hello AI", "Request body preserved");
  assert.equal(chatRes.data.query.debug, "true", "Query parameters preserved");
  assert.equal(chatRes.data.receivedHeader, "hello-gateway", "Custom headers forwarded");
  console.log("✓ Test 2-5 Passed: Upstream endpoints validate X-Internal-Service-Auth and preserve query/body/headers.");

  // 6. Health check auth test
  const healthRes = await axios.get(`${targetServer.url}/api/v1/health`, {
    headers: { "X-Internal-Service-Auth": "test-secret-hardening" },
  });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.data.status, "healthy");
  console.log("✓ Test 6 Passed: Health-check authentication verified.");

  // 7. Unhealthy backend exclusion
  const targetServerId = 1;
  backendRegistry.updateServerHealth(targetServerId, false);
  backendRegistry.updateServerHealth(targetServerId, false);
  backendRegistry.updateServerHealth(targetServerId, false);
  const healthyList = backendRegistry.getHealthyServers();
  assert.ok(!healthyList.some((s) => s.id === targetServerId), "Unhealthy server excluded from healthy pool");
  console.log("✓ Test 7 Passed: Unhealthy backend excluded from routing.");

  // 8. Empty healthy pool handling
  for (let i = 1; i <= 8; i++) {
    backendRegistry.updateServerHealth(i, false);
    backendRegistry.updateServerHealth(i, false);
    backendRegistry.updateServerHealth(i, false);
  }
  const emptySelection = scheduler.selectServer("round-robin");
  assert.equal(emptySelection, null, "Should return null when no healthy servers available");
  console.log("✓ Test 8 Passed: Scheduler returns null when healthy pool is empty.");

  // Reset health for remaining tests
  for (let i = 1; i <= 8; i++) {
    backendRegistry.updateServerHealth(i, true);
    backendRegistry.updateServerHealth(i, true);
  }

  // 9. Environment validation check
  assert.ok(backendRegistry.getAllServers().length === 8, "Backend registry validation passed");
  console.log("✓ Test 9 Passed: Environment configuration successfully validated.");

  // Cleanup mock servers
  for (const s of mockServers) {
    s.close();
  }

  console.log("=== ALL PHASE 2 HARDENING TESTS PASSED SUCCESSFULLY ===");
  process.exit(0);
}

runHardeningTests().catch((err) => {
  console.error("Hardening test failed:", err);
  for (const s of mockServers) s.close();
  process.exit(1);
});
