import assert from "node:assert/strict";
import express from "express";
import { backendRegistry } from "../../src/core/backendRegistry.js";
import { config } from "../../src/config/index.js";
import { proxyHandler } from "../../src/proxy/proxyHandler.js";
import { installMockUpstash } from "../helpers/mockUpstash.js";

const mockRedis = installMockUpstash();
const probeRequests = [];
config.nodeEnv = "development";
config.backendSharedSecret = "test-gateway-secret";
config.rateLimit.hashSecret = "test-rate-limit-secret";
config.algorithm = "random";
config.healthCheck.timeout = 1000;
config.healthCheck.probeLeaseMs = 1000;
config.healthCheck.probeBackendCooldownMs = 100;
config.healthCheck.probeDiscoveryCooldownMs = 100;

const upstreamApp = express();
upstreamApp.use(express.json());
upstreamApp.get("/api/v1/health", (req, res) => {
  assert.equal(req.headers["x-internal-service-auth"], config.backendSharedSecret);
  const backendId = Number(req.query.backend);
  probeRequests.push(backendId);
  setTimeout(() => res.status(200).json({ status: "healthy" }), 250);
});
upstreamApp.post("/api/v1/tutor/chat", (req, res) => {
  assert.equal(req.headers["x-internal-service-auth"], config.backendSharedSecret);
  res.status(200).json({ reply: "ok", body: req.body });
});

const upstream = await new Promise((resolve) => {
  const server = upstreamApp.listen(0, "127.0.0.1", () => resolve(server));
});
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
for (let id = 1; id <= 8; id++) {
  process.env[`BACKEND_${id}_URL`] = upstreamUrl;
}
backendRegistry.initialize();
for (const server of backendRegistry.getAllServers()) {
  server.healthCheckUrl = `${upstreamUrl}/api/v1/health?backend=${server.id}`;
}
await backendRegistry.updateSharedServerHealth(3, true, 1);

function createGateway() {
  const app = express();
  app.use(express.json());
  app.all("/api/v1/*path", proxyHandler);
  return app;
}

const gatewayA = createGateway().listen(0, "127.0.0.1");
const gatewayB = createGateway().listen(0, "127.0.0.1");
await Promise.all([
  new Promise((resolve) => gatewayA.once("listening", resolve)),
  new Promise((resolve) => gatewayB.once("listening", resolve)),
]);

async function sendChat(server) {
  const startedAt = Date.now();
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/tutor/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hello" }),
  });
  return { response, elapsed: Date.now() - startedAt };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}

try {
  const [first, concurrent] = await Promise.all([sendChat(gatewayA), sendChat(gatewayB)]);
  assert.equal(first.response.status, 200);
  assert.equal(concurrent.response.status, 200);
  assert.ok(first.elapsed < 200, `User response should not wait for slow health probe (${first.elapsed}ms)`);
  assert.ok(await waitFor(() => probeRequests.length >= 1));
  assert.equal(probeRequests.length, 1, "Concurrent gateway instances share the probe reservation");

  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await sendChat(attempt % 2 ? gatewayA : gatewayB);
    assert.equal(result.response.status, 200);
    const healthyServers = await backendRegistry.getSharedHealthyServers();
    if (healthyServers.length === 8) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const discovered = await backendRegistry.getSharedHealthyServers();
  assert.equal(discovered.length, 8, `Expected progressive discovery of all 8 configured entries, got ${discovered.map((server) => server.id)}`);
  assert.equal(new Set(probeRequests).size, 7, "The already-healthy backend is skipped while all unknown entries are probed");
  const probesAfterDiscovery = probeRequests.length;
  const healthyTraffic = await sendChat(gatewayA);
  assert.equal(healthyTraffic.response.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(probeRequests.length, probesAfterDiscovery, "Fresh healthy entries do not trigger probes on every request");
  console.log("Passive health discovery passed: one healthy plus seven unknown, concurrent instances, progressive probing, and non-blocking user responses.");
} finally {
  await Promise.all([
    new Promise((resolve) => gatewayA.close(resolve)),
    new Promise((resolve) => gatewayB.close(resolve)),
    new Promise((resolve) => upstream.close(resolve)),
  ]);
}
