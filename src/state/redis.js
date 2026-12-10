import { createHmac, randomUUID } from "node:crypto";
import { Redis } from "@upstash/redis";

export const RATE_LIMIT_SCRIPT = `
local tokens = tonumber(redis.call('HGET', KEYS[1], 'tokens'))
local updatedAt = tonumber(redis.call('HGET', KEYS[1], 'updatedAt'))
local now = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local initialTokens = tonumber(ARGV[3])
local refillRate = tonumber(ARGV[4])
local cost = tonumber(ARGV[5])
local ttl = tonumber(ARGV[6])

if not tokens then
  tokens = initialTokens
  updatedAt = now
else
  local elapsed = math.max(0, now - (updatedAt or now)) / 1000
  tokens = math.min(capacity, tokens + elapsed * refillRate)
end

local allowed = 0
local retryAfter = 0
if tokens >= cost then
  allowed = 1
  tokens = tokens - cost
else
  retryAfter = math.ceil((cost - tokens) / refillRate)
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'updatedAt', now)
redis.call('PEXPIRE', KEYS[1], ttl)
return { allowed, retryAfter }
`;

export const RECORD_BACKEND_OUTCOME_SCRIPT = `
local now = tonumber(ARGV[1])
local healthy = ARGV[2] == '1'
local duration = tonumber(ARGV[3])
local failureThreshold = tonumber(ARGV[4])
local recoveryThreshold = tonumber(ARGV[5])
local cooldownMs = tonumber(ARGV[6])
local healthTtl = tonumber(ARGV[7])
local circuitTtl = tonumber(ARGV[8])
local owner = ARGV[9]
local circuitRaw = redis.call('GET', KEYS[2])
local circuit
if circuitRaw then
  circuit = cjson.decode(circuitRaw)
else
  circuit = { state = 'CLOSED', failures = 0, successes = 0, openedAt = 0, openUntil = 0, owner = '' }
end

local applied = true
if circuit.state == 'HALF_OPEN' and circuit.owner ~= owner then
  applied = false
end

if applied then
  if healthy then
    redis.call('SET', KEYS[1], cjson.encode({ healthy = true, checkedAt = now, responseTime = duration }), 'PX', healthTtl)
    if circuit.state == 'OPEN' then
      applied = false
    elseif circuit.state == 'HALF_OPEN' then
      circuit.successes = (circuit.successes or 0) + 1
      circuit.failures = 0
      if circuit.successes >= recoveryThreshold then
        circuit.state = 'CLOSED'
        circuit.openedAt = 0
        circuit.openUntil = 0
      end
      circuit.owner = ''
    else
      circuit.failures = 0
      circuit.successes = 0
    end
  else
    redis.call('SET', KEYS[1], cjson.encode({ healthy = false, checkedAt = now, responseTime = duration }), 'PX', healthTtl)
    if circuit.state == 'HALF_OPEN' or circuit.state == 'OPEN' then
      circuit.state = 'OPEN'
      circuit.failures = math.max(failureThreshold, circuit.failures or 0) + 1
      circuit.openedAt = now
      circuit.openUntil = now + cooldownMs
      circuit.successes = 0
      circuit.owner = ''
    else
      circuit.failures = (circuit.failures or 0) + 1
      circuit.successes = 0
      if circuit.failures >= failureThreshold then
        circuit.state = 'OPEN'
        circuit.openedAt = now
        circuit.openUntil = now + cooldownMs
      end
    end
  end

  redis.call('SET', KEYS[2], cjson.encode(circuit), 'PX', circuitTtl)
end

return cjson.encode({ state = circuit.state, failures = circuit.failures or 0, successes = circuit.successes or 0, openUntil = circuit.openUntil or 0, applied = applied })
`;

export const ACQUIRE_PROBE_LEASE_SCRIPT = `
local now = tonumber(ARGV[1])
local token = ARGV[2]
local leaseTtl = tonumber(ARGV[3])
local circuitTtl = tonumber(ARGV[4])
local circuitRaw = redis.call('GET', KEYS[1])
local circuit
if circuitRaw then
  circuit = cjson.decode(circuitRaw)
else
  circuit = { state = 'CLOSED', failures = 0, successes = 0, openedAt = 0, openUntil = 0, owner = '' }
end

if circuit.state == 'OPEN' and now < (circuit.openUntil or 0) then
  return { 0, '' }
end
if redis.call('EXISTS', KEYS[2]) == 1 then
  return { 0, '' }
end

redis.call('SET', KEYS[2], token, 'PX', leaseTtl, 'NX')
if circuit.state == 'OPEN' or circuit.state == 'HALF_OPEN' then
  circuit.state = 'HALF_OPEN'
  circuit.successes = circuit.successes or 0
  circuit.owner = token
  redis.call('SET', KEYS[1], cjson.encode(circuit), 'PX', circuitTtl)
end
return { 1, token }
`;

export const RELEASE_PROBE_LEASE_SCRIPT = `
local token = ARGV[1]
if redis.call('GET', KEYS[1]) ~= token then
  return 0
end
redis.call('DEL', KEYS[1])
local circuitRaw = redis.call('GET', KEYS[2])
if circuitRaw then
  local circuit = cjson.decode(circuitRaw)
  if circuit.state == 'HALF_OPEN' and circuit.owner == token then
    circuit.owner = ''
    redis.call('SET', KEYS[2], cjson.encode(circuit), 'KEEPTTL')
  end
end
return 1
`;

function normalizedSegment(value) {
  return String(value || "development").replace(/[^a-zA-Z0-9_-]/g, "_");
}

