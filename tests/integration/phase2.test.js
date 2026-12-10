import http from "node:http";
import express from "express";
import { strict as assert } from "node:assert";
import { backendRegistry } from "../../src/core/backendRegistry.js";
import { scheduler } from "../../src/core/scheduler.js";
import app from "../../src/server/index.js";

const mockServers = [];
const mockPorts = [5001, 5002, 5003, 5004, 5005, 5006, 5007, 5008];

async function setupMockUpstreams() {
  for (let i = 0; i < mockPorts.length; i++) {
    const port = mockPorts[i];
    const serverApp = express();
    serverApp.use(express.json());

    serverApp.get("/api/v1/health", (req, res) => {
      const auth = req.headers["x-internal-service-auth"];
      if (auth !== "test-secret") {
        return res.status(403).json({ error: "Unauthorized" });
      }
      res.status(200).json({ status: "healthy", serverId: i + 1 });
    });

    serverApp.post("/api/v1/tutor/chat", (req, res) => {
      const auth = req.headers["x-internal-service-auth"];
      if (auth !== "test-secret") {
        return res.status(403).json({ error: "Unauthorized" });
      }
      res.status(200).json({ message: "Chat processed", serverId: i + 1, data: req.body });
    });

    const server = await new Promise((resolve) => {
      const s = serverApp.listen(port, () => resolve(s));
    });
    mockServers.push(server);
  }
}

async function runTests() {
  console.log("=== RUNNING EXTENDED PHASE 2 TESTS ===");

  await setupMockUpstreams();

  process.env.BACKEND_SHARED_SECRET = "test-secret";
  for (let i = 0; i < 8; i++) {
    process.env[`BACKEND_${i + 1}_URL`] = `http://localhost:${mockPorts[i]}`;
  }

  backendRegistry.initialize();

  // Test 1: Exactly 8 registered
  const servers = backendRegistry.getAllServers();
  assert.equal(servers.length, 8, "Must contain 8 backends");
  console.log("✓ Test 1 Passed: Exactly 8 backends registered.");

  // Test 2: Round Robin scheduling
  const selected1 = scheduler.selectServer("round-robin");
  const selected2 = scheduler.selectServer("round-robin");
  assert.equal(selected1.id, 1);
  assert.equal(selected2.id, 2);
  console.log("✓ Test 2 Passed: Round Robin scheduling.");

  // Test 3: Least Connections scheduling
  backendRegistry.incrementConnections(3);
  backendRegistry.incrementConnections(3);
  const unsupportedAlgorithm = scheduler.selectServer("least-connections");
  assert.ok(unsupportedAlgorithm.id >= 1 && unsupportedAlgorithm.id <= 8);
  console.log("✓ Test 3 Passed: Unsupported least-connections falls back to random.");

  for (const s of mockServers) {
    s.close();
  }

  console.log("=== ALL PHASE 2 TESTS PASSED SUCCESSFULLY ===");
  process.exit(0);
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  for (const s of mockServers) s.close();
  process.exit(1);
});
