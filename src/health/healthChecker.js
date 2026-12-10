import axios from "axios";
import { config } from "../config/index.js";
import { backendRegistry } from "../core/backendRegistry.js";

class HealthChecker {
  constructor() {
    this.timer = null;
    this.isChecking = false;
  }

  start() {
    if (this.timer) return;
    console.log(`[HealthChecker] Starting proactive health checks every ${config.healthCheck.interval}ms (path: ${config.healthCheck.path})`);

    this.timer = setInterval(async () => {
      await this.checkAll();
    }, config.healthCheck.interval);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async checkAll() {
    if (this.isChecking) return;
    this.isChecking = true;

    const servers = backendRegistry.getAllServers();

    await Promise.all(
      servers.map(async (server) => {
        const start = Date.now();
        try {
          const response = await axios.get(server.healthCheckUrl, {
            timeout: config.healthCheck.timeout,
            headers: {
              "X-Internal-Service-Auth": config.backendSharedSecret,
            },
          });

          const duration = Date.now() - start;
          const isHealthy = response.status >= 200 && response.status < 300;
          backendRegistry.updateServerHealth(server.id, isHealthy, duration);
        } catch (err) {
          const duration = Date.now() - start;
          // Do NOT log the shared secret; just note the health check failure
          const logMessage = process.env.NODE_ENV !== "production"
            ? `[HealthChecker] Server ${server.id} health check failure: ${err.message}`
            : "[HealthChecker] Health check failure";
          console.warn(logMessage);
          backendRegistry.updateServerHealth(server.id, false, duration);
        }
      })
    );

    this.isChecking = false;
  }
}

export const healthChecker = new HealthChecker();
