import assert from "node:assert/strict";
import { config } from "../../src/config/index.js";
import { rateLimiter } from "../../src/security/rateLimiter.js";
import {
  RedisStateAdapter,
  resolveRedisCredentials,
  setRedisStateAdapter,
} from "../../src/state/redis.js";
import { MockUpstashClient } from "../helpers/mockUpstash.js";

let now = 1000;
const storage = { values: new Map(), now: () => now };
const env = {
  NODE_ENV: "test",
  REDIS_KEY_PREFIX: "test-lb:v1",
  VERCEL_ENV: "test",
  RATE_LIMIT_HASH_SECRET: "test-only-hash-secret",
};
const clientA = new MockUpstashClient(storage);
const clientB = new MockUpstashClient(storage);
const adapterA = new RedisStateAdapter({ client: clientA, env, now: () => now, tokenFactory: () => `owner-${now}` });
const adapterB = new RedisStateAdapter({ client: clientB, env, now: () => now, tokenFactory: () => `other-${now}` });

assert.deepEqual(resolveRedisCredentials({
  UPSTASH_REDIS_REST_URL: "https://redis.example",
  UPSTASH_REDIS_REST_TOKEN: "token",
}), { url: "https://redis.example", token: "token" });
assert.deepEqual(resolveRedisCredentials({
  KV_REST_API_URL: "https://redis.example",
  KV_REST_API_TOKEN: "token",
}), { url: "https://redis.example", token: "token" });
assert.throws(() => resolveRedisCredentials({ UPSTASH_REDIS_REST_URL: "https://redis.example" }), /complete URL\/token pair/);
assert.throws(() => resolveRedisCredentials({
  UPSTASH_REDIS_REST_URL: "https://one.example",
  UPSTASH_REDIS_REST_TOKEN: "one",
  KV_REST_API_URL: "https://two.example",
  KV_REST_API_TOKEN: "two",
}), /conflict/);

const clientHash = adapterA.hashClientIdentity("203.0.113.8", env.RATE_LIMIT_HASH_SECRET);
const limits = await Promise.all(Array.from({ length: 40 }, (_, index) =>
  (index % 2 ? adapterA : adapterB).consumeRateLimit(clientHash, {
    capacity: 7,
    initialTokens: 7,
    refillRate: 1,
    cost: 1,
    ttlMs: 1000,
  })
));
assert.equal(limits.filter((result) => Number(result[0]) === 1).length, 7, "Concurrent calls consume a shared bucket atomically");
now += 1001;
assert.equal(Number((await adapterB.consumeRateLimit(clientHash, {
  capacity: 7,
  initialTokens: 7,
  refillRate: 1,
  cost: 1,
  ttlMs: 1000,
}))[0]), 1, "Expired rate buckets start with initial tokens");

for (let failure = 0; failure < 2; failure++) {
  await adapterA.recordBackendOutcome(1, false, {
    failureThreshold: 2,
    recoveryThreshold: 2,
    cooldownMs: 100,
    healthTtlMs: 500,
    circuitTtlMs: 5000,
  });
}
let backend = (await adapterB.getBackendStates([1], { healthTtlMs: 500 }))[0];
assert.equal(backend.circuit.state, "OPEN");
assert.equal(await adapterA.acquireProbeLease(1, { leaseTtlMs: 50, circuitTtlMs: 5000 }), null, "Open circuit blocks probes until cooldown");

now = Number(backend.circuit.openUntil) + 1;
const firstOwner = await adapterA.acquireProbeLease(1, { leaseTtlMs: 50, circuitTtlMs: 5000 });
assert.ok(firstOwner);
assert.equal((await adapterB.getBackendStates([1]))[0].circuit.state, "HALF_OPEN");
assert.equal(await adapterB.acquireProbeLease(1, { leaseTtlMs: 50, circuitTtlMs: 5000 }), null, "Only one half-open probe owner is allowed");
backend = (await adapterA.getBackendStates([1]))[0];
await adapterA.recordBackendOutcome(1, true, {
  ownerToken: firstOwner,
  probeStartedAt: now,
  expectedHealthVersion: backend.health.version,
  failureThreshold: 2,
  recoveryThreshold: 2,
  cooldownMs: 100,
  healthTtlMs: 500,
  circuitTtlMs: 5000,
});
assert.equal(await adapterA.releaseProbeLease(1, firstOwner), true);

