import {
  ACQUIRE_PROBE_LEASE_SCRIPT,
  RATE_LIMIT_SCRIPT,
  RESERVE_DISCOVERY_PROBE_SCRIPT,
  RECORD_BACKEND_OUTCOME_SCRIPT,
  RELEASE_PROBE_LEASE_SCRIPT,
} from "../../src/state/redis.js";
import { RedisStateAdapter, setRedisStateAdapter } from "../../src/state/redis.js";

export class MockUpstashClient {
  constructor(storage = { values: new Map(), now: () => Date.now() }) {
    this.storage = storage;
    this.failRequests = false;
  }

  valueFor(key) {
    const entry = this.storage.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= this.storage.now()) {
      this.storage.values.delete(key);
      return null;
    }
    return entry.value;
  }

  setValue(key, value, ttlMs = null) {
    this.storage.values.set(key, {
      value,
      expiresAt: ttlMs === null ? null : this.storage.now() + ttlMs,
    });
  }

  ensureAvailable() {
    if (this.failRequests) throw new Error("mock Redis unavailable");
  }

  async mget(...keys) {
    this.ensureAvailable();
    return keys.map((key) => this.valueFor(key));
  }

  async incr(key) {
    this.ensureAvailable();
    const next = Number(this.valueFor(key) || 0) + 1;
    this.setValue(key, String(next));
    return next;
  }

  async eval(script, keys, args) {
    this.ensureAvailable();
    if (script === RATE_LIMIT_SCRIPT) return this.evalRateLimit(keys, args);
    if (script === RECORD_BACKEND_OUTCOME_SCRIPT) return this.evalOutcome(keys, args);
    if (script === ACQUIRE_PROBE_LEASE_SCRIPT) return this.evalAcquireLease(keys, args);
    if (script === RESERVE_DISCOVERY_PROBE_SCRIPT) return this.evalReserveDiscovery(keys, args);
    if (script === RELEASE_PROBE_LEASE_SCRIPT) return this.evalReleaseLease(keys, args);
    throw new Error("Unexpected Redis script in mock");
  }

  evalRateLimit([key], args) {
    const [now, capacity, initialTokens, refillRate, cost, ttl] = args.map(Number);
    const current = this.valueFor(key);
    let tokens = current ? Number(current.tokens) : initialTokens;
    const updatedAt = current ? Number(current.updatedAt) : now;
    tokens = Math.min(capacity, tokens + Math.max(0, now - updatedAt) / 1000 * refillRate);
    const allowed = tokens >= cost;
    let retryAfter = 0;
    if (allowed) tokens -= cost;
    else retryAfter = Math.ceil((cost - tokens) / refillRate);
    this.setValue(key, { tokens, updatedAt: now }, ttl);
    return [allowed ? 1 : 0, retryAfter];
  }

  evalOutcome([healthKey, circuitKey, leaseKey], args) {
    const [now, healthyValue, responseTime, failureThreshold, recoveryThreshold, cooldownMs, healthTtl, circuitTtl] = args.slice(0, 8).map(Number);
    const owner = args[8] || "";
    const probeStartedAt = Number(args[9] || 0);
    const expectedHealthVersion = Number(args[10] || 0);
    const healthy = healthyValue === 1;
    const circuit = this.parse(this.valueFor(circuitKey)) || this.defaultCircuit();
    const latestHealth = this.parse(this.valueFor(healthKey));
    const currentHealthVersion = Number(latestHealth?.version || 0);
    const superseded = owner && (currentHealthVersion !== expectedHealthVersion || (probeStartedAt > 0 && latestHealth && Number(latestHealth.checkedAt) > probeStartedAt));
    let applied = (!owner || this.valueFor(leaseKey) === owner) && !superseded && !(circuit.state === "HALF_OPEN" && circuit.owner !== owner);

    if (applied) {
      this.setValue(healthKey, JSON.stringify({ healthy, checkedAt: now, responseTime, version: currentHealthVersion + 1 }), healthTtl);
      if (healthy && circuit.state === "OPEN") {
        applied = false;
      } else if (healthy && circuit.state === "HALF_OPEN") {
        circuit.successes++;
        circuit.failures = 0;
        if (circuit.successes >= recoveryThreshold) {
          circuit.state = "CLOSED";
          circuit.openedAt = 0;
          circuit.openUntil = 0;
        }
        circuit.owner = "";
      } else if (healthy) {
        circuit.failures = 0;
        circuit.successes = 0;
      } else if (circuit.state === "HALF_OPEN" || circuit.state === "OPEN") {
        circuit.state = "OPEN";
        circuit.failures = Math.max(failureThreshold, circuit.failures) + 1;
        circuit.openedAt = now;
        circuit.openUntil = now + cooldownMs;
        circuit.successes = 0;
        circuit.owner = "";
      } else {
        circuit.failures++;
        circuit.successes = 0;
        if (circuit.failures >= failureThreshold) {
          circuit.state = "OPEN";
          circuit.openedAt = now;
          circuit.openUntil = now + cooldownMs;
        }
      }
      this.setValue(circuitKey, JSON.stringify(circuit), circuitTtl);
    }
    return JSON.stringify({ ...circuit, applied });
  }

  evalReserveDiscovery(keys, args) {
    const [now, count, leaseTtl, cooldownTtl, circuitTtl, healthTtl, globalCooldownTtl, tokenPrefix] = args;
    if (this.valueFor(keys[0])) return [0, ""];

    const cursor = Number(this.valueFor(keys[1]) || 0) + 1;
    this.setValue(keys[1], String(cursor));
    for (let offset = 0; offset < Number(count); offset++) {
      const candidate = (cursor - 1 + offset) % Number(count);
      const base = 2 + candidate * 4;
      const health = this.parse(this.valueFor(keys[base]));
      const circuit = this.parse(this.valueFor(keys[base + 1])) || this.defaultCircuit();
      const leaseKey = keys[base + 2];
      const cooldownKey = keys[base + 3];
      const freshHealthy = health?.healthy === true && Number(now) - Number(health.checkedAt || 0) <= Number(healthTtl) && circuit.state === "CLOSED";
      const circuitReady = circuit.state !== "OPEN" || Number(now) >= Number(circuit.openUntil || 0);
      if (freshHealthy || !circuitReady || this.valueFor(leaseKey) || this.valueFor(cooldownKey)) continue;

      const token = `${tokenPrefix}:${now}:${cursor}:${candidate}`;
      this.setValue(leaseKey, token, Number(leaseTtl));
      this.setValue(cooldownKey, token, Number(cooldownTtl));
      this.setValue(keys[0], token, Number(globalCooldownTtl));
      if (circuit.state === "OPEN" || circuit.state === "HALF_OPEN") {
        circuit.state = "HALF_OPEN";
        circuit.owner = token;
        this.setValue(keys[base + 1], JSON.stringify(circuit), Number(circuitTtl));
      }
      return [candidate + 1, token, now, Number(health?.version || 0)];
    }
    return [0, ""];
  }

  evalAcquireLease([circuitKey, leaseKey], args) {
    const [now, token, leaseTtl, circuitTtl] = args;
    const circuit = this.parse(this.valueFor(circuitKey)) || this.defaultCircuit();
    if (circuit.state === "OPEN" && Number(now) < Number(circuit.openUntil || 0)) return [0, ""];
    if (this.valueFor(leaseKey)) return [0, ""];

    this.setValue(leaseKey, token, Number(leaseTtl));
    if (circuit.state === "OPEN" || circuit.state === "HALF_OPEN") {
      circuit.state = "HALF_OPEN";
      circuit.owner = token;
      this.setValue(circuitKey, JSON.stringify(circuit), Number(circuitTtl));
    }
    return [1, token];
  }

  evalReleaseLease([leaseKey, circuitKey], [token]) {
    if (this.valueFor(leaseKey) !== token) return 0;
    this.storage.values.delete(leaseKey);
    const circuit = this.parse(this.valueFor(circuitKey));
    if (circuit?.state === "HALF_OPEN" && circuit.owner === token) {
      circuit.owner = "";
      const existing = this.storage.values.get(circuitKey);
      this.setValue(circuitKey, JSON.stringify(circuit), existing?.expiresAt === null ? null : Math.max(1, existing.expiresAt - this.storage.now()));
    }
    return 1;
  }

  defaultCircuit() {
    return { state: "CLOSED", failures: 0, successes: 0, openedAt: 0, openUntil: 0, owner: "" };
  }

  parse(value) {
    if (!value) return null;
    return typeof value === "string" ? JSON.parse(value) : value;
  }
}

export function installMockUpstash({ now = Date.now, storage = { values: new Map(), now } } = {}) {
  const client = new MockUpstashClient(storage);
  const adapter = new RedisStateAdapter({
    client,
    now: storage.now,
    env: {
      NODE_ENV: process.env.NODE_ENV || "test",
      REDIS_KEY_PREFIX: "test-lb:v1",
      VERCEL_ENV: "test",
      RATE_LIMIT_HASH_SECRET: "test-rate-limit-hash-secret",
    },
  });
  setRedisStateAdapter(adapter);
  return { client, adapter, storage };
}
