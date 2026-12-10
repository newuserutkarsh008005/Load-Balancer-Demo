import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { config } from "../../src/config/index.js";
import { installMockUpstash } from "../helpers/mockUpstash.js";

config.backendSharedSecret = "test-backend-secret";
config.rateLimit.hashSecret = "test-rate-limit-secret";
const mockRedis = installMockUpstash();

const originalListen = net.Server.prototype.listen;
const originalSetInterval = globalThis.setInterval;
let listenCalls = 0;
let intervalCalls = 0;

net.Server.prototype.listen = function (...args) {
  listenCalls++;
  return originalListen.apply(this, args);
};
globalThis.setInterval = function (...args) {
  intervalCalls++;
  return originalSetInterval.apply(this, args);
};

let app;
try {
  ({ default: app } = await import("../../src/index.js"));
} finally {
  net.Server.prototype.listen = originalListen;
  globalThis.setInterval = originalSetInterval;
}

assert.equal(typeof app, "function", "Vercel entrypoint exports an Express app");
assert.equal(listenCalls, 0, "Vercel import must not start an HTTP listener");
assert.equal(intervalCalls, 0, "Vercel import must not start a timer");

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

try {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const rootResponse = await fetch(baseUrl);
  assert.equal(rootResponse.status, 200);
  assert.equal((await rootResponse.json()).healthEndpoint, "/api/v1/gateway/health");

  const healthResponse = await fetch(`${baseUrl}/api/v1/gateway/health`);
  assert.equal(healthResponse.status, 200);
  const healthBody = await healthResponse.json();
  assert.equal(healthBody.totalBackends, 8);

  mockRedis.client.failRequests = true;
  const degradedResponse = await fetch(`${baseUrl}/api/v1/gateway/health`);
  assert.equal(degradedResponse.status, 503);
  assert.equal((await degradedResponse.json()).status, "degraded");

  console.log("Vercel entrypoint imports without listener/timer side effects and preserves app routes.");
} finally {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}