const secondOwner = await adapterB.acquireProbeLease(1, { leaseTtlMs: 50, circuitTtlMs: 5000 });
assert.ok(secondOwner);
backend = (await adapterB.getBackendStates([1]))[0];
await adapterB.recordBackendOutcome(1, true, {
  ownerToken: secondOwner,
  probeStartedAt: now,
  expectedHealthVersion: backend.health.version,
  failureThreshold: 2,
  recoveryThreshold: 2,
  cooldownMs: 100,
  healthTtlMs: 500,
  circuitTtlMs: 5000,
});
assert.equal(await adapterB.releaseProbeLease(1, secondOwner), true);
backend = (await adapterA.getBackendStates([1]))[0];
assert.equal(backend.circuit.state, "CLOSED", "Two owned half-open successes close the circuit");
assert.equal(backend.healthy, true);

const expiringOwner = await adapterA.acquireProbeLease(2, { leaseTtlMs: 20, circuitTtlMs: 5000 });
assert.ok(expiringOwner);
now += 21;
const replacementOwner = await adapterB.acquireProbeLease(2, { leaseTtlMs: 20, circuitTtlMs: 5000 });
assert.ok(replacementOwner);
assert.equal(await adapterA.releaseProbeLease(2, expiringOwner), false, "Expired lease owner cannot release its replacement");
assert.equal(await adapterB.releaseProbeLease(2, replacementOwner), true);

storage.values.clear();
now += 2000;
await adapterA.recordBackendOutcome(3, true, { healthTtlMs: 120000, circuitTtlMs: 5000 });
const discoveryIds = [];
for (let attempt = 0; attempt < 8; attempt++) {
  const reservation = await (attempt % 2 ? adapterB : adapterA).reserveNextDiscoveryProbe([1, 2, 3, 4, 5, 6, 7, 8], {
    leaseTtlMs: 500,
    cooldownTtlMs: 1500,
    globalCooldownTtlMs: 1000,
    circuitTtlMs: 5000,
    healthTtlMs: 120000,
  });
  if (reservation) {
    discoveryIds.push(reservation.id);
    await (attempt % 2 ? adapterB : adapterA).recordBackendOutcome(reservation.id, true, {
      ownerToken: reservation.ownerToken,
      healthTtlMs: 120000,
      circuitTtlMs: 5000,
    });
    await (attempt % 2 ? adapterB : adapterA).releaseProbeLease(reservation.id, reservation.ownerToken);
  }
  now += 1001;
}
assert.deepEqual(discoveryIds, [1, 2, 4, 5, 6, 7, 8], "One healthy backend does not prevent progressive discovery of UNKNOWN backends");

storage.values.clear();
const concurrentReservations = await Promise.all([
  adapterA.reserveNextDiscoveryProbe([1, 2, 3], { globalCooldownTtlMs: 1000 }),
  adapterB.reserveNextDiscoveryProbe([1, 2, 3], { globalCooldownTtlMs: 1000 }),
]);
assert.equal(concurrentReservations.filter(Boolean).length, 1, "Concurrent gateway instances share one discovery reservation");

