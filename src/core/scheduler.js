import { backendRegistry } from "./backendRegistry.js";

class Scheduler {
  constructor() {
    this.currentIndex = 0;
  }

  selectServer(algorithm = "round-robin") {
    const healthyServers = backendRegistry.getHealthyServers();

    if (healthyServers.length === 0) {
      return null;
    }

    switch (algorithm.toLowerCase()) {
      case "random":
        return this.selectRandom(healthyServers);
      case "least-connections":
        return this.selectLeastConnections(healthyServers);
      case "round-robin":
      default:
        return this.selectRoundRobin(healthyServers);
    }
  }

  selectRoundRobin(healthyServers) {
    this.currentIndex = this.currentIndex % healthyServers.length;
    const server = healthyServers[this.currentIndex];
    this.currentIndex = (this.currentIndex + 1) % healthyServers.length;
    return server;
  }

  selectRandom(healthyServers) {
    const randomIndex = Math.floor(Math.random() * healthyServers.length);
    return healthyServers[randomIndex];
  }

  selectLeastConnections(healthyServers) {
    return healthyServers.reduce((minServer, currentServer) => {
      return currentServer.activeConnections < minServer.activeConnections
        ? currentServer
        : minServer;
    }, healthyServers[0]);
  }
}

export const scheduler = new Scheduler();
