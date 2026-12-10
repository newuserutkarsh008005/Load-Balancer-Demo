import { config } from "../config/index.js";

class BackendRegistry {
  constructor() {
    this.servers = [];
    this.initialize();
  }

  initialize() {
    // Dynamically pull from process.env if available (allows runtime test override)
    const backendsConfig = config.backends.map((b) => {
      const envOverride = process.env[`BACKEND_${b.id}_URL`];
      return {
        id: b.id,
        url: envOverride || b.url,
      };
    });

    this.servers = backendsConfig.map((b) => ({
      id: b.id,
      url: b.url.replace(/\/$/, ""),
      healthCheckUrl: `${b.url.replace(/\/$/, "")}${config.healthCheck.path}`,
      healthy: true,
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      activeConnections: 0,
      lastCheckTime: null,
      responseTime: null,
      state: "HEALTHY",
    }));

    this.validateUrls();
  }

  validateUrls() {
    for (const server of this.servers) {
      try {
        const parsed = new URL(server.url);
        if (!["http:", "https:"].includes(parsed.protocol)) {
          throw new Error(`Invalid protocol: ${parsed.protocol}`);
        }
      } catch (err) {
        console.error(`[BackendRegistry] ERROR: Invalid backend URL configured for Server ${server.id}: "${server.url}" (${err.message})`);
      }
    }
    console.log(`[BackendRegistry] Initialized with ${this.servers.length} backend targets.`);
  }

  getAllServers() {
    return this.servers;
  }

  getHealthyServers() {
    return this.servers.filter((s) => s.healthy && s.state !== "DRAINING");
  }

  getServerById(id) {
    return this.servers.find((s) => s.id === id);
  }

  updateServerHealth(id, isHealthy, responseTime = null) {
    const server = this.getServerById(id);
    if (!server) return;

    server.lastCheckTime = Date.now();
    server.responseTime = responseTime;

    if (isHealthy) {
      server.consecutiveSuccesses += 1;
      server.consecutiveFailures = 0;
      if (server.consecutiveSuccesses >= config.healthCheck.recoveryThreshold) {
        server.healthy = true;
        server.state = "HEALTHY";
      }
    } else {
      server.consecutiveFailures += 1;
      server.consecutiveSuccesses = 0;
      if (server.consecutiveFailures >= config.healthCheck.failureThreshold) {
        server.healthy = false;
        server.state = "UNHEALTHY";
      }
    }
  }

  setServerHealth(id, healthy) {
    const server = this.getServerById(id);
    if (server) {
      server.healthy = healthy;
      server.state = healthy ? "HEALTHY" : "UNHEALTHY";
      if (healthy) {
        server.consecutiveFailures = 0;
      } else {
        server.consecutiveSuccesses = 0;
      }
    }
  }

  incrementConnections(id) {
    const server = this.getServerById(id);
    if (server) {
      server.activeConnections++;
    }
  }

  decrementConnections(id) {
    const server = this.getServerById(id);
    if (server) {
      server.activeConnections = Math.max(0, server.activeConnections - 1);
    }
  }

  resetConnections() {
    for (const server of this.servers) {
      server.activeConnections = 0;
    }
  }
}

export const backendRegistry = new BackendRegistry();
