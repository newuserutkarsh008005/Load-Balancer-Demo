import { backendRegistry } from "./backendRegistry.js";

/**
 * Load balancing algorithm scheduler supporting:
 * - round-robin
 * - random
 * - least-connections (with deterministic tie-breaking)
 */
class Scheduler {
  constructor() {
    this.currentIndex = 0;
  }

  /**
   * Resets scheduler state (useful for test isolation).
   */
  reset() {
    this.currentIndex = 0;
  }

  /**
   * Selects a healthy backend server using the specified algorithm.
   * Falls back to round-robin if an invalid algorithm name is passed.
   * Returns null if no healthy servers are available.
   *
   * @param {string} algorithm Name of algorithm to use
   * @returns {Object|null} Selected backend server object or null
   */
  selectServer(algorithm = "round-robin") {
    const healthyServers = backendRegistry.getHealthyServers();

    if (!healthyServers || healthyServers.length === 0) {
      return null;
    }

    const normalizedAlgorithm = (algorithm || "round-robin").toString().trim().toLowerCase();

    switch (normalizedAlgorithm) {
      case "random":
        return this.selectRandom(healthyServers);
      case "least-connections":
      case "least_connections":
      case "leastconnections":
        return this.selectLeastConnections(healthyServers);
      case "round-robin":
      case "round_robin":
      case "roundrobin":
        return this.selectRoundRobin(healthyServers);
      default:
        console.warn(`[Scheduler] Unknown algorithm "${algorithm}". Falling back to round-robin.`);
        return this.selectRoundRobin(healthyServers);
    }
  }

  /**
   * Round Robin Algorithm:
   * Sequentially rotates through healthy backends.
   * Dynamically handles healthy server list size changes via modulo arithmetic.
   */
  selectRoundRobin(healthyServers) {
    if (!healthyServers || healthyServers.length === 0) return null;

    // Ensure index stays within bounds even if pool size shrinks
    this.currentIndex = this.currentIndex % healthyServers.length;
    const server = healthyServers[this.currentIndex];
    this.currentIndex = (this.currentIndex + 1) % healthyServers.length;

    return server;
  }

  /**
   * Uniform Random Algorithm:
   * Uniformly distributes requests across healthy backends.
   */
  selectRandom(healthyServers) {
    if (!healthyServers || healthyServers.length === 0) return null;

    const randomIndex = Math.floor(Math.random() * healthyServers.length);
    return healthyServers[randomIndex];
  }

  /**
   * Least Connections Algorithm:
   * Selects backend with the lowest number of active connections.
   * Tie-Breaking Rule:
   * When multiple backends have identical lowest connection counts,
   * breaks ties deterministically by choosing the backend with the lowest ID (or lower index).
   */
  selectLeastConnections(healthyServers) {
    if (!healthyServers || healthyServers.length === 0) return null;

    return healthyServers.reduce((minServer, currentServer) => {
      if (currentServer.activeConnections < minServer.activeConnections) {
        return currentServer;
      }
      if (currentServer.activeConnections === minServer.activeConnections) {
        // Deterministic tie-breaking by ID (numeric or string)
        const currentId = Number(currentServer.id);
        const minId = Number(minServer.id);
        if (!isNaN(currentId) && !isNaN(minId)) {
          return currentId < minId ? currentServer : minServer;
        }
        return String(currentServer.id).localeCompare(String(minServer.id)) < 0 ? currentServer : minServer;
      }
      return minServer;
    }, healthyServers[0]);
  }
}

export const scheduler = new Scheduler();
