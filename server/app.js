/**
 * Stride50 HTTP Application Factory (`server/app.js`).
 *
 * Wires the atomic JSON store, REST API handler, hardened static/Range handler,
 * and live LAN/QR discovery with dynamic ephemeral port resolution (`PORT=0`)
 * and idempotent graceful shutdown.
 */

import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getNetworkInfo } from "./lib/network.js";
import { createStore } from "./lib/store.js";
import { createApiHandler } from "./routes/api.js";
import { createStaticHandler } from "./routes/static.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_DATA_FILE = path.join(REPO_ROOT, "data", "user-state.json");
export const DEFAULT_PUBLIC_DIR = path.join(REPO_ROOT, "public");

function extractRawPath(rawUrl) {
  if (typeof rawUrl !== "string") {
    return "";
  }
  const qIdx = rawUrl.indexOf("?");
  const hIdx = rawUrl.indexOf("#");
  let cut = rawUrl.length;
  if (qIdx !== -1 && qIdx < cut) cut = qIdx;
  if (hIdx !== -1 && hIdx < cut) cut = hIdx;
  return rawUrl.slice(0, cut);
}

/**
 * Creates a self-contained Stride50 HTTP application instance.
 */
export function createApp({
  dataFile = DEFAULT_DATA_FILE,
  publicDir = DEFAULT_PUBLIC_DIR,
  host = "0.0.0.0",
  port = 3000,
  publicHost = null,
  networkInterfaces = os.networkInterfaces,
  startedAtMs = Date.now(),
  version = "1.0.0",
  logger = console,
} = {}) {
  const resolvedDataFile = path.resolve(dataFile);
  const resolvedPublicDir = path.resolve(publicDir);

  let listeningPort = port;
  let listeningHost = host;
  let closing = false;
  let closePromise = null;

  const store = createStore({ dataFile: resolvedDataFile, logger });

  function getPort() {
    if (server.listening) {
      const addr = server.address();
      if (addr && typeof addr === "object" && typeof addr.port === "number") {
        return addr.port;
      }
    }
    return listeningPort;
  }

  async function getActiveNetworkInfo() {
    return getNetworkInfo({
      port: getPort(),
      host: listeningHost,
      publicHost,
      networkInterfaces,
    });
  }

  const apiHandler = createApiHandler({
    store,
    publicDir: resolvedPublicDir,
    getNetworkInfo: getActiveNetworkInfo,
    startedAtMs,
    version,
    logger,
  });

  const staticHandler = createStaticHandler({
    publicDir: resolvedPublicDir,
  });

  async function handleRequest(req, res) {
    res.setHeader("X-Content-Type-Options", "nosniff");

    // Inspect RAW req.url string directly without passing through `new URL()`,
    // preserving traversal/encoded-dot/null-byte evidence for strict validation.
    const rawUrl = typeof req.url === "string" ? req.url : "/";
    const rawPath = extractRawPath(rawUrl);
    const isApiRequest = rawPath === "/api" || rawPath.startsWith("/api/");

    try {
      if (isApiRequest) {
        await apiHandler(req, res, rawPath);
      } else {
        await staticHandler(req, res);
      }
    } catch (err) {
      logger?.error?.("[stride50] Unhandled request error:", err?.message || err);
      if (!res.headersSent) {
        if (isApiRequest) {
          const payload = JSON.stringify({
            error: "INTERNAL_ERROR",
            message: "An unexpected server error occurred.",
          });
          res.writeHead(500, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Length": String(Buffer.byteLength(payload, "utf8")),
          });
          if (req.method === "HEAD") {
            res.end();
          } else {
            res.end(payload);
          }
        } else {
          const payload = "Internal Server Error\n";
          res.writeHead(500, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Length": String(Buffer.byteLength(payload, "utf8")),
          });
          if (req.method === "HEAD") {
            res.end();
          } else {
            res.end(payload);
          }
        }
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  async function start(listenPort = port, listenHost = host) {
    if (closing) {
      throw new Error("Cannot start server while it is closing.");
    }
    if (server.listening) {
      const networkInfo = await getActiveNetworkInfo();
      return {
        port: getPort(),
        host: listeningHost,
        address: server.address(),
        networkInfo,
      };
    }

    await store.init();

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(listenPort, listenHost);
    });

    listeningPort = getPort();
    listeningHost = listenHost;
    const networkInfo = await getActiveNetworkInfo();

    return {
      port: listeningPort,
      host: listeningHost,
      address: server.address(),
      networkInfo,
    };
  }

  async function close() {
    if (closePromise) {
      return closePromise;
    }
    closing = true;
    closePromise = (async () => {
      if (server.listening) {
        await new Promise((resolve, reject) => {
          const forceTimer = setTimeout(() => {
            server.closeAllConnections?.();
          }, 2_500);
          forceTimer.unref();

          server.close((err) => {
            clearTimeout(forceTimer);
            if (err && err.code !== "ERR_SERVER_NOT_RUNNING") {
              reject(err);
            } else {
              resolve();
            }
          });

          // Immediately close idle HTTP/1.1 Keep-Alive sockets so shutdown doesn't stall
          server.closeIdleConnections?.();
        });
      }

      // Flush every pending atomic write to disk after in-flight requests drain
      await store.flush();
    })();

    return closePromise;
  }

  return {
    server,
    store,
    handler: handleRequest,
    getPort,
    getAddress: () => server.address(),
    getNetworkInfo: getActiveNetworkInfo,
    start,
    close,
  };
}
