import dotenv from "dotenv";
dotenv.config();

export const config = {
  port: parseInt(process.env.PORT || "3000", 10),
  nodeEnv: process.env.NODE_ENV || "development",
  rateLimit: {
    capacity: parseInt(process.env.RATE_LIMIT_CAPACITY || "200", 10),
    initialTokens: parseInt(process.env.RATE_LIMIT_INITIAL_TOKENS || "100", 10),
    refillRate: parseInt(process.env.RATE_LIMIT_REFILL_RATE || "3", 10),
    hashSecret: process.env.RATE_LIMIT_HASH_SECRET,
    cost: 1,
    idleTtlMs: 60 * 60 * 1000,
  },
  limits: {
    jsonBody: process.env.REQUEST_BODY_LIMIT || "1mb",
    multipartBody: process.env.MULTIPART_BODY_LIMIT || "10mb",
    // For testing: allow larger bodies (10MB)
    jsonBodyTest: "10mb",
  },
  timeouts: {
    connection: parseInt(process.env.PROXY_CONNECT_TIMEOUT || "5000", 10),
    response: parseInt(process.env.PROXY_RESPONSE_TIMEOUT || "30000", 10),
    overall: parseInt(process.env.PROXY_OVERALL_TIMEOUT || "30000", 10),
  },
  backendSharedSecret: process.env.BACKEND_SHARED_SECRET,
  backends: [
    { id: 1, url: process.env.BACKEND_1_URL || "https://ai-chatbot-iitm-server-1.vercel.app" },
    { id: 2, url: process.env.BACKEND_2_URL || "https://ai-chatbot-iitm-server-2.vercel.app" },
    { id: 3, url: process.env.BACKEND_3_URL || "https://ai-chatbot-iitm-server-3.vercel.app" },
    { id: 4, url: process.env.BACKEND_4_URL || "https://ai-chatbot-iitm-server-4.vercel.app" },
    { id: 5, url: process.env.BACKEND_5_URL || "https://ai-chatbot-iitm-server-5.vercel.app" },
    { id: 6, url: process.env.BACKEND_6_URL || "https://ai-chatbot-iitm-server-6.vercel.app" },
    { id: 7, url: process.env.BACKEND_7_URL || "https://ai-chatbot-iitm-server-7.vercel.app" },
    { id: 8, url: process.env.BACKEND_8_URL || "https://ai-chatbot-iitm-server-8.vercel.app" },
  ],
  healthCheck: {
    interval: parseInt(process.env.HEALTH_CHECK_INTERVAL || "30000", 10),
    timeout: parseInt(process.env.HEALTH_CHECK_TIMEOUT || "5000", 10),
    path: process.env.HEALTH_CHECK_PATH || "/api/v1/health",
    failureThreshold: parseInt(process.env.FAILURE_THRESHOLD || "3", 10),
    recoveryThreshold: parseInt(process.env.RECOVERY_THRESHOLD || "2", 10),
    maxConcurrentProbes: parseInt(process.env.HEALTH_CHECK_MAX_CONCURRENT || "4", 10),
    freshnessTtlMs: 120000,
    circuitTtlMs: 86400000,
    circuitCooldownMs: 30000,
    probeLeaseMs: 10000,
    probeDiscoveryCooldownMs: 1000,
    probeBackendCooldownMs: 15000,
  },
  algorithm: process.env.LOAD_BALANCING_ALGORITHM || "random",
};
