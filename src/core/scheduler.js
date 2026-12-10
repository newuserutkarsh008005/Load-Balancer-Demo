import { backendRegistry } from "./backendRegistry.js";
import { redisState } from "../state/redis.js";

/**
 * Load balancing algorithm scheduler supporting:
 * - round-robin
 * - random
 * - shared random or round-robin selection for Vercel Functions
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
      case "round-robin":
      case "round_robin":
      case "roundrobin":
        return this.selectRoundRobin(healthyServers);
      default:
        console.warn(`[Scheduler] Unsupported algorithm "${algorithm}". Falling back to random.`);
        return this.selectRandom(healthyServers);
    }
  }

  async selectSharedServer(algorithm = "random") {
    const allServers = await backendRegistry.getSharedServers();
    const healthyServers = allServers.filter((server) => server.healthy);
    if (healthyServers.length === 0) return null;

    const normalizedAlgorithm = String(algorithm || "random").trim().toLowerCase();
    let selected;
    if (["round-robin", "round_robin", "roundrobin"].includes(normalizedAlgorithm)) {
      const index = await redisState.nextRoundRobinIndex("backends", healthyServers.length);
      selected = healthyServers[index];
    } else {
      if (!["random", ""].includes(normalizedAlgorithm)) {
        console.warn(`[Scheduler] Unsupported algorithm "${algorithm}". Falling back to random.`);
      }
      selected = this.selectRandom(healthyServers);
    }

    const now = Date.now();
    const discoveryNeeded = allServers.some((server) =>
      !server.health ||
      (server.circuitState === "OPEN" && now >= Number(server.circuitOpenUntil || 0))
    );
    return { ...selected, _discoveryNeeded: discoveryNeeded };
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

}

export const scheduler = new Scheduler();
