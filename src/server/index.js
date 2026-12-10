import { config } from "../config/index.js";
import { healthChecker } from "../health/healthChecker.js";
import app from "../app.js";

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
