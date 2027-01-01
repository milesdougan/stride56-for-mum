#!/usr/bin/env node
/**
 * Stride50 Local Mobile Server CLI Entrypoint (`server/index.js`).
 *
 * Parses environment configuration (PORT, HOST, PUBLIC_HOST, DATA_FILE, PUBLIC_DIR),
 * boots the HTTP server, prints localhost & LAN mobile URLs with a scannable terminal QR code,
 * and handles SIGTERM/SIGINT with idempotent graceful shutdown and store flush.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MOVEMENT_CATALOG } from "../public/js/domain/routine.js";
import { createApp, DEFAULT_DATA_FILE, DEFAULT_PUBLIC_DIR } from "./app.js";
import { generateTerminalQr, normalizePublicHostUrl } from "./lib/network.js";
import { checkCatalogVideoHealth } from "./routes/static.js";

const APP_VERSION = "1.0.0";

/**
 * Strictly parses a TCP port string/number (`0`..`65535`).
 * Explicitly preserves `"0"` (ephemeral OS port) without falsy fallback.
 */
export function parsePort(raw, defaultPort = 3000) {
  if (raw === undefined || raw === null) {
    return defaultPort;
  }
  const str = String(raw).trim();
  if (str === "") {
    return defaultPort;
  }
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid PORT value "${str}": expected an integer between 0 and 65535.`);
  }
  const parsed = Number(str);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid PORT value "${str}": must be between 0 and 65535.`);
  }
  return parsed;
}

/**
 * Parses CLI environment variables into normalized `createApp` options.
 */
export function parseCliConfig(env = process.env, cwd = process.cwd()) {
  const port = parsePort(env.PORT, 3000);
  const host = typeof env.HOST === "string" && env.HOST.trim() !== "" ? env.HOST.trim() : "0.0.0.0";
  const publicHost =
    typeof env.PUBLIC_HOST === "string" && env.PUBLIC_HOST.trim() !== ""
      ? env.PUBLIC_HOST.trim()
      : null;
  const dataFile =
    typeof env.DATA_FILE === "string" && env.DATA_FILE.trim() !== ""
      ? path.resolve(cwd, env.DATA_FILE.trim())
      : DEFAULT_DATA_FILE;
  const publicDir =
    typeof env.PUBLIC_DIR === "string" && env.PUBLIC_DIR.trim() !== ""
      ? path.resolve(cwd, env.PUBLIC_DIR.trim())
      : DEFAULT_PUBLIC_DIR;

  return {
    port,
    host,
    publicHost,
    dataFile,
    publicDir,
  };
}

/**
 * Formats the startup CLI banner containing localhost URL, LAN mobile URL,
 * media readiness status, and compact terminal QR code.
 */
export function formatStartupBanner({
  networkInfo,
  dataFile,
  publicHost = null,
  videoStatus = { present: 0, total: MOVEMENT_CATALOG.length, missing: MOVEMENT_CATALOG.length },
  terminalQr = "",
  version = APP_VERSION,
}) {
  const lines = [
    "",
    "================================================================",
    `  Stride50 — Masters Runner Local Mobile Dashboard (v${version})`,
    "================================================================",
    `  Local (this machine):  ${networkInfo.localhostUrl}`,
  ];

  const hasValidPublicHostOverride = Boolean(
    normalizePublicHostUrl(publicHost, networkInfo?.port)
  );
  const overrideTag = hasValidPublicHostOverride ? "  (PUBLIC_HOST override)" : "";
  lines.push(`  Phone / Tablet (LAN):  ${networkInfo.primaryMobileUrl}${overrideTag}`);

  if (Array.isArray(networkInfo.lanUrls) && networkInfo.lanUrls.length > 1) {
    const extraUrls = networkInfo.lanUrls.filter((u) => u !== networkInfo.primaryMobileUrl);
    if (extraUrls.length > 0) {
      lines.push(`  Additional LAN URLs:   ${extraUrls.join(", ")}`);
    }
  }

  if (
    !hasValidPublicHostOverride &&
    (!Array.isArray(networkInfo.lanUrls) || networkInfo.lanUrls.length === 0)
  ) {
    lines.push(
      "  Note:                  No LAN IPv4 detected — connect to Wi-Fi or set PUBLIC_HOST=<your-ip>"
    );
  }

  lines.push(`  Data file:             ${dataFile}`);
  if (videoStatus.missing > 0) {
    lines.push(
      `  Movement videos:       ${videoStatus.present}/${videoStatus.total} ready (WARNING: ${videoStatus.missing} missing — run: python3 scripts/generate_media.py)`
    );
  } else {
    lines.push(`  Movement videos:       ${videoStatus.present}/${videoStatus.total} ready`);
  }

  if (typeof terminalQr === "string" && terminalQr.trim() !== "") {
    lines.push("");
    lines.push("  Scan with your phone camera (same Wi-Fi):");
    lines.push(terminalQr.trimEnd());
  }

  lines.push("");
  lines.push("  Press Ctrl+C to stop cleanly.");
  lines.push("================================================================");
  lines.push("");

  return lines.join("\n");
}

async function checkVideoStatus(publicDir) {
  return checkCatalogVideoHealth(publicDir);
}

/**
 * Starts the Stride50 CLI server, prints the LAN/QR banner, and binds SIGTERM/SIGINT handlers.
 */
export async function startCli(env = process.env) {
  const config = parseCliConfig(env);
  const app = createApp({
    dataFile: config.dataFile,
    publicDir: config.publicDir,
    host: config.host,
    port: config.port,
    publicHost: config.publicHost,
    version: APP_VERSION,
  });

  let startResult;
  try {
    startResult = await app.start();
  } catch (err) {
    if (err?.code === "EADDRINUSE") {
      throw new Error(
        `Port ${config.port} is already in use. Try: PORT=${config.port >= 65535 ? 3000 : config.port + 1} npm start`
      );
    }
    if (err?.code === "EACCES") {
      throw new Error(
        `Permission denied binding ${config.host}:${config.port}. Try a port >= 1024.`
      );
    }
    throw err;
  }

  const { networkInfo } = startResult;
  const videoStatus = await checkVideoStatus(config.publicDir);

  let terminalQr = "";
  try {
    terminalQr = await generateTerminalQr(networkInfo.primaryMobileUrl);
  } catch {
    terminalQr = "";
  }

  const banner = formatStartupBanner({
    networkInfo,
    dataFile: config.dataFile,
    publicHost: config.publicHost,
    videoStatus,
    terminalQr,
    version: APP_VERSION,
  });
  process.stdout.write(banner);

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stdout.write(`\n[stride50] Received ${signal}, flushing data and shutting down...\n`);
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      process.stderr.write(`[stride50] Shutdown error: ${err?.message || err}\n`);
      process.exit(1);
    }
  }

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });

  return { app, config, networkInfo, videoStatus };
}

function isDirectExecution() {
  if (!process.argv[1]) {
    return false;
  }
  const currentFile = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(currentFile);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(currentFile);
  }
}

if (isDirectExecution()) {
  startCli().catch((err) => {
    process.stderr.write(`[stride50] Startup failed: ${err?.message || err}\n`);
    process.exit(1);
  });
}
