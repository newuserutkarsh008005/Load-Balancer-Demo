import axios from "axios";
import { config } from "../config/index.js";
import { backendRegistry } from "../core/backendRegistry.js";
import { scheduler } from "../core/scheduler.js";

// Non-idempotent methods that should NOT be automatically retried
const NON_IDEMPOTENT_METHODS = ["POST", "PUT", "PATCH", "DELETE"];

export async function proxyHandler(req, res) {
  const method = req.method.toUpperCase();
  const targetPath = req.originalUrl || req.url;

  // Select backend using configured algorithm
  const server = scheduler.selectServer(config.algorithm);

  if (!server) {
    return res.status(503).json({
      error: "Service Unavailable",
      message: "No healthy backend servers available",
    });
  }

  const upstreamUrl = `${server.url}${targetPath}`;
  backendRegistry.incrementConnections(server.id);

  try {
    // Prepare headers, injecting internal shared secret auth
    const outgoingHeaders = {
      ...req.headers,
      "X-Internal-Service-Auth": config.backendSharedSecret,
    };
    delete outgoingHeaders.host; // prevent Host header injection

    const response = await axios({
      method: req.method,
      url: upstreamUrl,
      headers: outgoingHeaders,
      params: req.query,
      data: req.body,
      responseType: "stream", // Support streaming responses (SSE / chunks)
      timeout: 30000, // 30s upstream timeout
      validateStatus: () => true, // capture all HTTP status codes without throwing
    });

    // Forward response status and headers
    res.status(response.status);
    for (const [key, value] of Object.entries(response.headers)) {
      // Strip hop-by-hop headers
      if (!["connection", "keep-alive", "transfer-encoding", "te", "trailer"].includes(key.toLowerCase())) {
        res.setHeader(key, value);
      }
    }

    // Pipe upstream response stream directly to client response
    response.data.pipe(res);
  } catch (err) {
    // Reactive failure detection
    if (
      err.code === "ECONNREFUSED" ||
      err.code === "ECONNABORTED" ||
      err.code === "ETIMEDOUT" ||
      !err.response
    ) {
      console.warn(`[ProxyHandler] Backend ${server.id} (${server.url}) connection failure: ${err.message}`);
      backendRegistry.updateServerHealth(server.id, false);
    }

    // Check idempotency for safe retry / failover
    if (NON_IDEMPOTENT_METHODS.includes(method)) {
      // Non-idempotent (e.g. POST /api/v1/tutor/chat): do NOT blindly retry to prevent duplicates
      return res.status(502).json({
        error: "Bad Gateway",
        message: "Upstream backend error on non-idempotent request; request not retried.",
        serverId: server.id,
      });
    }

    // For idempotent requests (GET, etc.), try one failover server if available
    const failoverServer = scheduler.selectServer(config.algorithm);
    if (failoverServer && failoverServer.id !== server.id) {
      try {
        const failoverUrl = `${failoverServer.url}${targetPath}`;
        const outgoingHeaders = {
          ...req.headers,
          "X-Internal-Service-Auth": config.backendSharedSecret,
        };
        delete outgoingHeaders.host;

        const retryResponse = await axios({
          method: req.method,
          url: failoverUrl,
          headers: outgoingHeaders,
          params: req.query,
          data: req.body,
          responseType: "stream",
          timeout: 30000,
          validateStatus: () => true,
        });

        res.status(retryResponse.status);
        for (const [key, value] of Object.entries(retryResponse.headers)) {
          if (!["connection", "keep-alive", "transfer-encoding"].includes(key.toLowerCase())) {
            res.setHeader(key, value);
          }
        }
        retryResponse.data.pipe(res);
        return;
      } catch (retryErr) {
        console.warn(`[ProxyHandler] Failover server also failed: ${retryErr.message}`);
      }
    }

    return res.status(502).json({
      error: "Bad Gateway",
      message: "Failed to reach upstream backend server",
      serverId: server.id,
    });
  } finally {
    backendRegistry.decrementConnections(server.id);
  }
}
