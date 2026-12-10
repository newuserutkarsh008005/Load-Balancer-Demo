import { config } from "../config/index.js";
import { redisState } from "../state/redis.js";

/**
 * Circuit breaker states for a backend.
 */
export const CircuitState = {
  CLOSED: "CLOSED",      // Normal operation, traffic allowed
  OPEN: "OPEN",          // Circuit open, traffic blocked, probing in cooldown
  HALF_OPEN: "HALF_OPEN" // Recovery mode, limited probes allowed
};

export const ProbeStatus = {
  SUCCESS: "SUCCESS",
  FAILURE: "FAILURE",
  TIMEOUT: "TIMEOUT",
  SKIPPED: "SKIPPED"
};

/**
 * Validation result for backend URL validation.
 */
export const URLValidationResult = {
  VALID: "VALID",
  INVALID_PROTOCOL: "INVALID_PROTOCOL",
  INVALID_URL: "INVALID_URL",
  CREDENTIALS_IN_URL: "CREDENTIALS_IN_URL",
  SSRF_RISK: "SSRF_RISK"
};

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
      circuitState: CircuitState.CLOSED,
      circuitOpenTime: null,
      consecutiveHealthCheckFailures: 0,
      consecutiveHealthCheckSuccesses: 0,
    }));

    this.validateUrls();
  }

  validateUrls() {
    for (const server of this.servers) {
      const result = this.validateURL(server.url);
      if (result !== URLValidationResult.VALID) {
        console.error(`[BackendRegistry] ERROR: Invalid backend URL configured for Server ${server.id}: ${result} - "${server.url}"`);
      }
    }
    console.log(`[BackendRegistry] Initialized with ${this.servers.length} backend targets.`);
  }

  /**
   * Validate a backend URL for security.
   * Checks protocol, credentials, and SSRF risk.
   * Returns one of URLValidationResult values.
   */
  validateURL(url) {
    try {
      const parsed = new URL(url);

      // Check for credentials in URL (username/password)
      if (parsed.username || parsed.password) {
        return URLValidationResult.CREDENTIALS_IN_URL;
      }

      // Check protocol - only allow https in production, http in development
      const isProduction = process.env.NODE_ENV === "production";
      if (isProduction && parsed.protocol !== "https:") {
        return URLValidationResult.INVALID_PROTOCOL;
      }
      if (!isProduction && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return URLValidationResult.INVALID_PROTOCOL;
      }

      // SSRF risk check: reject localhost, private IPs, and reserved ranges
      // These are common SSRF targets and should not be reachable from a gateway
      const hostname = parsed.hostname.toLowerCase();

      // Check for localhost variants (blocked in production only)
      if (isProduction && (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "0.0.0.0" || hostname === "::1" || hostname === "[::1]")) {
        return URLValidationResult.SSRF_RISK;
      }

      // In non-production, allow all local/private IPs for testing
      if (!isProduction) {
        return URLValidationResult.VALID;
      }

      // Check IPv6 loopback and IPv4-mapped IPv6 loopback
      if (hostname.startsWith("[::1]") || hostname === "::1" || hostname === "0:0:0:0:0:0:0:1") {
        return URLValidationResult.SSRF_RISK;
      }

      // Check private IPv4 ranges
      // 10.0.0.0/8
      if (hostname.startsWith("10.")) {
        return URLValidationResult.SSRF_RISK;
      }
      // 172.16.0.0/12 (172.16.0.0 - 172.31.255.255)
      if (hostname.startsWith("172.")) {
        const parts = hostname.split(".");
        if (parts.length >= 2) {
          const secondOctet = parseInt(parts[1], 10);
          if (!isNaN(secondOctet) && secondOctet >= 16 && secondOctet <= 31) {
            return URLValidationResult.SSRF_RISK;
          }
        }
      }
      // 192.168.0.0/16
      if (hostname.startsWith("192.168.")) {
        return URLValidationResult.SSRF_RISK;
      }
      // 169.254.0.0/16 (link-local / metadata service)
      if (hostname.startsWith("169.254.")) {
        return URLValidationResult.SSRF_RISK;
      }

      // Check IPv6 mapped IPv4 localhost (::ffff:127.0.0.1 -> [::ffff:7f00:1])
      if (hostname.includes("ffff:7f00") || hostname.includes("ffff:127")) {
        return URLValidationResult.SSRF_RISK;
      }

      // Check private IPv6 ranges (fc00::/7 - unique local addresses, fe80::/10 - link-local)
      if (hostname.startsWith("[fc") || hostname.startsWith("[fd") || hostname.startsWith("fc") || hostname.startsWith("fd")) {
        return URLValidationResult.SSRF_RISK;
      }
      if (hostname.startsWith("[fe8") || hostname.startsWith("[fe9") || hostname.startsWith("[fea") || hostname.startsWith("[feb")) {
        return URLValidationResult.SSRF_RISK;
      }

      return URLValidationResult.VALID;
    } catch (err) {
      return URLValidationResult.INVALID_URL;
    }
  }

  getAllServers() {
    return this.servers;
  }

  getHealthyServers() {
    return this.servers.filter((s) => s.healthy && s.circuitState !== CircuitState.OPEN);
  }

  async getSharedServers() {
    const sharedStates = await redisState.getBackendStates(
      this.servers.map((server) => server.id),
      { healthTtlMs: config.healthCheck.freshnessTtlMs }
    );
    const statesById = new Map(sharedStates.map((state) => [state.id, state]));

    return this.servers.map((server) => {
      const shared = statesById.get(server.id);
      const circuitState = shared?.circuit?.state || "UNKNOWN";
      const healthy = Boolean(shared?.healthy && circuitState === CircuitState.CLOSED);
      return {
        ...server,
        healthy,
        health: shared?.health || null,
        state: healthy ? "HEALTHY" : (shared?.health?.healthy === false ? "UNHEALTHY" : "UNKNOWN"),
        circuitState,
        circuitOpenTime: shared?.circuit?.openedAt || null,
        circuitOpenUntil: shared?.circuit?.openUntil || 0,
        responseTime: shared?.health?.responseTime ?? null,
        lastCheckTime: shared?.health?.checkedAt ?? null,
        activeConnections: 0,
      };
    });
  }

  async getSharedHealthyServers() {
    const servers = await this.getSharedServers();
    return servers.filter((server) => server.healthy);
  }

  async updateSharedServerHealth(id, isHealthy, responseTime = null, ownerToken = "", probeStartedAt = 0, expectedHealthVersion = 0) {
    return redisState.recordBackendOutcome(id, isHealthy, {
      responseTime,
      failureThreshold: config.healthCheck.failureThreshold,
      recoveryThreshold: config.healthCheck.recoveryThreshold,
      cooldownMs: config.healthCheck.circuitCooldownMs,
      healthTtlMs: config.healthCheck.freshnessTtlMs,
      circuitTtlMs: config.healthCheck.circuitTtlMs,
      ownerToken,
      probeStartedAt,
      expectedHealthVersion,
    });
  }

  async acquireProbeLease(id) {
    return redisState.acquireProbeLease(id, {
      leaseTtlMs: config.healthCheck.probeLeaseMs,
      circuitTtlMs: config.healthCheck.circuitTtlMs,
    });
  }

  async reserveNextDiscoveryProbe() {
    const reservation = await redisState.reserveNextDiscoveryProbe(
      this.servers.map((server) => server.id),
      {
        leaseTtlMs: config.healthCheck.probeLeaseMs,
        cooldownTtlMs: config.healthCheck.probeBackendCooldownMs,
        globalCooldownTtlMs: config.healthCheck.probeDiscoveryCooldownMs,
        circuitTtlMs: config.healthCheck.circuitTtlMs,
        healthTtlMs: config.healthCheck.freshnessTtlMs,
      }
    );
    if (!reservation) return null;
    const server = this.getServerById(reservation.id);
    return server ? {
      server,
      ownerToken: reservation.ownerToken,
      probeStartedAt: reservation.probeStartedAt,
      expectedHealthVersion: reservation.expectedHealthVersion,
    } : null;
  }

  async releaseProbeLease(id, ownerToken) {
    return redisState.releaseProbeLease(id, ownerToken);
  }

  getServerById(id) {
    return this.servers.find((s) => s.id === id);
  }

  /**
   * Update server health based on a health check result.
   * Updates both health status and circuit breaker state.
   */
  updateServerHealth(id, isHealthy, responseTime = null, source = "healthCheck") {
    const server = this.getServerById(id);
    if (!server) return;

    server.lastCheckTime = Date.now();
    server.responseTime = responseTime;

    if (isHealthy) {
      server.consecutiveHealthCheckSuccesses += 1;
      server.consecutiveHealthCheckFailures = 0;

      // Circuit breaker logic for recovery
      if (server.circuitState === CircuitState.HALF_OPEN) {
        if (server.consecutiveHealthCheckSuccesses >= config.healthCheck.recoveryThreshold) {
          server.circuitState = CircuitState.CLOSED;
          server.circuitOpenTime = null;
          server.consecutiveHealthCheckSuccesses = 0;
          console.warn(`[BackendRegistry] Circuit restored to CLOSED for server ${id}`);
        }
      } else if (server.circuitState === CircuitState.OPEN) {
        // Should not normally happen, but reset if circuit was somehow open
        server.circuitState = CircuitState.CLOSED;
        server.circuitOpenTime = null;
        server.consecutiveHealthCheckSuccesses = 0;
      }

      // Regular health success - mark healthy if above threshold
      if (server.consecutiveHealthCheckSuccesses >= config.healthCheck.recoveryThreshold) {
        server.healthy = true;
        server.state = "HEALTHY";
        server.consecutiveFailures = 0;
        server.consecutiveSuccesses = 0;
      }
    } else {
      server.consecutiveHealthCheckFailures += 1;
      server.consecutiveHealthCheckSuccesses = 0;
      server.consecutiveFailures += 1;
      server.consecutiveSuccesses = 0;

      // Circuit breaker: open after consecutiveFailureThreshold
      if (server.consecutiveFailures >= config.healthCheck.failureThreshold) {
        server.circuitState = CircuitState.OPEN;
        server.circuitOpenTime = Date.now();
        server.consecutiveHealthCheckFailures += 1; // also count for half-open cooldown
        console.warn(`[BackendRegistry] Circuit OPENED for server ${id} after ${server.consecutiveFailures} failures`);
      }

      // Mark unhealthy after enough health check failures
      if (server.consecutiveHealthCheckFailures >= config.healthCheck.failureThreshold) {
        server.healthy = false;
        server.state = "UNHEALTHY";
      }
    }

    void this.updateSharedServerHealth(id, isHealthy, responseTime).catch(() => {});
  }

  /**
   * Set server health directly (for test control and initial setup).
   * Does not update circuit breaker state - use updateServerHealth for that.
   */
  setServerHealth(id, healthy) {
    const server = this.getServerById(id);
    if (!server) return;

    server.healthy = healthy;
    server.state = healthy ? "HEALTHY" : "UNHEALTHY";
    if (healthy) {
      server.consecutiveFailures = 0;
      server.consecutiveSuccesses = 0;
    } else {
      server.consecutiveFailures += 1;
      server.consecutiveSuccesses = 0;
    }
    void this.updateSharedServerHealth(id, healthy, null).catch(() => {});
  }

  /**
   * Transition circuit to HALF_OPEN during cooldown period.
   * Called after the cooldown timeout expires.
   */
  transitionToHalfOpen(id) {
    const server = this.getServerById(id);
    if (!server) return;

    server.circuitState = CircuitState.HALF_OPEN;
    server.circuitOpenTime = Date.now();
    server.consecutiveHealthCheckSuccesses = 0;
    server.consecutiveHealthCheckFailures = 0;
    console.warn(`[BackendRegistry] Circuit transitioning to HALF_OPEN for server ${id}`);
  }

  /**
   * Record a health check result for circuit breaker purposes.
   * Should be called after each health check probe.
   */
  recordProbeResult(id, status, responseTime = null) {
    const server = this.getServerById(id);
    if (!server) return;

    switch (status) {
      case ProbeStatus.SUCCESS:
        server.consecutiveHealthCheckSuccesses += 1;
        server.consecutiveHealthCheckFailures = 0;
        break;
      case ProbeStatus.FAILURE:
        server.consecutiveHealthCheckFailures += 1;
        server.consecutiveHealthCheckSuccesses = 0;
        break;
      case ProbeStatus.TIMEOUT:
        server.consecutiveHealthCheckFailures += 1;
        server.consecutiveHealthCheckSuccesses = 0;
        break;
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
