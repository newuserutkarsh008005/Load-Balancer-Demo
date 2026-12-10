import { config } from "../config/index.js";
import { redisState } from "../state/redis.js";

const PUBLIC_HEALTH_PATHS = new Set([
  "/api/v1/health",
  "/api/v1/gateway/health",
]);

export async function rateLimiter(req, res, next) {
  const path = (req.originalUrl || req.url).split("?")[0];
  if (PUBLIC_HEALTH_PATHS.has(path)) return next();

  try {
    if (!config.rateLimit.hashSecret) {
      throw new Error("RATE_LIMIT_HASH_SECRET is required");
    }

    const identity = req.ip || req.socket?.remoteAddress || "unknown";
    const clientHash = redisState.hashClientIdentity(identity, config.rateLimit.hashSecret);
    const result = await redisState.consumeRateLimit(clientHash, {
      capacity: config.rateLimit.capacity,
      initialTokens: config.rateLimit.initialTokens,
      refillRate: config.rateLimit.refillRate,
      cost: config.rateLimit.cost,
      ttlMs: config.rateLimit.idleTtlMs,
    });
    const allowed = Number(result?.[0]) === 1;

    if (allowed) return next();

    const retryAfter = Math.max(1, Number(result?.[1]) || 1);
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({
      error: "Too Many Requests",
      message: "Rate limit exceeded. Please try again later.",
    });
  } catch {
    return res.status(503).json({
      error: "Service Unavailable",
      message: "Gateway coordination is temporarily unavailable.",
    });
  }
}
