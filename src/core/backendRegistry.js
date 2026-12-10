import { config } from "../config/index.js";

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
    this.healthCheckInterval = null;
    this.healthCheckTimeout = null;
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

  /**
   * Start periodic health checking for all backends.
   * Returns the interval ID for potential later clearing.
   */
  startHealthCheck() {
    // Clear any existing interval
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
    }

    const interval = config.healthCheck.interval || 30000;
    const timeout = config.healthCheck.timeout || 5000;
    const failureThreshold = config.healthCheck.failureThreshold || 3;
    const recoveryThreshold = config.healthCheck.recoveryThreshold || 2;

    // Store config values on the registry for use by health check handler
    this.healthCheckTimeout = timeout;
    this.healthCheckInterval = setInterval(() => this._runHealthCheckCycle(), interval);

    // Also set up periodic cleanup of expired rate limiter entries
    if (!this.rateLimiterCleanupInterval) {
      this.rateLimiterCleanupInterval = setInterval(() => {
        // Note: rateLimiter.cleanupExpiredEntries() is called per-request
        // This is just a backup cleanup if needed
      }, 60000); // every minute
    }

    console.log(`[BackendRegistry] Health check started: interval=${interval}ms, timeout=${timeout}ms, failureThreshold=${failureThreshold}, recoveryThreshold=${recoveryThreshold}`);
    return this.healthCheckInterval;
  }

  _runHealthCheckCycle() {
    const healthyServers = this.getHealthyServers();
    // Probe each server, but limit concurrent probes to avoid overwhelming
    const maxConcurrentProbes = config.healthCheck.maxConcurrentProbes || healthyServers.length;

    // Process servers in batches to avoid too many concurrent connections
    let probedCount = 0;

    const serversToProbe = healthyServers.slice(0, maxConcurrentProbes);

    for (const server of serversToProbe) {
      setImmediate(() => this._probeServerHealth(server));
      probedCount++;
      if (probedCount >= maxConcurrentProbes) break;
    }

    // Continue probing remaining servers on next cycle
    if (healthyServers.length > maxConcurrentProbes) {
      // Will be handled in next interval
    }
  }

  /**
   * Probe a single backend's health.
   */
  async _probeServerHealth(server) {
    try {
      const abortController = new AbortController();
      const timeoutId = setTimeout(() => {
        abortController.abort();
      }, this.healthCheckTimeout || 5000);

      const response = await fetch(server.healthCheckUrl, {
        method: "GET",
        headers: {
          "X-Internal-Service-auth": config.backendSharedSecret
        },
        signal: abortController.signal
      });

      clearTimeout(timeoutId);

      const isHealthy = response.ok;
      await this._handleHealthCheckResult(server, isHealthy, this.healthCheckTimeout || 5000);
    } catch (err) {
      let isHealthy = false;
      let errorName = "unknown";

      if (err.name === "AbortError" || err.code === "ETIMEDOUT") {
        isHealthy = false;
        errorName = "timeout";
      } else if (err.code === "ENOTFOUND" || err.code === "ECONNREFUSED") {
        isHealthy = false;
        errorName = "connection error";
      } else {
        isHealthy = false;
        errorName = err.message || "unknown";
      }

      await this._handleHealthCheckResult(server, isHealthy, this.healthCheckTimeout || 5000, errorName);
    }
  }

  /**
   * Handle the health check result and update server state.
   */
  async _handleHealthCheckResult(server, isHealthy, responseTimeMs, errorName = null) {
    // Record probe result for circuit breaker
    const status = isHealthy ? ProbeStatus.SUCCESS : ProbeStatus.FAILURE;
    this.recordProbeResult(server.id, status, responseTimeMs);

    // Update health status
    this.updateServerHealth(server.id, isHealthy, responseTimeMs, "healthCheck");

    console.info(`[HealthCheck] Server ${server.id}: ${isHealthy ? "HEALTHY" : "UNHEALTHY"} (circuit: ${server.circuitState})${errorName ? ` - ${errorName}` : ""}`);
  }

  /**
   * Stop the health check interval and clear resources.
   */
  stopHealthCheck() {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
    if (this.healthCheckTimeout) {
      clearTimeout(this.healthCheckTimeout);
      this.healthCheckTimeout = null;
    }
    console.log("[BackendRegistry] Health check stopped.");
  }
}

export const backendRegistry = new BackendRegistry();
