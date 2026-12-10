import axios from "axios";
import { waitUntil } from "@vercel/functions";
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

  async probeServer(server, reservedOwnerToken = null, reservedStartedAt = 0, expectedHealthVersion = null) {
    if (!config.backendSharedSecret) {
      throw new Error("BACKEND_SHARED_SECRET is required");
    }

    let probeStartedAt = reservedStartedAt;
    let expectedVersion = expectedHealthVersion;
    if (!reservedOwnerToken) {
      const currentState = (await backendRegistry.getSharedServers()).find((state) => state.id === server.id);
      probeStartedAt = Date.now();
      expectedVersion = Number(currentState?.health?.version || 0);
    }
    const ownerToken = reservedOwnerToken || await backendRegistry.acquireProbeLease(server.id);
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
      await backendRegistry.updateSharedServerHealth(server.id, healthy, responseTime, ownerToken, probeStartedAt, expectedVersion || 0);
      return { server, healthy };
    } catch (error) {
      const responseTime = Date.now() - startedAt;
      await backendRegistry.updateSharedServerHealth(server.id, false, responseTime, ownerToken, probeStartedAt, expectedVersion || 0);
      return { server, healthy: false };
    } finally {
      await backendRegistry.releaseProbeLease(server.id, ownerToken);
    }
  }

  async probeOne() {
    const reservation = await backendRegistry.reserveNextDiscoveryProbe();
    if (!reservation) return null;
    return this.probeServer(reservation.server, reservation.ownerToken, reservation.probeStartedAt, reservation.expectedHealthVersion);
  }

  triggerDiscovery() {
    const probe = this.probeOne().catch(() => {});
    if (process.env.VERCEL === "1") {
      waitUntil(probe);
    }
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