storage.values.clear();
const staleHealthKey = adapterA.healthKey(1);
clientA.setValue(staleHealthKey, JSON.stringify({ healthy: true, checkedAt: now - 121000 }), 500000);
clientA.setValue(adapterA.circuitKey(1), JSON.stringify({ state: "CLOSED", failures: 0, successes: 0, openUntil: 0, owner: "" }), 5000);
const staleReservation = await adapterB.reserveNextDiscoveryProbe([1], {
  leaseTtlMs: 20,
  cooldownTtlMs: 20,
  globalCooldownTtlMs: 20,
  healthTtlMs: 120000,
  circuitTtlMs: 5000,
});
assert.equal(staleReservation?.id, 1, "Stale healthy records are eligible for a bounded probe");
now += 21;
const replacementReservation = await adapterA.reserveNextDiscoveryProbe([1], {
  leaseTtlMs: 20,
  cooldownTtlMs: 20,
  globalCooldownTtlMs: 20,
  healthTtlMs: 120000,
  circuitTtlMs: 5000,
});
assert.ok(replacementReservation);
const staleWrite = await adapterB.recordBackendOutcome(1, false, { ownerToken: staleReservation.ownerToken, healthTtlMs: 120000, circuitTtlMs: 5000 });
assert.equal(staleWrite.applied, false, "Expired probe owner cannot overwrite state after lease replacement");
assert.equal(await adapterA.releaseProbeLease(1, replacementReservation.ownerToken), true);

storage.values.clear();
const competingProbe = await adapterA.reserveNextDiscoveryProbe([1], {
  leaseTtlMs: 100,
  cooldownTtlMs: 100,
  globalCooldownTtlMs: 100,
  healthTtlMs: 120000,
  circuitTtlMs: 5000,
});
assert.ok(competingProbe);
now += 1;
await adapterB.recordBackendOutcome(1, true, { healthTtlMs: 120000, circuitTtlMs: 5000 });
const losingProbe = await adapterA.recordBackendOutcome(1, false, {
  ownerToken: competingProbe.ownerToken,
  probeStartedAt: competingProbe.probeStartedAt,
  expectedHealthVersion: competingProbe.expectedHealthVersion,
  healthTtlMs: 120000,
  circuitTtlMs: 5000,
});
assert.equal(losingProbe.applied, false, "A failed probe cannot replace a newer healthy request observation");
assert.equal((await adapterA.getBackendStates([1]))[0].healthy, true);
await adapterA.releaseProbeLease(1, competingProbe.ownerToken);

const roundRobin = await Promise.all(Array.from({ length: 12 }, (_, index) =>
  (index % 2 ? adapterA : adapterB).nextRoundRobinIndex("backends", 4)
));
assert.deepEqual(roundRobin, [0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3], "INCR is shared across adapter instances");

now += 501;
assert.equal((await adapterA.getBackendStates([1], { healthTtlMs: 500 }))[0].health, null, "Health records expire to unknown");

config.rateLimit.hashSecret = env.RATE_LIMIT_HASH_SECRET;
setRedisStateAdapter(adapterA);
clientA.failRequests = true;
clientB.failRequests = true;
let unavailableResponse;
await rateLimiter(
  { originalUrl: "/api/v1/tutor/chat", ip: "203.0.113.8", socket: {} },
  { status(code) { this.statusCode = code; return this; }, json(body) { unavailableResponse = { status: this.statusCode, body }; return this; } },
  () => assert.fail("Request must not pass when Redis is unavailable")
);
assert.equal(unavailableResponse.status, 503);
await assert.rejects(() => adapterB.getBackendStates([1]), /unavailable/);

clientA.failRequests = false;
config.rateLimit.hashSecret = undefined;
let missingHashSecretResponse;
await rateLimiter(
  { originalUrl: "/api/v1/tutor/chat", ip: "203.0.113.8", socket: {} },
  { status(code) { this.statusCode = code; return this; }, json(body) { missingHashSecretResponse = { status: this.statusCode, body }; return this; } },
  () => assert.fail("Request must not pass without the mandatory HMAC secret")
);
assert.equal(missingHashSecretResponse.status, 503);

console.log("Redis state tests passed: credentials, atomic limits, TTLs, circuits, probe ownership, leases, INCR, multi-instance state, and outages.");
