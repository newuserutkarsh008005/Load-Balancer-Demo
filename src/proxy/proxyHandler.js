import axios from "axios";
import { config } from "../config/index.js";
import { backendRegistry } from "../core/backendRegistry.js";
import { scheduler } from "../core/scheduler.js";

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

export async function proxyHandler(req, res) {
  const method = req.method.toUpperCase();
  const targetPath = req.originalUrl || req.url;

  const server = scheduler.selectServer(config.algorithm);

  if (!server) {
    return res.status(503).json({
      error: "Service Unavailable",
      message: "No healthy backend servers available",
    });
  }

  backendRegistry.incrementConnections(server.id);

  try {
    const upstreamUrl = `${server.url}${targetPath}`;
    const outgoingHeaders = {
      ...req.headers,
      "X-Internal-Service-Auth": config.backendSharedSecret,
    };
    for (const h of HOP_BY_HOP_HEADERS) {
      delete outgoingHeaders[h];
    }

    let requestData = req.body;
    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
      requestData = JSON.stringify(req.body);
      outgoingHeaders["content-length"] = Buffer.byteLength(requestData);
    }

    const response = await axios({
      method: req.method,
      url: upstreamUrl,
      headers: outgoingHeaders,
      params: req.query,
      data: requestData,
      responseType: "stream",
      timeout: 30000,
      validateStatus: () => true,
    });

    res.status(response.status);
    for (const [key, value] of Object.entries(response.headers)) {
      if (!["connection", "keep-alive", "transfer-encoding", "te", "trailer"].includes(key.toLowerCase())) {
        res.setHeader(key, value);
      }
    }

    // Pipe response and wait for client response to finish before decrementing
    response.data.pipe(res);
    await new Promise((resolve) => {
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          backendRegistry.decrementConnections(server.id);
          resolve();
        }
      };

      res.once("finish", release);
      res.once("close", release);
      if (typeof response.data.once === "function") {
        response.data.once("error", release);
      }
    });
  } catch (err) {
    backendRegistry.decrementConnections(server.id);

    if (
      err.code === "ECONNREFUSED" ||
      err.code === "ECONNABORTED" ||
      err.code === "ETIMEDOUT" ||
      !err.response
    ) {
      console.warn(`[ProxyHandler] Backend ${server.id} (${server.url}) connection failure: ${err.message}`);
      backendRegistry.updateServerHealth(server.id, false);
    }

    if (NON_IDEMPOTENT_METHODS.includes(method)) {
      return res.status(502).json({
        error: "Bad Gateway",
        message: "Upstream backend error on non-idempotent request; request not retried.",
        serverId: server.id,
      });
    }

    const failoverServer = scheduler.selectServer(config.algorithm);
    if (failoverServer && failoverServer.id !== server.id) {
      backendRegistry.incrementConnections(failoverServer.id);

      try {
        const failoverUrl = `${failoverServer.url}${targetPath}`;
        const outgoingHeaders = {
          ...req.headers,
          "X-Internal-Service-Auth": config.backendSharedSecret,
        };
        for (const h of HOP_BY_HOP_HEADERS) {
          delete outgoingHeaders[h];
        }

        let requestData = req.body;
        if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
          requestData = JSON.stringify(req.body);
          outgoingHeaders["content-length"] = Buffer.byteLength(requestData);
        }

        const retryResponse = await axios({
          method: req.method,
          url: failoverUrl,
          headers: outgoingHeaders,
          params: req.query,
          data: requestData,
          responseType: "stream",
          timeout: 30000,
          validateStatus: () => true,
        });

        res.status(retryResponse.status);
        for (const [key, value] of Object.entries(retryResponse.headers)) {
          if (!["connection", "keep-alive", "transfer-encoding", "te", "trailer"].includes(key.toLowerCase())) {
            res.setHeader(key, value);
          }
        }

        // Pipe response and wait for client response to finish before decrementing
        retryResponse.data.pipe(res);
        await new Promise((resolve) => {
          let released = false;
          const release = () => {
            if (!released) {
              released = true;
              backendRegistry.decrementConnections(failoverServer.id);
              resolve();
            }
          };

          res.once("finish", release);
          res.once("close", release);
          if (typeof retryResponse.data.once === "function") {
            retryResponse.data.once("error", release);
          }
        });
        return;
      } catch (retryErr) {
        backendRegistry.decrementConnections(failoverServer.id);
        console.warn(`[ProxyHandler] Failover server ${failoverServer.id} also failed: ${retryErr.message}`);
      }
    }

    return res.status(502).json({
      error: "Bad Gateway",
      message: "Failed to reach upstream backend server",
      serverId: server.id,
    });
  }
}
