import express from "express";
import cors from "cors";
import { config } from "../config/index.js";
import { backendRegistry } from "../core/backendRegistry.js";
import { healthChecker } from "../health/healthChecker.js";
import { proxyHandler } from "../proxy/proxyHandler.js";
import { rateLimiter } from "../security/rateLimiter.js";

const app = express();

// Security headers (built-in security middleware without extra packages)
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

// Explicit CORS configuration - only allow specific origins
// In production, this should be restricted to your frontend domain(s)
// In development, allow local origins for testing
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",")
  : ["http://localhost:3000", "http://localhost:9877"];

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (like curl, mobile apps, server-to-server)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    callback(null, false); // Explicitly reject unknown origins
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "X-Internal-Service-Auth",
    "X-Custom-Header",
    "Authorization",
  ],
  credentials: true,
  maxAge: 86400, // 24 hours
};

app.use(cors(corsOptions));

// Request parsing limits (JSON vs Multipart)
// In development/test, use larger limits for testing large request bodies
const jsonBodyLimit = config.nodeEnv !== "production" ? "10mb" : config.limits.jsonBody;
const multipartBodyLimit = config.nodeEnv !== "production" ? "10mb" : config.limits.multipartBody;
app.use(express.json({ limit: jsonBodyLimit }));
app.use(express.urlencoded({ extended: true, limit: multipartBodyLimit }));

// Rate limiting middleware
app.use(rateLimiter);

// Gateway Health / Status endpoint
app.get("/api/v1/gateway/health", (req, res) => {
  const servers = backendRegistry.getAllServers();
  const healthyCount = backendRegistry.getHealthyServers().length;

  res.status(200).json({
    status: "healthy",
    gateway: "Load-Balancer-Demo Gateway",
    algorithm: config.algorithm,
    totalBackends: servers.length,
    healthyBackends: healthyCount,
    servers: servers.map((s) => ({
      id: s.id,
      url: s.url,
      healthy: s.healthy,
      state: s.state,
      activeConnections: s.activeConnections,
      responseTime: s.responseTime,
    })),
  });
});

// Preserve exact chatbot API contract: POST /api/v1/tutor/chat and all /api/v1/* routes using Express 5 wildcard syntax
app.all("/api/v1/*path", proxyHandler);

// Fallback for root / health
app.get("/", (req, res) => {
  res.status(200).json({
    message: "Distributed Load Balancer Gateway for Vercel Chatbot Backends",
    healthEndpoint: "/api/v1/gateway/health",
  });
});

// Start proactive health checks
healthChecker.start();

const server = app.listen(config.port, () => {
  console.log(`[LoadBalancer] Gateway running on port ${config.port} using algorithm: ${config.algorithm}`);
});

// Graceful shutdown
function gracefulShutdown() {
  console.log("[LoadBalancer] Shutdown signal received. Draining connections...");
  healthChecker.stop();
  server.close(() => {
    console.log("[LoadBalancer] Gateway closed successfully.");
    process.exit(0);
  });

  setTimeout(() => {
    console.error("[LoadBalancer] Force closing remaining connections.");
    process.exit(1);
  }, 10000);
}

process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);

export default app;
