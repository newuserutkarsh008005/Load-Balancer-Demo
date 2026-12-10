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
    this.timer = setInterval(() => {
      void this.checkAll().catch(() => {});
    }, config.healthCheck.interval);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async probeServer(server) {
    if (!config.backendSharedSecret) {
      throw new Error("BACKEND_SHARED_SECRET is required");
    }

    const ownerToken = await backendRegistry.acquireProbeLease(server.id);
    if (!ownerToken) return { server, healthy: false, skipped: true };

    const startedAt = Date.now();
    try {
      const response = await axios.get(server.healthCheckUrl, {
        timeout: config.healthCheck.timeout,
        maxRedirects: 0,
        headers: { "X-Internal-Service-Auth": config.backendSharedSecret },
      });
      const responseTime = Date.now() - startedAt;
      const healthy = response.status >= 200 && response.status < 300;
      await backendRegistry.updateSharedServerHealth(server.id, healthy, responseTime, ownerToken);
      return { server, healthy };
    } catch (error) {
      const responseTime = Date.now() - startedAt;
      await backendRegistry.updateSharedServerHealth(server.id, false, responseTime, ownerToken);
      return { server, healthy: false };
    } finally {
      await backendRegistry.releaseProbeLease(server.id, ownerToken);
    }
  }

  async probeOne() {
    const servers = await backendRegistry.getSharedServers();
    if (servers.length === 0) return null;
    const candidates = servers.filter((server) => !server.healthy);
    if (candidates.length === 0) return null;
    const candidate = candidates[Math.floor(Math.random() * candidates.length)];
    return this.probeServer(candidate);
  }

  async checkAll() {
    if (this.isChecking) return;
    this.isChecking = true;
    try {
      const servers = backendRegistry.getAllServers();
      await Promise.all(servers.map((server) => this.probeServer(server)));
    } finally {
      this.isChecking = false;
    }
  }
}

export const healthChecker = new HealthChecker();