export function resolveRedisCredentials(env = process.env) {
  const upstashUrl = env.UPSTASH_REDIS_REST_URL;
  const upstashToken = env.UPSTASH_REDIS_REST_TOKEN;
  const kvUrl = env.KV_REST_API_URL;
  const kvToken = env.KV_REST_API_TOKEN;
  const upstashPartial = Boolean(upstashUrl) !== Boolean(upstashToken);
  const kvPartial = Boolean(kvUrl) !== Boolean(kvToken);

  if (upstashPartial || kvPartial) {
    throw new Error("Redis REST credentials must be provided as a complete URL/token pair");
  }
  if (upstashUrl && kvUrl && (upstashUrl !== kvUrl || upstashToken !== kvToken)) {
    throw new Error("Upstash and KV Redis credential pairs conflict");
  }

  const url = upstashUrl || kvUrl;
  const token = upstashToken || kvToken;
  if (!url || !token) {
    throw new Error("Redis REST credentials are required");
  }

  return { url, token };
}

export class RedisStateAdapter {
  constructor({ client, env = process.env, now = Date.now, tokenFactory = randomUUID } = {}) {
    this.client = client;
    this.env = env;
    this.now = now;
    this.tokenFactory = tokenFactory;
    const rootPrefix = (env.REDIS_KEY_PREFIX || "lb:v1")
      .split(":")
      .map(normalizedSegment)
      .join(":");
    this.prefix = `${rootPrefix}:${normalizedSegment(env.VERCEL_ENV || env.NODE_ENV || "development")}`;
  }

  getClient() {
    if (!this.client) {
      const credentials = resolveRedisCredentials(this.env);
      this.client = new Redis(credentials);
    }
    return this.client;
  }

  rateLimitKey(clientHash) {
    return `${this.prefix}:rate:${clientHash}`;
  }

  healthKey(id) {
    return `${this.prefix}:backend:${id}:health`;
  }

  circuitKey(id) {
    return `${this.prefix}:backend:${id}:circuit`;
  }

  probeLeaseKey(id) {
    return `${this.prefix}:lock:probe:${id}`;
  }

  async consumeRateLimit(clientHash, { capacity, initialTokens, refillRate, cost = 1, ttlMs = 3600000 }) {
    return this.getClient().eval(
      RATE_LIMIT_SCRIPT,
      [this.rateLimitKey(clientHash)],
      [this.now(), capacity, initialTokens, refillRate, cost, ttlMs]
    );
  }

  async getBackendStates(ids, { healthTtlMs = 120000 } = {}) {
    if (!ids.length) return [];
    const keys = ids.flatMap((id) => [this.healthKey(id), this.circuitKey(id)]);
    const records = await this.getClient().mget(...keys);
    const now = this.now();
    return ids.map((id, index) => {
      const health = this.parseJson(records[index * 2]);
      const circuit = this.parseJson(records[index * 2 + 1]);
      const healthFresh = health && now - Number(health.checkedAt) <= healthTtlMs;
      return {
        id,
        healthy: Boolean(healthFresh && health.healthy && circuit?.state === "CLOSED"),
        health: healthFresh ? health : null,
        circuit: circuit || { state: "UNKNOWN", failures: 0, successes: 0, openUntil: 0 },
      };
    });
  }

  async recordBackendOutcome(id, healthy, { responseTime = 0, failureThreshold = 3, recoveryThreshold = 2, cooldownMs = 30000, healthTtlMs = 120000, circuitTtlMs = 86400000, ownerToken = "" } = {}) {
    const result = await this.getClient().eval(
      RECORD_BACKEND_OUTCOME_SCRIPT,
      [this.healthKey(id), this.circuitKey(id)],
      [this.now(), healthy ? 1 : 0, responseTime, failureThreshold, recoveryThreshold, cooldownMs, healthTtlMs, circuitTtlMs, ownerToken]
    );
    return this.parseJson(result);
  }

  async acquireProbeLease(id, { leaseTtlMs = 10000, circuitTtlMs = 86400000 } = {}) {
    const token = this.tokenFactory();
    const result = await this.getClient().eval(
      ACQUIRE_PROBE_LEASE_SCRIPT,
      [this.circuitKey(id), this.probeLeaseKey(id)],
      [this.now(), token, leaseTtlMs, circuitTtlMs]
    );
    return Number(result?.[0]) === 1 ? token : null;
  }

  async releaseProbeLease(id, token) {
    return Number(await this.getClient().eval(
      RELEASE_PROBE_LEASE_SCRIPT,
      [this.probeLeaseKey(id), this.circuitKey(id)],
      [token]
    )) === 1;
  }

  async nextRoundRobinIndex(poolName, eligibleCount) {
    if (eligibleCount < 1) return -1;
    const value = Number(await this.getClient().incr(`${this.prefix}:scheduler:${normalizedSegment(poolName)}:rr`));
    return (value - 1) % eligibleCount;
  }

  hashClientIdentity(identity, secret = this.env.RATE_LIMIT_HASH_SECRET) {
    if (!secret) throw new Error("RATE_LIMIT_HASH_SECRET is required");
    return createHmac("sha256", secret).update(String(identity)).digest("hex");
  }

  parseJson(value) {
    if (!value) return null;
    if (typeof value === "object") return value;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
}

let activeRedisState = new RedisStateAdapter();

export function setRedisStateAdapter(adapter) {
  activeRedisState = adapter;
}

export const redisState = new Proxy(Object.create(null), {
  get(_target, property) {
    const value = activeRedisState[property];
    return typeof value === "function" ? value.bind(activeRedisState) : value;
  },
});
