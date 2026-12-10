import axios from "axios";
import { config } from "../config/index.js";
import { backendRegistry } from "../core/backendRegistry.js";
import { scheduler } from "../core/scheduler.js";
import { healthChecker } from "../health/healthChecker.js";

const NON_IDEMPOTENT_METHODS = ["POST", "PUT", "PATCH", "DELETE"];
const HOP_BY_HOP_HEADERS = [
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
  "proxy-authenticate",
];

const INTERNAL_AUTH_HEADER = "x-internal-service-auth";

// Allowed path segments - prevent path traversal outside /api/v1/*
// Rejects: .., %2e%2e, encoded traversal, and any path not starting cleanly under /api/v1/
const ALLOWED_PATH_PATTERN = /^\/api\/v1\/[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/;

/**
 * Check for path traversal attempts in the raw URL path.
 * Must be called with the original unnormalized URL from req.originalUrl or req.url
 * before Express normalizes it.
 */
function hasPathTraversal(rawUrl) {
  // Extract path portion (strip query string)
  const path = rawUrl.split('?')[0];

  // Check for directory traversal patterns
  // - Plain .. segments
  // - URL-encoded .. (%2e%2e, %2E%2E, etc.)
  // - Double-encoded variants
  // - Mixed encoding
  const traversalPatterns = [
    /\.\./,                          // plain ..
    /%2e%2e/i,                       // URL-encoded ..
    /%252e%252e/i,                   // double-encoded ..
    /%2e%2f/i,                       // URL-encoded ../
    /%2f%2e%2e/i,                    // URL-encoded /..
    /\.\.%2f/i,                      // mixed
    /%2e%2e%2f/i,                    // encoded ../
  ];

  for (const pattern of traversalPatterns) {
    if (pattern.test(path)) {
      return true;
    }
  }

  return false;
}

/**
 * Build sanitized outgoing headers for upstream request.
 * Strips hop-by-hop headers, injects internal authentication secret,
 * and appends standard client IP proxy metadata.
 */
function buildOutgoingHeaders(req) {
  const outgoingHeaders = { ...req.headers };

  for (const h of HOP_BY_HOP_HEADERS) {
    delete outgoingHeaders[h];
  }

  if (!config.backendSharedSecret) {
    throw new Error("BACKEND_SHARED_SECRET is required");
  }

  // Never trust the client value; inject the gateway's server-side secret.
  delete outgoingHeaders[INTERNAL_AUTH_HEADER];
  outgoingHeaders["x-internal-service-auth"] = config.backendSharedSecret;

  // Forward client IP headers
  const clientIp = req.ip || req.socket?.remoteAddress || "127.0.0.1";
  if (req.headers["x-forwarded-for"]) {
    outgoingHeaders["x-forwarded-for"] = `${req.headers["x-forwarded-for"]}, ${clientIp}`;
  } else {
    outgoingHeaders["x-forwarded-for"] = clientIp;
  }
  outgoingHeaders["x-real-ip"] = req.headers["x-real-ip"] || clientIp;

  return outgoingHeaders;
}

/**
 * Serialize request body if needed and synchronize Content-Length.
 * Enforces request size limits from config.
 */
function prepareRequestData(req, outgoingHeaders) {
  let requestData = req.body;

  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    requestData = JSON.stringify(req.body);
    outgoingHeaders["content-length"] = Buffer.byteLength(requestData);
  } else if (Buffer.isBuffer(req.body)) {
    outgoingHeaders["content-length"] = req.body.length;
  } else if (typeof req.body === "string") {
    outgoingHeaders["content-length"] = Buffer.byteLength(req.body);
  }

  // Enforce JSON body size limit - reject oversized requests before forwarding
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    const strBody = JSON.stringify(req.body);
    // Use test limit if available (for testing larger bodies)
    const maxSize = (config.nodeEnv !== "production" && config.limits?.jsonBodyTest)
      ? config.limits.jsonBodyTest
      : (config.limits?.jsonBody || "1mb");
    const maxBytes = maxSize === "1mb" ? 1024 * 1024 : maxSize === "10mb" ? 10 * 1024 * 1024 : parseInt(maxSize) * 1024 * 1024;
    if (strBody.length > maxBytes) {
      throw new Error(`Request body exceeds size limit of ${maxSize}`);
    }
  }

  return requestData;
}

