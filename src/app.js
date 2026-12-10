import express from "express";
import cors from "cors";
import { config } from "./config/index.js";
import { backendRegistry } from "./core/backendRegistry.js";
import { proxyHandler } from "./proxy/proxyHandler.js";
import { rateLimiter } from "./security/rateLimiter.js";

export function createApp(app = express()) {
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
  app.get("/api/v1/gateway/health", async (req, res) => {
    try {
      const servers = await backendRegistry.getSharedServers();
      const healthyCount = servers.filter((server) => server.healthy).length;

      res.status(200).json({
        status: healthyCount > 0 ? "healthy" : "degraded",
        gateway: "Load-Balancer-Demo Gateway",
        algorithm: config.algorithm,
        totalBackends: servers.length,
        healthyBackends: healthyCount,
        servers: servers.map((server) => ({
          id: server.id,
          url: server.url,
          healthy: server.healthy,
          state: server.state,
          activeConnections: server.activeConnections,
          responseTime: server.responseTime,
        })),
      });
    } catch {
      res.status(503).json({
        status: "degraded",
        gateway: "Load-Balancer-Demo Gateway",
        dependency: "shared-state",
        totalBackends: config.backends.length,
        healthyBackends: 0,
        servers: [],
      });
    }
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

  return app;
}

const app = createApp();

export default app;