/**
 * Forward upstream response headers to client while stripping hop-by-hop
 * and internal auth headers.
 */
function forwardResponseHeaders(res, responseHeaders) {
  for (const [key, value] of Object.entries(responseHeaders)) {
    const lowerKey = key.toLowerCase();
    if (
      ![
        "connection",
        "keep-alive",
        "transfer-encoding",
        "te",
        "trailer",
        "upgrade",
        "x-internal-service-auth",
      ].includes(lowerKey)
    ) {
      res.setHeader(key, value);
    }
  }
}

export async function proxyHandler(req, res) {
  const method = req.method.toUpperCase();
  const requestStartedAt = Date.now();
  const fullUrl = req.originalUrl || req.url;
  // Extract path portion only (strip query string) for validation
  const targetPath = fullUrl.split('?')[0];

  // Check for path traversal attempts in the raw URL (before Express normalization)
  if (hasPathTraversal(fullUrl)) {
    return res.status(400).json({
      error: "Bad Request",
      message: "Invalid request path: path traversal detected",
    });
  }

  // Validate path against allowed pattern
  if (!ALLOWED_PATH_PATTERN.test(targetPath)) {
    return res.status(400).json({
      error: "Bad Request",
      message: "Invalid request path",
    });
  }

  if (!config.backendSharedSecret) {
    return res.status(503).json({
      error: "Service Unavailable",
      message: "Gateway authentication is not configured.",
    });
  }

  let server;
  try {
    server = await scheduler.selectSharedServer(config.algorithm);
    if (!server) {
      const probe = await healthChecker.probeOne();
      if (probe?.healthy) server = await scheduler.selectSharedServer(config.algorithm);
    } else if (server._discoveryNeeded) {
      healthChecker.triggerDiscovery();
    }
  } catch {
    return res.status(503).json({
      error: "Service Unavailable",
      message: "Gateway coordination is temporarily unavailable.",
    });
  }

  if (!server) {
    return res.status(503).json({
      error: "Service Unavailable",
      message: "No healthy backend servers available",
    });
  }

  backendRegistry.incrementConnections(server.id);
  let serverReleased = false;
  const releaseServerConnection = () => {
    if (!serverReleased) {
      serverReleased = true;
      backendRegistry.decrementConnections(server.id);
    }
  };

  const abortController = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) {
      abortController.abort();
      releaseServerConnection();
    }
  };
  res.on("close", onClientClose);

  try {
    // Preserve full URL with query string for upstream forwarding
    const fullUrl = req.originalUrl || req.url;
    const upstreamUrl = `${server.url}${fullUrl}`;
    const outgoingHeaders = buildOutgoingHeaders(req);
    const requestData = prepareRequestData(req, outgoingHeaders);

    const response = await axios({
      method: req.method,
      url: upstreamUrl,
      headers: outgoingHeaders,
      data: requestData,
      responseType: "stream",
      maxRedirects: 0,
      timeout: config.timeouts?.overall || 30000,
      signal: abortController.signal,
      validateStatus: () => true,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    });

    try {
      await backendRegistry.updateSharedServerHealth(server.id, response.status < 500, Date.now() - requestStartedAt);
    } catch {
      // The selected upstream response may complete even if Redis fails mid-request.
    }

    res.status(response.status);
    forwardResponseHeaders(res, response.headers);

    response.data.pipe(res);

    await new Promise((resolve) => {
      const finishHandler = () => {
        releaseServerConnection();
        resolve();
      };
      res.once("finish", finishHandler);
      res.once("close", finishHandler);
      if (typeof response.data.once === "function") {
        response.data.once("error", finishHandler);
      }
    });
  } catch (err) {
    releaseServerConnection();

    if (abortController.signal.aborted) {
      // Client disconnected prematurely, nothing further to send
      return;
    }

    const isTimeout =
      (err.code === "ECONNABORTED" && err.message?.includes("timeout")) ||
      err.code === "ETIMEDOUT";
    const isConnRefused =
      err.code === "ECONNREFUSED" ||
      err.code === "ENOTFOUND" ||
      err.code === "ENETUNREACH";

    if (isConnRefused || isTimeout || !err.response) {
      // Do NOT log server URLs or auth secrets in production
      const logMessage = process.env.NODE_ENV !== "production"
        ? `[ProxyHandler] Backend ${server.id} failure: ${err.message}`
        : "[ProxyHandler] Backend failure";
      console.warn(logMessage);
      try {
        await backendRegistry.updateSharedServerHealth(server.id, false, Date.now() - requestStartedAt);
      } catch {
        // Do not retry from process-local state when shared coordination is unavailable.
      }
    }

    if (NON_IDEMPOTENT_METHODS.includes(method)) {
      if (!res.writableEnded) {
        const statusCode = isTimeout ? 504 : 502;
        const errorTitle = isTimeout ? "Gateway Timeout" : "Bad Gateway";
        return res.status(statusCode).json({
          error: errorTitle,
          message: `Upstream backend error on non-idempotent request; request not retried. (${err.message})`,
          serverId: server.id,
        });
      }
      return;
    }

    // Failover for idempotent requests
    let failoverServer = null;
    try {
      failoverServer = await scheduler.selectSharedServer(config.algorithm);
    } catch {
      failoverServer = null;
    }
    if (failoverServer && failoverServer.id !== server.id) {
      backendRegistry.incrementConnections(failoverServer.id);
      let failoverReleased = false;
      const releaseFailover = () => {
        if (!failoverReleased) {
          failoverReleased = true;
          backendRegistry.decrementConnections(failoverServer.id);
        }
      };

      const failoverAbort = new AbortController();
      const onFailoverClose = () => {
        if (!res.writableEnded) {
          failoverAbort.abort();
          releaseFailover();
        }
      };
      res.on("close", onFailoverClose);

      try {
        console.warn(`[ProxyHandler] Attempting failover to server ${failoverServer.id}`);
        const failoverUrl = `${failoverServer.url}${fullUrl}`;
        const outgoingHeaders = buildOutgoingHeaders(req);
        const requestData = prepareRequestData(req, outgoingHeaders);

        const retryResponse = await axios({
          method: req.method,
          url: failoverUrl,
          headers: outgoingHeaders,
          data: requestData,
          responseType: "stream",
          maxRedirects: 0,
          timeout: config.timeouts?.overall || 30000,
          signal: failoverAbort.signal,
          validateStatus: () => true,
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
        });

        res.status(retryResponse.status);
        forwardResponseHeaders(res, retryResponse.headers);

        retryResponse.data.pipe(res);

        await new Promise((resolve) => {
          const finishHandler = () => {
            releaseFailover();
            resolve();
          };
          res.once("finish", finishHandler);
          res.once("close", finishHandler);
          if (typeof retryResponse.data.once === "function") {
            retryResponse.data.once("error", finishHandler);
          }
        });
        return;
      } catch (retryErr) {
        releaseFailover();
        console.warn(
          `[ProxyHandler] Failover server ${failoverServer.id} also failed: ${retryErr.message}`
        );
        const isRetryTimeout =
          (retryErr.code === "ECONNABORTED" &&
            retryErr.message?.includes("timeout")) ||
          retryErr.code === "ETIMEDOUT";
        const isRetryConnRefused =
          retryErr.code === "ECONNREFUSED" ||
          retryErr.code === "ENOTFOUND" ||
          retryErr.code === "ENETUNREACH";

        if (isRetryConnRefused || isRetryTimeout || !retryErr.response) {
          try {
            await backendRegistry.updateSharedServerHealth(failoverServer.id, false);
          } catch {
            // The request will return the existing gateway error below.
          }
        }
      } finally {
        res.off("close", onFailoverClose);
      }
    }

    if (!res.writableEnded) {
      const statusCode = isTimeout ? 504 : 502;
      const errorTitle = isTimeout ? "Gateway Timeout" : "Bad Gateway";
      return res.status(statusCode).json({
        error: errorTitle,
        message: "Failed to reach upstream backend server",
        serverId: server.id,
      });
    }
  } finally {
    res.off("close", onClientClose);
  }
}