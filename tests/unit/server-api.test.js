/**
 * Stride50 M3 Server, REST API, Byte-Range Video Streaming, LAN/QR, Atomic Store
 * & Security Hardening Comprehensive Unit & Integration Test Suite (12 Suites).
 *
 * Uses isolated os.tmpdir() directories and ephemeral port 0; NEVER writes to /data/.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { MOVEMENT_CATALOG, WEEKLY_PLAN } from "../../public/js/domain/routine.js";
import { createApp } from "../../server/app.js";
import { parsePort, parseCliConfig, formatStartupBanner } from "../../server/index.js";
import {
  classifyIpv4,
  discoverLanInterfaces,
  generateQrSvg,
  generateTerminalQr,
  getNetworkInfo,
  isVirtualOrExcludedInterface,
  normalizePublicHostUrl,
} from "../../server/lib/network.js";
import {
  computeWeeklySummary,
  createInitialState,
  createStore,
  getWeekStartIso,
  hasForbiddenKeysDeep,
} from "../../server/lib/store.js";
import {
  checkCatalogVideoHealth,
  parseByteRange,
  resolveStaticRequestTarget,
} from "../../server/routes/static.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REAL_PUBLIC_DIR = path.join(REPO_ROOT, "public");
const REAL_DATA_DIR = path.join(REPO_ROOT, "data");

/**
 * Low-level HTTP helper built on node:http (preserves raw request path, exact headers,
 * raw Buffer body, and 0-byte HEAD response body — unlike undici fetch which normalizes paths).
 */
function rawRequest({ port, method = "GET", path: reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString("utf8");
          let json = null;
          if (
            res.headers["content-type"] &&
            res.headers["content-type"].includes("application/json") &&
            text.length > 0
          ) {
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer,
            text,
            json,
          });
        });
      }
    );

    req.on("error", reject);

    if (body !== null && body !== undefined) {
      if (Buffer.isBuffer(body)) {
        req.write(body);
      } else if (typeof body === "string") {
        req.write(body);
      } else {
        req.write(JSON.stringify(body));
      }
    }
    req.end();
  });
}

function apiRequest(port, method, reqPath, body = undefined, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  let payload = null;
  if (body !== undefined) {
    payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    if (!headers["Content-Type"] && !headers["content-type"]) {
      headers["Content-Type"] = "application/json";
    }
    if (!headers["Transfer-Encoding"] && !headers["transfer-encoding"]) {
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }
  }
  return rawRequest({ port, method, path: reqPath, headers, body: payload });
}

/**
 * Raw TCP HTTP frame helper for payloads that even http.request rejects (e.g., literal \x00).
 */
function rawTcpRequest(port, rawHttpFrame) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const chunks = [];
    let settled = false;

    const done = () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("latin1");
      const firstLine = raw.split("\r\n")[0] || "";
      const m = /^HTTP\/\d\.\d\s+(\d{3})/.exec(firstLine);
      resolve({ status: m ? Number(m[1]) : 0, raw });
    };

    socket.on("connect", () => {
      socket.write(rawHttpFrame);
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", done);
    socket.on("close", done);
    socket.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    socket.setTimeout(3_000, () => {
      socket.destroy();
      done();
    });
  });
}

/**
 * Raw TCP HTTP helper that sends a fixed-length body across explicit TCP chunks
 * (for verifying multi-byte UTF-8 and UTF-8 BOM decoding across chunk boundaries).
 */
function rawTcpChunkedBodyRequest(port, method, reqPath, bodyChunks) {
  const totalLength = bodyChunks.reduce((sum, buf) => sum + buf.length, 0);
  const headerBuf = Buffer.from(
    `${method} ${reqPath} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${port}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${totalLength}\r\n` +
      `Connection: close\r\n\r\n`,
    "ascii"
  );

  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.setNoDelay(true);
    const chunks = [];
    let settled = false;

    const done = () => {
      if (settled) return;
      settled = true;
      const rawBuf = Buffer.concat(chunks);
      const sepIdx = rawBuf.indexOf("\r\n\r\n");
      const headText = (sepIdx === -1 ? rawBuf : rawBuf.subarray(0, sepIdx)).toString("latin1");
      const bodyText = (sepIdx === -1 ? Buffer.alloc(0) : rawBuf.subarray(sepIdx + 4)).toString("utf8");
      const firstLine = headText.split("\r\n")[0] || "";
      const m = /^HTTP\/\d\.\d\s+(\d{3})/.exec(firstLine);
      let json = null;
      if (bodyText.length > 0) {
        try {
          json = JSON.parse(bodyText);
        } catch {
          json = null;
        }
      }
      resolve({ status: m ? Number(m[1]) : 0, headText, bodyText, json });
    };

    socket.on("connect", async () => {
      try {
        socket.write(headerBuf);
        for (const chunk of bodyChunks) {
          await new Promise((r) => setTimeout(r, 1));
          if (socket.destroyed) break;
          socket.write(chunk);
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", done);
    socket.on("close", done);
    socket.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    socket.setTimeout(5_000, () => {
      socket.destroy();
      done();
    });
  });
}

function makeTempDir(prefix = "stride50-m3-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function assertApiHeaders(headers) {
  assert.equal(headers["content-type"], "application/json; charset=utf-8");
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["x-content-type-options"], "nosniff");
}

let realDataExistedBefore = false;
let realDataEntriesBefore = [];

before(() => {
  realDataExistedBefore = fs.existsSync(REAL_DATA_DIR);
  if (realDataExistedBefore) {
    realDataEntriesBefore = fs.readdirSync(REAL_DATA_DIR).sort();
  }
});

after(() => {
  const existsAfter = fs.existsSync(REAL_DATA_DIR);
  assert.equal(
    existsAfter,
    realDataExistedBefore,
    `Tests must NEVER create or delete ${REAL_DATA_DIR}`
  );
  if (existsAfter) {
    assert.deepEqual(
      fs.readdirSync(REAL_DATA_DIR).sort(),
      realDataEntriesBefore,
      `Tests must NEVER modify files inside ${REAL_DATA_DIR}`
    );
  }
});

// ============================================================================
// Suite 1: Health & Readiness (GET /api/health)
// ============================================================================
describe("Suite 1: Health & Readiness (GET /api/health)", () => {
  let tmpDir;
  let app;
  let port;

  before(async () => {
    tmpDir = makeTempDir("stride50-s1-");
    app = createApp({
      dataFile: path.join(tmpDir, "state.json"),
      publicDir: REAL_PUBLIC_DIR,
      host: "127.0.0.1",
      port: 0,
    });
    const started = await app.start();
    port = started.port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns 200 ok with real videoCount=24 and missingVideos=0 on real publicDir", async () => {
    const res = await apiRequest(port, "GET", "/api/health");
    assert.equal(res.status, 200);
    assertApiHeaders(res.headers);
    assert.equal(res.json.status, "ok");
    assert.equal(res.json.version, "1.0.0");
    assert.equal(typeof res.json.uptimeSeconds, "number");
    assert.ok(Number.isFinite(res.json.uptimeSeconds) && res.json.uptimeSeconds >= 0);
    assert.equal(res.json.videoCount, 24);
    assert.equal(res.json.missingVideos, 0);
    assert.ok(Number.isFinite(Date.parse(res.json.timestamp)));
  });

  it("supports HEAD /api/health with identical headers and 0-byte body", async () => {
    const res = await rawRequest({ port, method: "HEAD", path: "/api/health" });
    assert.equal(res.status, 200);
    assertApiHeaders(res.headers);
    assert.equal(res.buffer.length, 0);
    assert.ok(Number(res.headers["content-length"]) > 0);
  });

  it("genuinely stats video files on disk (reports missingVideos=22 when only 2 valid MP4s exist)", async () => {
    const partialPublic = path.join(tmpDir, "partial-public");
    const videosDir = path.join(partialPublic, "videos");
    fs.mkdirSync(videosDir, { recursive: true });
    fs.writeFileSync(path.join(videosDir, `${MOVEMENT_CATALOG[0].slug}.mp4`), Buffer.from("mp4a"));
    fs.writeFileSync(path.join(videosDir, `${MOVEMENT_CATALOG[1].slug}.mp4`), Buffer.from("mp4b"));
    // 0-byte file must NOT be counted as valid video
    fs.writeFileSync(path.join(videosDir, `${MOVEMENT_CATALOG[2].slug}.mp4`), Buffer.alloc(0));

    const partialApp = createApp({
      dataFile: path.join(tmpDir, "partial-state.json"),
      publicDir: partialPublic,
      host: "127.0.0.1",
      port: 0,
    });
    const { port: pPort } = await partialApp.start();
    try {
      const res = await apiRequest(pPort, "GET", "/api/health");
      assert.equal(res.status, 200);
      assert.equal(res.json.videoCount, 2);
      assert.equal(res.json.missingVideos, 22);
    } finally {
      await partialApp.close();
    }
  });

  it("excludes external symlink and internal dotfile symlink videos from /api/health and checkCatalogVideoHealth", async () => {
    const outsideFile = path.join(tmpDir, "outside-video-target.mp4");
    fs.writeFileSync(outsideFile, Buffer.from("FAKE_OUTSIDE_MP4_DATA"));

    const symPublic = path.join(tmpDir, "health-symlink-public");
    const videosDir = path.join(symPublic, "videos");
    fs.mkdirSync(videosDir, { recursive: true });
    const hiddenFile = path.join(symPublic, ".hidden-video.mp4");
    fs.writeFileSync(hiddenFile, Buffer.from("HIDDEN_DOTFILE_MP4"));

    // External symlink escape + internal dotfile symlink
    fs.symlinkSync(outsideFile, path.join(videosDir, "goblet-squat.mp4"));
    fs.symlinkSync(hiddenFile, path.join(videosDir, "dead-bug.mp4"));

    const directStatus = await checkCatalogVideoHealth(symPublic);
    assert.deepEqual(directStatus, { present: 0, total: 24, missing: 24 });

    const symApp = createApp({
      dataFile: path.join(tmpDir, "health-sym-state.json"),
      publicDir: symPublic,
      host: "127.0.0.1",
      port: 0,
    });
    const { port: sPort } = await symApp.start();
    try {
      const health = await apiRequest(sPort, "GET", "/api/health");
      assert.equal(health.status, 200);
      assert.equal(health.json.videoCount, 0);
      assert.equal(health.json.missingVideos, 24);

      const vid1 = await rawRequest({ port: sPort, path: "/videos/goblet-squat.mp4" });
      assert.equal(vid1.status, 403);
      const vid2 = await rawRequest({ port: sPort, path: "/videos/dead-bug.mp4" });
      assert.equal(vid2.status, 403);
    } finally {
      await symApp.close();
    }
  });
});

// ============================================================================
// Suite 2: LAN Network Discovery & Offline QR (GET /api/network-info & network.js)
// ============================================================================
describe("Suite 2: LAN Network Discovery & Offline QR", () => {
  let tmpDir;
  let app;
  let port;

  before(async () => {
    tmpDir = makeTempDir("stride50-s2-");
    app = createApp({
      dataFile: path.join(tmpDir, "state.json"),
      publicDir: REAL_PUBLIC_DIR,
      host: "127.0.0.1",
      port: 0,
    });
    const started = await app.start();
    port = started.port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reflects ephemeral OS-assigned port (never :0) and generates offline SVG QR", async () => {
    const res = await apiRequest(port, "GET", "/api/network-info");
    assert.equal(res.status, 200);
    assertApiHeaders(res.headers);

    const data = res.json;
    assert.ok(data.port > 0);
    assert.equal(data.port, app.getPort());
    assert.equal(data.host, "127.0.0.1");
    assert.equal(data.localhostUrl, `http://localhost:${port}`);
    assert.ok(Array.isArray(data.lanUrls));
    assert.ok(Array.isArray(data.interfaces));
    assert.ok(data.primaryMobileUrl.endsWith(`:${port}`));
    for (const u of data.lanUrls) {
      assert.ok(!u.includes("127.0.0.1"));
      assert.ok(!u.includes("169.254."));
    }

    assert.ok(data.qrSvg.startsWith("<svg"));
    assert.ok(data.qrSvg.endsWith("</svg>"));
    assert.ok(data.qrSvg.includes("viewBox"));
    assert.ok(data.qrSvg.includes("<path"));
    assert.ok(!/<image\b[^>]*https?:\/\//i.test(data.qrSvg));

    const expectedSvg = await generateQrSvg(data.primaryMobileUrl);
    assert.equal(data.qrSvg, expectedSvg);
  });

  it("filters virtual/loopback/link-local/IPv6 interfaces and ranks 192.168 > 10 > 172", () => {
    assert.equal(isVirtualOrExcludedInterface("docker0"), true);
    assert.equal(isVirtualOrExcludedInterface("veth1234"), true);
    assert.equal(isVirtualOrExcludedInterface("br-deadbeef"), true);
    assert.equal(isVirtualOrExcludedInterface("utun0"), true);
    assert.equal(isVirtualOrExcludedInterface("vEthernet (WSL)"), true);
    assert.equal(isVirtualOrExcludedInterface("en0"), false);
    assert.equal(isVirtualOrExcludedInterface("enp0s3"), false);

    assert.equal(classifyIpv4("127.0.0.1").excluded, true);
    assert.equal(classifyIpv4("169.254.12.34").excluded, true);
    assert.equal(classifyIpv4("224.0.0.1").excluded, true);
    assert.equal(classifyIpv4("0.0.0.0").excluded, true);
    assert.equal(classifyIpv4("192.168.1.42").rfc1918Tier, 3);
    assert.equal(classifyIpv4("10.0.0.5").rfc1918Tier, 2);
    assert.equal(classifyIpv4("172.20.0.5").rfc1918Tier, 1);

    const mockIfaces = {
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, cidr: "127.0.0.1/8" }],
      docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false, cidr: "172.17.0.1/16" }],
      veth1234: [{ address: "172.18.0.2", family: "IPv4", internal: false }],
      "br-deadbeef": [{ address: "172.19.0.1", family: "IPv4", internal: false }],
      utun0: [{ address: "100.64.0.1", family: "IPv4", internal: false }],
      "vEthernet (WSL)": [{ address: "172.24.0.1", family: "IPv4", internal: false }],
      en1: [
        { address: "169.254.12.34", family: "IPv4", internal: false },
        { address: "fe80::1", family: "IPv6", internal: false },
      ],
      eth0: [{ address: "10.0.0.5", family: "IPv4", internal: false, cidr: "10.0.0.5/24" }],
      en0: [
        { address: "192.168.1.42", family: "IPv4", internal: false, cidr: "192.168.1.42/24" },
        { address: "fe80::2", family: "IPv6", internal: false },
      ],
    };

    const discovered = discoverLanInterfaces({ networkInterfaces: () => mockIfaces });
    assert.deepEqual(
      discovered.map((i) => ({ name: i.name, address: i.address })),
      [
        { name: "en0", address: "192.168.1.42" },
        { name: "eth0", address: "10.0.0.5" },
      ]
    );
  });

  it("falls back cleanly to localhostUrl when only loopback exists and supports PUBLIC_HOST override", async () => {
    const loopbackOnly = () => ({
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    });

    const fallbackInfo = await getNetworkInfo({ port: 3000, networkInterfaces: loopbackOnly });
    assert.deepEqual(fallbackInfo.interfaces, []);
    assert.deepEqual(fallbackInfo.lanUrls, []);
    assert.equal(fallbackInfo.primaryMobileUrl, "http://localhost:3000");
    assert.ok(fallbackInfo.qrSvg.startsWith("<svg"));

    const overrideBare = await getNetworkInfo({
      port: 3000,
      publicHost: "192.168.50.9",
      networkInterfaces: loopbackOnly,
    });
    assert.equal(overrideBare.primaryMobileUrl, "http://192.168.50.9:3000");
    assert.equal(overrideBare.lanUrls[0], "http://192.168.50.9:3000");
    assert.notEqual(overrideBare.qrSvg, fallbackInfo.qrSvg);

    const overrideFull = await getNetworkInfo({
      port: 3000,
      publicHost: "http://runner.local:8080/",
      networkInterfaces: loopbackOnly,
    });
    assert.equal(overrideFull.primaryMobileUrl, "http://runner.local:8080");
    assert.equal(overrideFull.lanUrls[0], "http://runner.local:8080");

    assert.equal(normalizePublicHostUrl("", 3000), null);
    assert.equal(normalizePublicHostUrl("ftp://bad.host", 3000), null);
    assert.equal(normalizePublicHostUrl("fd00::1", 3000), "http://[fd00::1]:3000");

    const termQr = await generateTerminalQr("http://192.168.1.42:3000");
    assert.ok(typeof termQr === "string" && termQr.split("\n").length >= 5);
  });

  it("applies PUBLIC_HOST override via createApp on GET /api/network-info", async () => {
    const overrideApp = createApp({
      dataFile: path.join(tmpDir, "override.json"),
      publicDir: REAL_PUBLIC_DIR,
      host: "127.0.0.1",
      port: 0,
      publicHost: "10.0.0.42",
    });
    const { port: oPort } = await overrideApp.start();
    try {
      const res = await apiRequest(oPort, "GET", "/api/network-info");
      assert.equal(res.status, 200);
      assert.equal(res.json.primaryMobileUrl, `http://10.0.0.42:${oPort}`);
      assert.equal(res.json.lanUrls[0], `http://10.0.0.42:${oPort}`);
      assert.equal(res.json.qrSvg, await generateQrSvg(`http://10.0.0.42:${oPort}`));
    } finally {
      await overrideApp.close();
    }
  });

  it("hardens PUBLIC_HOST (rejects :0, trailing :, userinfo; preserves https 443), deduplicates port 80, and guards throwing networkInterfaces", async () => {
    // Reject port :0, trailing empty colon, userinfo, and broken URLs across all formats
    const rejectedHosts = [
      "192.168.1.5:0",
      "http://192.168.1.5:0",
      "http://192.168.1.5:0/app",
      "https://host:0",
      "[::1]:0",
      "http://[::1]:0",
      "192.168.1.5:00",
      "192.168.1.5:",
      "http://192.168.1.5:",
      "http://192.168.1.5:/foo",
      "https://myrunner.local:",
      "[::1]:",
      "http://[::1]:",
      "user@192.168.1.5",
      "user:pass@192.168.1.5:3000",
      "http://user:pass@192.168.1.5:3000",
      "https://@runner.local",
      "http://",
      "https://",
      "http://192.168.1.5\\@evil.com",
      ".",
      "..",
      "...",
      "a..b",
      "-bad.local",
      "bad-.local",
      "http://.",
      "http://..",
      "http://a..b:3000",
      "http://-bad.local",
      "http://bad-.local",
      "http://192.168.1.5/\u009b31m",
      "http://192.168.1.5/\u0085",
    ];
    for (const bad of rejectedHosts) {
      assert.equal(normalizePublicHostUrl(bad, 3000), null, `Expected null for ${bad} (port 3000)`);
      assert.equal(normalizePublicHostUrl(bad, 0), null, `Expected null for ${bad} (port 0)`);
    }

    // Preserve standard HTTPS port 443 without injecting local HTTP port; attach local port to http://
    assert.equal(normalizePublicHostUrl("https://myrunner.local", 3000), "https://myrunner.local");
    assert.equal(
      normalizePublicHostUrl("https://myrunner.local/path?a=1#h", 3000),
      "https://myrunner.local"
    );
    assert.equal(
      normalizePublicHostUrl("https://myrunner.local:8443/path", 3000),
      "https://myrunner.local:8443"
    );
    assert.equal(
      normalizePublicHostUrl("http://myrunner.local", 3000),
      "http://myrunner.local:3000"
    );
    assert.equal(normalizePublicHostUrl("http://myrunner.local", 80), "http://myrunner.local");
    assert.equal(normalizePublicHostUrl("192.168.1.42", 80), "http://192.168.1.42");

    // Port 80 deduplicates lanUrls cleanly (never ["http://192.168.1.42", "http://192.168.1.42:80"])
    const port80Info = await getNetworkInfo({
      port: 80,
      publicHost: "192.168.1.42",
      networkInterfaces: () => ({
        wlan0: [{ address: "192.168.1.42", family: "IPv4", internal: false }],
      }),
    });
    assert.deepEqual(port80Info.lanUrls, ["http://192.168.1.42"]);
    assert.equal(port80Info.primaryMobileUrl, "http://192.168.1.42");
    assert.equal(port80Info.localhostUrl, "http://localhost");

    // Throwing os.networkInterfaces() degrades gracefully to [] + localhostUrl
    const throwingIfaces = () => {
      throw new Error("uv_interface_addresses returned Unknown system error 13");
    };
    assert.deepEqual(discoverLanInterfaces({ networkInterfaces: throwingIfaces }), []);
    const degraded = await getNetworkInfo({ port: 3000, networkInterfaces: throwingIfaces });
    assert.deepEqual(degraded.interfaces, []);
    assert.deepEqual(degraded.lanUrls, []);
    assert.equal(degraded.primaryMobileUrl, "http://localhost:3000");
    assert.ok(degraded.qrSvg.startsWith("<svg"));
  });

  it("rejects all ASCII & C1 control characters (0x00..0x1f and 0x7f..0x9f) in normalizePublicHostUrl across all positions", () => {
    const controlCodes = [];
    for (let code = 0x00; code <= 0x1f; code += 1) {
      controlCodes.push(code);
    }
    for (let code = 0x7f; code <= 0x9f; code += 1) {
      controlCodes.push(code);
    }

    for (const code of controlCodes) {
      const c = String.fromCharCode(code);
      const hex = `0x${code.toString(16).padStart(2, "0")}`;
      const payloads = [
        `http://192.168.1.5/${c}`,
        `http://192.168.1.5/?q=${c}`,
        `http://192.168.1.5/#${c}`,
        `${c}http://192.168.1.5`,
        `http://192.168.1.5${c}`,
        `${c}192.168.1.5`,
        `192.168.1.5${c}`,
      ];
      for (const payload of payloads) {
        assert.equal(
          normalizePublicHostUrl(payload, 3000),
          null,
          `Expected null for control byte ${hex} in ${JSON.stringify(payload)}`
        );
      }
    }

    // ANSI escape sequence in path and leading/trailing spaces still behave strictly
    assert.equal(normalizePublicHostUrl("http://192.168.1.5/\x1b[31m", 3000), null);
    assert.equal(normalizePublicHostUrl("http://192.168.1.5/\u009b31m", 3000), null);
    assert.equal(normalizePublicHostUrl("  192.168.1.5  ", 3000), "http://192.168.1.5:3000");
    assert.equal(normalizePublicHostUrl("  https://myrunner.local  ", 3000), "https://myrunner.local");
  });
});

// ============================================================================
// Suite 3: Plan & Initial State (GET /api/plan, GET /api/state)
// ============================================================================
describe("Suite 3: Plan & Initial State (GET /api/plan, GET /api/state)", () => {
  let tmpDir;
  let app;
  let port;

  before(async () => {
    tmpDir = makeTempDir("stride50-s3-");
    app = createApp({
      dataFile: path.join(tmpDir, "state.json"),
      publicDir: REAL_PUBLIC_DIR,
      host: "127.0.0.1",
      port: 0,
    });
    port = (await app.start()).port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("GET /api/plan returns canonical female runner profile, 7 days, and 24 movements", async () => {
    const res = await apiRequest(port, "GET", "/api/plan");
    assert.equal(res.status, 200);
    assertApiHeaders(res.headers);
    assert.equal(res.json.profile.sex, "female");
    assert.equal(res.json.days.length, 7);
    assert.deepEqual(
      res.json.days.map((d) => d.id),
      ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
    );
    assert.equal(res.json.exerciseLibrary.length, 24);
  });

  it("GET /api/state returns schemaVersion 1 with all 36 pre-initialized activities and exact baseline summary", async () => {
    const res = await apiRequest(port, "GET", "/api/state");
    assert.equal(res.status, 200);
    assertApiHeaders(res.headers);

    const state = res.json;
    assert.equal(state.schemaVersion, 1);
    assert.match(state.weekStartIso, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(state.dayOrder, ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
    assert.deepEqual(state.preferences, {
      soundEnabled: true,
      hapticsEnabled: true,
      autoStartRest: true,
      defaultPlaybackRate: 1,
    });
    assert.deepEqual(state.sessionLogs, []);
    assert.ok(state.restDays.fri);
    assert.equal(state.restDays.fri.completed, false);

    let actCount = 0;
    for (const day of WEEKLY_PLAN) {
      for (const act of day.activities) {
        assert.ok(state.activities[day.id][act.id]);
        actCount += 1;
      }
    }
    assert.equal(actCount, 36);

    assert.deepEqual(state.summary, {
      completedDays: 0,
      totalDays: 7,
      completedActivities: 0,
      totalRequiredActivities: 35,
      restDaysLogged: 0,
      totalRestDays: 1,
      totalRecordedSeconds: 0,
      totalSetsLogged: 0,
      completionPercent: 0,
      pillars: {
        runs: { done: 0, total: 4 },
        strength: { done: 0, total: 10 },
        balance: { done: 0, total: 5 },
        yogaRest: { done: 0, total: 7 },
      },
    });
  });

  it("getWeekStartIso computes UTC Monday accurately across normal dates, years 0000..0099, and min-Date underflow", () => {
    assert.equal(getWeekStartIso(new Date("2026-12-31T12:00:00Z")), "2026-12-28");
    assert.equal(getWeekStartIso(new Date("2026-12-27T23:59:59Z")), "2026-12-21");
    assert.equal(getWeekStartIso(new Date("2026-12-28T00:00:00Z")), "2026-12-28");

    // Years 0000..0099 must NOT be shifted to 1900..1999 by Date.UTC
    assert.equal(getWeekStartIso(new Date("0050-06-15T12:00:00Z")), "0050-06-13");
    assert.equal(getWeekStartIso(new Date("0000-01-05T12:00:00Z")), "0000-01-03");
    assert.equal(getWeekStartIso(new Date("+010000-01-01T00:00:00Z")), "9999-12-27");

    // Min-Date underflow and out-of-range ISO years fall back cleanly to valid YYYY-MM-DD (never throw)
    const currentWeek = getWeekStartIso(new Date());
    for (const extreme of [
      new Date("-271821-04-20T00:00:00Z"),
      new Date("0000-01-01T00:00:00Z"),
      new Date("+010000-01-05T00:00:00Z"),
      new Date("invalid"),
    ]) {
      const iso = getWeekStartIso(extreme);
      assert.match(iso, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(iso, currentWeek);
    }
  });
});

// ============================================================================
// Suite 4: Activities, M2 Set-Warning Integration & Exhaustive Weekly Summary Math
// ============================================================================
describe("Suite 4: Activities, Set Warnings & Weekly Summary Math", () => {
  let tmpDir;
  let dataFile;
  let app;
  let port;

  before(async () => {
    tmpDir = makeTempDir("stride50-s4-");
    dataFile = path.join(tmpDir, "state.json");
    app = createApp({ dataFile, publicDir: REAL_PUBLIC_DIR, host: "127.0.0.1", port: 0 });
    port = (await app.start()).port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("evaluates full M2 set-warning progression on mon/mon-3 and SINGLE_SET on tue/tue-3", async () => {
    // targetSets=3, maxSafeSets=4 -> completedSets=2 => FINAL_SET
    let res = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", { completedSets: 2 });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.warnings.map((w) => w.code), ["FINAL_SET"]);

    // completedSets=3 => TARGET_REACHED
    res = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", { completedSets: 3 });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.warnings.map((w) => w.code), ["TARGET_REACHED"]);

    // completedSets=4 + overSetConfirmed => OVER_SET_ACTIVE
    res = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      completedSets: 4,
      overSetConfirmed: true,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.activityState.overSetConfirmed, true);
    assert.deepEqual(res.json.warnings.map((w) => w.code), ["OVER_SET_ACTIVE"]);

    // completedSets=5 => MAX_SAFE_EXCEEDED (mutually exclusive with OVER_SET_ACTIVE)
    res = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", { completedSets: 5 });
    assert.equal(res.status, 200);
    const codes = res.json.warnings.map((w) => w.code);
    assert.ok(codes.includes("MAX_SAFE_EXCEEDED"));
    assert.ok(!codes.includes("OVER_SET_ACTIVE"));

    // targetSetsOverride=6 (> maxSafeSets=4) => TARGET_ABOVE_SAFE + FINAL_SET (5 === 6-1)
    res = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", { targetSetsOverride: 6 });
    assert.equal(res.status, 200);
    assert.equal(res.json.activityState.targetSetsOverride, 6);
    assert.ok(res.json.warnings.some((w) => w.code === "TARGET_ABOVE_SAFE"));

    // targetSetsOverride=null clears override cleanly
    res = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      targetSetsOverride: null,
      completedSets: 3,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.activityState.targetSetsOverride, null);
    assert.equal(res.json.activityState.overSetConfirmed, false);
    assert.ok(!res.json.warnings.some((w) => w.code === "TARGET_ABOVE_SAFE"));
    assert.deepEqual(res.json.warnings.map((w) => w.code), ["TARGET_REACHED"]);

    // SINGLE_SET on tue/tue-3 (targetSets=1, completedSets=0)
    res = await apiRequest(port, "PATCH", "/api/activities/tue/tue-3", { restSecondsOverride: 30 });
    assert.equal(res.status, 200);
    assert.equal(res.json.activityState.restSecondsOverride, 30);
    assert.deepEqual(res.json.warnings.map((w) => w.code), ["SINGLE_SET"]);

    // Clear restSecondsOverride with null
    res = await apiRequest(port, "PATCH", "/api/activities/tue/tue-3", { restSecondsOverride: null });
    assert.equal(res.status, 200);
    assert.equal(res.json.activityState.restSecondsOverride, null);
  });

  it("validates types, bounds, unknown fields, and prototype-safe 404 paths", async () => {
    const badPayloads = [
      {},
      { completedSets: -1 },
      { completedSets: 51 },
      { completedSets: 1.5 },
      { completedSets: "2" },
      { targetSetsOverride: 0 },
      { targetSetsOverride: 11 },
      { targetSetsOverride: 2.5 },
      { targetSetsOverride: "3" },
      { restSecondsOverride: -1 },
      { restSecondsOverride: 601 },
      { restSecondsOverride: 1.5 },
      { completed: "true" },
      { completedEarly: 1 },
      { overSetConfirmed: "yes" },
      { recordedSeconds: 999 },
    ];
    for (const payload of badPayloads) {
      const res = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", payload);
      assert.equal(res.status, 400, `Expected 400 for payload ${JSON.stringify(payload)}`);
      assertApiHeaders(res.headers);
    }

    const notFoundPaths = [
      "/api/activities/unknown/mon-3",
      "/api/activities/mon/nonexistent",
      "/api/activities/mon/tue-1",
      "/api/activities/__proto__/mon-1",
      "/api/activities/constructor/toString",
    ];
    for (const p of notFoundPaths) {
      const res = await apiRequest(port, "PATCH", p, { completedSets: 1 });
      assert.equal(res.status, 404, `Expected 404 for ${p}`);
      assert.equal(res.json.error, "ACTIVITY_NOT_FOUND");
    }
  });

  it("computes exact pillar, day, optional fri-1, and 100% WeeklySummary math and persists across restart", async () => {
    // Pure unit verification of exhaustive summary math
    const state = createInitialState();
    // 1 per pillar: tue-3 (run), mon-3 (strength), mon-6 (core -> strength), mon-2 (balance), sun-1 (yoga), fri (rest)
    state.activities.tue["tue-3"].completed = true;
    state.activities.mon["mon-3"].completed = true;
    state.activities.mon["mon-6"].completed = true;
    state.activities.mon["mon-2"].completed = true;
    state.activities.sun["sun-1"].completed = true;
    state.restDays.fri.completed = true;

    let summary = computeWeeklySummary(state);
    assert.deepEqual(summary.pillars, {
      runs: { done: 1, total: 4 },
      strength: { done: 2, total: 10 },
      balance: { done: 1, total: 5 },
      yogaRest: { done: 2, total: 7 },
    });
    assert.equal(summary.completedActivities, 5);
    assert.equal(summary.restDaysLogged, 1);
    assert.equal(summary.completedDays, 1); // fri only
    assert.equal(summary.completionPercent, Math.round((6 / 36) * 100)); // 17%

    // Complete all 35 required + optional fri-1 + Friday rest day
    for (const day of WEEKLY_PLAN) {
      for (const act of day.activities) {
        state.activities[day.id][act.id].completed = true;
        state.activities[day.id][act.id].completedSets = act.targetSets;
      }
    }
    summary = computeWeeklySummary(state);
    assert.equal(summary.completedDays, 7);
    assert.equal(summary.completedActivities, 35); // fri-1 optional never pushes > 35
    assert.equal(summary.totalRequiredActivities, 35);
    assert.equal(summary.restDaysLogged, 1);
    assert.equal(summary.completionPercent, 100);
    assert.deepEqual(summary.pillars, {
      runs: { done: 4, total: 4 },
      strength: { done: 10, total: 10 },
      balance: { done: 5, total: 5 },
      yogaRest: { done: 7, total: 7 },
    });

    // Live HTTP test: complete all sat-1..sat-4 + optional fri-1
    await apiRequest(port, "POST", "/api/reset", { scope: "all" });
    for (const id of ["sat-1", "sat-2", "sat-3", "sat-4"]) {
      const r = await apiRequest(port, "PATCH", `/api/activities/sat/${id}`, {
        completed: true,
        completedEarly: id === "sat-3",
      });
      assert.equal(r.status, 200);
    }
    const friOpt = await apiRequest(port, "PATCH", "/api/activities/fri/fri-1", {
      completed: true,
      completedSets: 1,
    });
    assert.equal(friOpt.status, 200);
    assert.equal(friOpt.json.summary.completedDays, 1);
    assert.equal(friOpt.json.summary.completedActivities, 4);
    assert.equal(friOpt.json.summary.totalSetsLogged, 1);
    assert.equal(friOpt.json.summary.pillars.runs.done, 1);
    assert.equal(friOpt.json.summary.pillars.balance.done, 1);
    assert.equal(friOpt.json.summary.pillars.yogaRest.done, 0);

    // Restart server on same dataFile and verify persistence
    await app.close();
    app = createApp({ dataFile, publicDir: REAL_PUBLIC_DIR, host: "127.0.0.1", port: 0 });
    port = (await app.start()).port;

    const afterRestart = await apiRequest(port, "GET", "/api/state");
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.json.summary.completedDays, 1);
    assert.equal(afterRestart.json.summary.completedActivities, 4);
    assert.equal(afterRestart.json.activities.sat["sat-3"].completedEarly, true);
    assert.equal(afterRestart.json.activities.fri["fri-1"].completed, true);
  });

  it("enforces completedEarly and overSetConfirmed state invariants on PATCH /api/activities (GAP-B4)", async () => {
    await apiRequest(port, "POST", "/api/reset", { scope: "all" });

    // 1. Raising targetSetsOverride above completedSets (when <= maxSafeSets) clears stale overSetConfirmed
    const overSet = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      completedSets: 4,
      overSetConfirmed: true,
    });
    assert.equal(overSet.status, 200);
    assert.equal(overSet.json.activityState.overSetConfirmed, true);

    const raised = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      targetSetsOverride: 5,
    });
    assert.equal(raised.status, 200);
    assert.equal(raised.json.activityState.overSetConfirmed, false);

    // 2. Preserves overSetConfirmed when completedSets > maxSafeSets (e.g., tue-4: maxSafeSets=3, completedSets=4)
    const maxSafe = await apiRequest(port, "PATCH", "/api/activities/tue/tue-4", {
      completedSets: 4,
      targetSetsOverride: 5,
      overSetConfirmed: true,
    });
    assert.equal(maxSafe.status, 200);
    assert.equal(maxSafe.json.activityState.overSetConfirmed, true);

    // 3. Contradictory { completed: false, completedEarly: true } forces completedEarly: false
    const contra = await apiRequest(port, "PATCH", "/api/activities/mon/mon-4", {
      completed: false,
      completedEarly: true,
    });
    assert.equal(contra.status, 200);
    assert.equal(contra.json.activityState.completed, false);
    assert.equal(contra.json.activityState.completedEarly, false);

    // 4. Completing remaining sets on a completedEarly activity clears completedEarly
    const early = await apiRequest(port, "PATCH", "/api/activities/mon/mon-4", {
      completedSets: 1,
      completed: true,
      completedEarly: true,
    });
    assert.equal(early.status, 200);
    assert.equal(early.json.activityState.completedEarly, true);

    const finished = await apiRequest(port, "PATCH", "/api/activities/mon/mon-4", {
      completedSets: 3,
    });
    assert.equal(finished.status, 200);
    assert.equal(finished.json.activityState.completed, true);
    assert.equal(finished.json.activityState.completedEarly, false);

    // 5. GAP-C2-B2 Case 1: Multi-device 3/3 sets + late early-complete confirm forces completedEarly: false
    await apiRequest(port, "POST", "/api/reset", { scope: "all" });
    const atTarget = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      completedSets: 3,
    });
    assert.equal(atTarget.status, 200);
    const lateEarly = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      completed: true,
      completedEarly: true,
    });
    assert.equal(lateEarly.status, 200);
    assert.equal(lateEarly.json.activityState.completed, true);
    assert.equal(lateEarly.json.activityState.completedEarly, false);

    // 6. GAP-C2-B2 Case 2: Stale PATCH sending both completedSets >= target and completedEarly: true clears completedEarly
    await apiRequest(port, "POST", "/api/reset", { scope: "all" });
    const seededEarly = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      completedSets: 1,
      completed: true,
      completedEarly: true,
    });
    assert.equal(seededEarly.status, 200);
    assert.equal(seededEarly.json.activityState.completedEarly, true);
    const staleBoth = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      completedSets: 3,
      completedEarly: true,
    });
    assert.equal(staleBoth.status, 200);
    assert.equal(staleBoth.json.activityState.completed, true);
    assert.equal(staleBoth.json.activityState.completedEarly, false);

    // 7. GAP-C2-B2 Case 3: Optional activity (fri-1) never persists completedEarly: true
    const optEarly = await apiRequest(port, "PATCH", "/api/activities/fri/fri-1", {
      completed: true,
      completedEarly: true,
    });
    assert.equal(optEarly.status, 200);
    assert.equal(optEarly.json.activityState.completed, true);
    assert.equal(optEarly.json.activityState.completedEarly, false);

    // 8. GAP-C2-B2 Cases 4 & 5: Non-over-set overSetConfirmed (with or without completedSets in body) forced false
    await apiRequest(port, "POST", "/api/reset", { scope: "all" });
    const nonOverNoSets = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      overSetConfirmed: true,
    });
    assert.equal(nonOverNoSets.status, 200);
    assert.equal(nonOverNoSets.json.activityState.completedSets, 0);
    assert.equal(nonOverNoSets.json.activityState.overSetConfirmed, false);

    const nonOverWithSets = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      completedSets: 1,
      overSetConfirmed: true,
    });
    assert.equal(nonOverWithSets.status, 200);
    assert.equal(nonOverWithSets.json.activityState.completedSets, 1);
    assert.equal(nonOverWithSets.json.activityState.overSetConfirmed, false);

    // 9. GAP-C2-B2 Case 6: maxSafeSets boundary & targetSetsOverride: null reset
    // mon-3 has targetSets=3, maxSafeSets=4
    const aboveMaxSafe = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      completedSets: 5,
      targetSetsOverride: 6,
      overSetConfirmed: true,
    });
    assert.equal(aboveMaxSafe.status, 200);
    assert.equal(aboveMaxSafe.json.activityState.overSetConfirmed, true);

    const downToMaxSafe = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      completedSets: 4,
    });
    assert.equal(downToMaxSafe.status, 200);
    assert.equal(downToMaxSafe.json.activityState.overSetConfirmed, false);

    const overCustomTarget = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      completedSets: 2,
      targetSetsOverride: 1,
      overSetConfirmed: true,
    });
    assert.equal(overCustomTarget.status, 200);
    assert.equal(overCustomTarget.json.activityState.overSetConfirmed, true);

    const resetOverrideNull = await apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
      targetSetsOverride: null,
    });
    assert.equal(resetOverrideNull.status, 200);
    assert.equal(resetOverrideNull.json.activityState.targetSetsOverride, null);
    assert.equal(resetOverrideNull.json.activityState.overSetConfirmed, false);
  });
});

// ============================================================================
// Suite 5: Session Logs (POST /api/sessions/log, DELETE /api/sessions/log/:logId)
// ============================================================================
describe("Suite 5: Session Logs (POST & DELETE /api/sessions/log)", () => {
  let tmpDir;
  let app;
  let port;

  before(async () => {
    tmpDir = makeTempDir("stride50-s5-");
    app = createApp({
      dataFile: path.join(tmpDir, "state.json"),
      publicDir: REAL_PUBLIC_DIR,
      host: "127.0.0.1",
      port: 0,
    });
    port = (await app.start()).port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates logs (201), tolerates optional durationMs, reconciles recordedSeconds, and deletes cleanly", async () => {
    const first = await apiRequest(port, "POST", "/api/sessions/log", {
      dayId: "mon",
      activityId: "mon-3",
      startedAt: "2026-12-30T10:00:00.000Z",
      endedAt: "2026-12-30T10:05:00.000Z",
      durationSeconds: 300,
      durationMs: 300_000, // timer.js savedEntry compatibility
      setsCompletedAtLog: 3,
      rpe: 7.5,
      notes: "a".repeat(1000),
    });
    assert.equal(first.status, 201);
    assertApiHeaders(first.headers);
    assert.ok(first.json.entry.id.startsWith("log_"));
    assert.equal(first.json.entry.activityTitle, "Dumbbell Goblet Squat");
    assert.equal(first.json.entry.category, "strength");
    assert.equal(first.json.entry.rpe, 7.5);
    assert.equal(first.json.entry.notes.length, 1000);
    assert.equal(first.json.activityState.recordedSeconds, 300);
    assert.equal(first.json.summary.totalRecordedSeconds, 300);

    const second = await apiRequest(port, "POST", "/api/sessions/log", {
      dayId: "mon",
      activityId: "mon-3",
      startedAt: "2026-12-30T10:10:00.000Z",
      endedAt: "2026-12-30T10:12:00.000Z",
      durationSeconds: 120,
      setsCompletedAtLog: 1,
    });
    assert.equal(second.status, 201);
    assert.equal(second.json.activityState.recordedSeconds, 420);
    assert.equal(second.json.summary.totalRecordedSeconds, 420);

    // Delete first log -> decrements both summary and activityState.recordedSeconds
    const del = await apiRequest(port, "DELETE", `/api/sessions/log/${first.json.entry.id}`);
    assert.equal(del.status, 200);
    assertApiHeaders(del.headers);
    assert.equal(del.json.deletedId, first.json.entry.id);
    assert.equal(del.json.summary.totalRecordedSeconds, 120);

    const st = await apiRequest(port, "GET", "/api/state");
    assert.equal(st.json.activities.mon["mon-3"].recordedSeconds, 120);
    assert.equal(st.json.sessionLogs.length, 1);

    // Deleting again or nonexistent or __proto__ -> 404
    for (const badId of [first.json.entry.id, "log_missing", "__proto__", "constructor"]) {
      const r = await apiRequest(port, "DELETE", `/api/sessions/log/${badId}`);
      assert.equal(r.status, 404);
      assert.equal(r.json.error, "LOG_NOT_FOUND");
    }
  });

  it("enforces strict validation (400) and unknown activity lookup (404 ACTIVITY_NOT_FOUND)", async () => {
    const base = {
      dayId: "mon",
      activityId: "mon-3",
      startedAt: "2026-12-30T10:00:00.000Z",
      endedAt: "2026-12-30T10:02:00.000Z",
      durationSeconds: 120,
      setsCompletedAtLog: 2,
    };

    // Unknown (dayId, activityId) -> 404 ACTIVITY_NOT_FOUND
    const unknownAct = await apiRequest(port, "POST", "/api/sessions/log", {
      ...base,
      dayId: "mon",
      activityId: "does-not-exist",
    });
    assert.equal(unknownAct.status, 404);
    assert.equal(unknownAct.json.error, "ACTIVITY_NOT_FOUND");

    const unknownDay = await apiRequest(port, "POST", "/api/sessions/log", {
      ...base,
      dayId: "funday",
    });
    assert.equal(unknownDay.status, 404);
    assert.equal(unknownDay.json.error, "ACTIVITY_NOT_FOUND");

    // Missing/non-string/invalid bounds -> 400
    const badCases = [
      { ...base, dayId: "" },
      { ...base, dayId: 123 },
      { ...base, activityId: null },
      { ...base, durationSeconds: 0 },
      { ...base, durationSeconds: -5 },
      { ...base, durationSeconds: 43201 },
      { ...base, durationSeconds: 12.5 },
      { ...base, setsCompletedAtLog: -1 },
      { ...base, setsCompletedAtLog: 51 },
      { ...base, rpe: 0 },
      { ...base, rpe: 11 },
      { ...base, notes: "x".repeat(1001) },
      { ...base, startedAt: "2026-02-31T10:00:00.000Z" },
      { ...base, endedAt: "not-a-date" },
      { ...base, startedAt: "2026-12-30T10:05:00.000Z", endedAt: "2026-12-30T10:00:00.000Z" },
      { ...base, extraField: "nope" },
    ];
    for (const payload of badCases) {
      const res = await apiRequest(port, "POST", "/api/sessions/log", payload);
      assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(payload)}`);
    }
  });
});

// ============================================================================
// Suite 6: Rest Day Mode (POST /api/rest-day/:dayId)
// ============================================================================
describe("Suite 6: Rest Day Mode (POST /api/rest-day/:dayId)", () => {
  let tmpDir;
  let dataFile;
  let app;
  let port;

  before(async () => {
    tmpDir = makeTempDir("stride50-s6-");
    dataFile = path.join(tmpDir, "state.json");
    app = createApp({ dataFile, publicDir: REAL_PUBLIC_DIR, host: "127.0.0.1", port: 0 });
    port = (await app.start()).port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("logs Friday rest day checklist, feeling, notes, and completion and persists across restart", async () => {
    const res = await apiRequest(port, "POST", "/api/rest-day/fri", {
      checkedItemIds: ["hydration-electrolytes", "sleep-recovery", "hydration-electrolytes"],
      feeling: "fresh",
      notes: "Legs feel recovered before Saturday long run.",
      completed: true,
    });
    assert.equal(res.status, 200);
    assertApiHeaders(res.headers);
    assert.deepEqual(res.json.restDayState.checkedItemIds, [
      "hydration-electrolytes",
      "sleep-recovery",
    ]);
    assert.equal(res.json.restDayState.feeling, "fresh");
    assert.equal(res.json.restDayState.completed, true);
    assert.ok(res.json.restDayState.completedAt);
    assert.equal(res.json.summary.restDaysLogged, 1);
    assert.equal(res.json.summary.completedDays, 1);
    assert.equal(res.json.summary.pillars.yogaRest.done, 1);

    await app.close();
    app = createApp({ dataFile, publicDir: REAL_PUBLIC_DIR, host: "127.0.0.1", port: 0 });
    port = (await app.start()).port;

    const st = await apiRequest(port, "GET", "/api/state");
    assert.equal(st.json.restDays.fri.completed, true);
    assert.equal(st.json.restDays.fri.feeling, "fresh");
  });

  it("rejects all 6 non-rest days with 400 NOT_A_REST_DAY, unknown days with 404, and bad fields with 400", async () => {
    for (const dayId of ["mon", "tue", "wed", "thu", "sat", "sun"]) {
      const res = await apiRequest(port, "POST", `/api/rest-day/${dayId}`, { completed: true });
      assert.equal(res.status, 400);
      assert.equal(res.json.error, "NOT_A_REST_DAY");
    }

    for (const badDay of ["xyz", "__proto__", "constructor"]) {
      const res = await apiRequest(port, "POST", `/api/rest-day/${badDay}`, { completed: true });
      assert.equal(res.status, 404);
      assert.equal(res.json.error, "DAY_NOT_FOUND");
    }

    const invalidPayloads = [
      {},
      { checkedItemIds: "hydration-electrolytes" },
      { checkedItemIds: ["not-a-valid-checklist-id"] },
      { feeling: "exhausted" },
      { notes: "n".repeat(1001) },
      { completed: "yes" },
      { unexpectedKey: true },
    ];
    for (const payload of invalidPayloads) {
      const res = await apiRequest(port, "POST", "/api/rest-day/fri", payload);
      assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(payload)}`);
    }
  });
});

// ============================================================================
// Suite 7: Preferences, Day Swap Spacing Guardrail & Reset
// ============================================================================
describe("Suite 7: Preferences, Day Swap Guardrail & Reset", () => {
  let tmpDir;
  let app;
  let port;

  before(async () => {
    tmpDir = makeTempDir("stride50-s7-");
    app = createApp({
      dataFile: path.join(tmpDir, "state.json"),
      publicDir: REAL_PUBLIC_DIR,
      host: "127.0.0.1",
      port: 0,
    });
    port = (await app.start()).port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("updates preferences partially and rejects invalid playback rates or types", async () => {
    const res = await apiRequest(port, "PATCH", "/api/preferences", {
      soundEnabled: false,
      defaultPlaybackRate: 0.75,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.preferences, {
      soundEnabled: false,
      hapticsEnabled: true,
      autoStartRest: true,
      defaultPlaybackRate: 0.75,
    });

    for (const bad of [
      {},
      { defaultPlaybackRate: 2 },
      { defaultPlaybackRate: 0 },
      { defaultPlaybackRate: "1" },
      { soundEnabled: "false" },
      { unknownPref: true },
    ]) {
      const r = await apiRequest(port, "PATCH", "/api/preferences", bad);
      assert.equal(r.status, 400);
    }
  });

  it("enforces Masters Spacing Guardrail on day swap (dry-run confirmed=false, commit, live dayOrder)", async () => {
    // Same day -> 400 SAME_DAY_SWAP
    let res = await apiRequest(port, "POST", "/api/schedule/swap", { dayIdA: "mon", dayIdB: "mon" });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, "SAME_DAY_SWAP");

    // Unknown day -> 400
    res = await apiRequest(port, "POST", "/api/schedule/swap", { dayIdA: "mon", dayIdB: "xyz" });
    assert.equal(res.status, 400);

    // Unsafe swap: thu <-> fri places strength immediately before sat Long Run
    // With confirmed: false -> dry-run 200 without mutating dayOrder
    res = await apiRequest(port, "POST", "/api/schedule/swap", {
      dayIdA: "thu",
      dayIdB: "fri",
      confirmed: false,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.swapped, false);
    assert.equal(res.json.requiresConfirmation, true);
    assert.ok(typeof res.json.spacingWarning === "string" && res.json.spacingWarning.length > 0);
    assert.deepEqual(res.json.dayOrder, ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

    // Confirm swap -> commits & updates GET /api/plan
    res = await apiRequest(port, "POST", "/api/schedule/swap", {
      dayIdA: "thu",
      dayIdB: "fri",
      confirmed: true,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.swapped, true);
    assert.equal(res.json.requiresConfirmation, false);
    assert.ok(typeof res.json.spacingWarning === "string");
    assert.deepEqual(res.json.dayOrder, ["mon", "tue", "wed", "fri", "thu", "sat", "sun"]);

    const plan = await apiRequest(port, "GET", "/api/plan");
    assert.equal(plan.json.days[4].id, "thu");
    assert.equal(plan.json.days[4].label, "Friday");

    // Chained swap evaluates against LIVE dayOrder (now thu is at index 4; swapping thu back to index 3 is SAFE!)
    res = await apiRequest(port, "POST", "/api/schedule/swap", {
      dayIdA: "thu",
      dayIdB: "fri",
      confirmed: false,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.swapped, true);
    assert.equal(res.json.spacingWarning, null);
    assert.deepEqual(res.json.dayOrder, ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

    // Safe swap: tue <-> wed
    res = await apiRequest(port, "POST", "/api/schedule/swap", { dayIdA: "tue", dayIdB: "wed" });
    assert.equal(res.status, 200);
    assert.equal(res.json.swapped, true);
    assert.equal(res.json.spacingWarning, null);

    // Adjacent strength swap omitting confirmed commits with warning
    res = await apiRequest(port, "POST", "/api/schedule/swap", { dayIdA: "mon", dayIdB: "tue" });
    assert.equal(res.status, 200);
    assert.equal(res.json.swapped, true);
    assert.ok(typeof res.json.spacingWarning === "string");
  });

  it("resets single day or full week (preserving preferences) cleanly", async () => {
    await apiRequest(port, "PATCH", "/api/activities/mon/mon-1", { completed: true, completedSets: 1 });
    await apiRequest(port, "PATCH", "/api/activities/tue/tue-1", { completed: true, completedSets: 1 });
    await apiRequest(port, "POST", "/api/rest-day/fri", { completed: true, feeling: "normal" });
    await apiRequest(port, "POST", "/api/sessions/log", {
      dayId: "mon",
      activityId: "mon-1",
      startedAt: "2026-12-30T10:00:00.000Z",
      endedAt: "2026-12-30T10:01:00.000Z",
      durationSeconds: 60,
      setsCompletedAtLog: 1,
    });
    await apiRequest(port, "POST", "/api/sessions/log", {
      dayId: "tue",
      activityId: "tue-1",
      startedAt: "2026-12-30T11:00:00.000Z",
      endedAt: "2026-12-30T11:02:00.000Z",
      durationSeconds: 120,
      setsCompletedAtLog: 1,
    });

    // Reset only Monday
    let res = await apiRequest(port, "POST", "/api/reset", { scope: "day", dayId: "mon" });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, "reset");
    assert.equal(res.json.state.activities.mon["mon-1"].completed, false);
    assert.equal(res.json.state.activities.tue["tue-1"].completed, true);
    assert.equal(res.json.state.restDays.fri.completed, true);
    assert.equal(res.json.state.summary.totalRecordedSeconds, 120);

    // Reset Friday -> clears restDays.fri
    res = await apiRequest(port, "POST", "/api/reset", { scope: "day", dayId: "fri" });
    assert.equal(res.status, 200);
    assert.equal(res.json.state.restDays.fri.completed, false);
    assert.equal(res.json.state.activities.tue["tue-1"].completed, true);

    // Full reset with EMPTY body -> resets everything & dayOrder, preserves preferences!
    res = await rawRequest({ port, method: "POST", path: "/api/reset" });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, "reset");
    assert.deepEqual(res.json.state.dayOrder, ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
    assert.equal(res.json.state.summary.completedActivities, 0);
    assert.equal(res.json.state.summary.totalRecordedSeconds, 0);
    assert.equal(res.json.state.preferences.soundEnabled, false);
    assert.equal(res.json.state.preferences.defaultPlaybackRate, 0.75);

    // Invalid reset payloads -> 400
    for (const bad of [
      { scope: "week" },
      { scope: "day" },
      { scope: "day", dayId: "invalid" },
      { scope: "all", dayId: "mon" },
    ]) {
      const r = await apiRequest(port, "POST", "/api/reset", bad);
      assert.equal(r.status, 400);
    }
  });
});

// ============================================================================
// Suite 8: API Hardening, 64 KB Limit & Prototype-Pollution Defense
// ============================================================================
describe("Suite 8: API Hardening, 64 KB Cap & Prototype Pollution Defense", () => {
  let tmpDir;
  let app;
  let port;

  before(async () => {
    tmpDir = makeTempDir("stride50-s8-");
    app = createApp({
      dataFile: path.join(tmpDir, "state.json"),
      publicDir: REAL_PUBLIC_DIR,
      host: "127.0.0.1",
      port: 0,
    });
    port = (await app.start()).port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns 404 JSON on unknown /api paths and 405 JSON + Allow on wrong methods", async () => {
    for (const p of ["/api", "/api/nope", "/api/health/extra"]) {
      const r = await apiRequest(port, "GET", p);
      assert.equal(r.status, 404);
      assertApiHeaders(r.headers);
      assert.equal(r.json.error, "NOT_FOUND");
    }

    const delHealth = await apiRequest(port, "DELETE", "/api/health");
    assert.equal(delHealth.status, 405);
    assertApiHeaders(delHealth.headers);
    assert.equal(delHealth.headers.allow, "GET, HEAD");

    const getReset = await apiRequest(port, "GET", "/api/reset");
    assert.equal(getReset.status, 405);
    assert.equal(getReset.headers.allow, "POST");
  });

  it("rejects malformed JSON, non-object JSON roots, and prototype-pollution payloads safely", async () => {
    for (const raw of ["{bad", "[]", "null", '"hello"', "42", ""]) {
      const r = await apiRequest(port, "PATCH", "/api/preferences", raw);
      assert.equal(r.status, 400);
      assertApiHeaders(r.headers);
    }

    const proto1 = await apiRequest(
      port,
      "PATCH",
      "/api/preferences",
      '{"__proto__":{"polluted":true},"soundEnabled":true}'
    );
    assert.equal(proto1.status, 400);
    assert.equal(proto1.json.error, "FORBIDDEN_KEY");
    assert.equal(({}).polluted, undefined);

    const proto2 = await apiRequest(
      port,
      "POST",
      "/api/sessions/log",
      '{"dayId":"mon","activityId":"mon-1","constructor":{"prototype":{"polluted2":true}}}'
    );
    assert.equal(proto2.status, 400);
    assert.equal(proto2.json.error, "FORBIDDEN_KEY");
    assert.equal(({}).polluted2, undefined);
  });

  it("handles deeply nested <64 KiB JSON (5,000-12,000 levels, clean & leaf __proto__) with 400, never 500", async () => {
    // Direct iterative stack verification at 6,000 levels
    const deepCleanObj = JSON.parse('{"a":'.repeat(6000) + "1" + "}".repeat(6000));
    assert.equal(hasForbiddenKeysDeep(deepCleanObj), false);
    const deepProtoArr = JSON.parse(
      "[".repeat(6000) + '{"constructor":{"prototype":{}}}' + "]".repeat(6000)
    );
    assert.equal(hasForbiddenKeysDeep(deepProtoArr), true);

    // Programmatic arrays with attached own forbidden keys (or nested objects under own props)
    assert.equal(hasForbiddenKeysDeep([1, "a", { ok: true }]), false);
    const arrWithCtor = [1, 2];
    arrWithCtor.constructor = {};
    assert.equal(hasForbiddenKeysDeep(arrWithCtor), true);
    assert.equal(hasForbiddenKeysDeep({ nested: arrWithCtor }), true);

    const arrWithPrototype = [];
    arrWithPrototype.prototype = {};
    assert.equal(hasForbiddenKeysDeep(arrWithPrototype), true);

    const arrWithDunderProto = [];
    Object.defineProperty(arrWithDunderProto, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    assert.equal(hasForbiddenKeysDeep(arrWithDunderProto), true);

    const arrWithNestedProp = [];
    arrWithNestedProp.meta = { constructor: {} };
    assert.equal(hasForbiddenKeysDeep(arrWithNestedProp), true);

    // 5,000 nested arrays inside an object (10,007 bytes < 64 KiB) -> 400 UNKNOWN_FIELD
    const nestedArrInObj = '{"a":' + "[".repeat(5000) + "]".repeat(5000) + "}";
    const r1 = await apiRequest(port, "PATCH", "/api/preferences", nestedArrInObj);
    assert.equal(r1.status, 400);
    assertApiHeaders(r1.headers);
    assert.equal(r1.json.error, "UNKNOWN_FIELD");

    // 12,000 nested top-level arrays (24,000 bytes < 64 KiB) -> 400 INVALID_BODY
    const nestedArrays = "[".repeat(12000) + "]".repeat(12000);
    const r2 = await apiRequest(port, "PATCH", "/api/preferences", nestedArrays);
    assert.equal(r2.status, 400);
    assert.equal(r2.json.error, "INVALID_BODY");

    // 10,000 nested objects (60,001 bytes < 64 KiB) -> 400 UNKNOWN_FIELD
    const nestedObjects = '{"a":'.repeat(10000) + "1" + "}".repeat(10000);
    assert.ok(Buffer.byteLength(nestedObjects, "utf8") < 65536);
    const r3 = await apiRequest(port, "PATCH", "/api/preferences", nestedObjects);
    assert.equal(r3.status, 400);
    assert.equal(r3.json.error, "UNKNOWN_FIELD");

    // 5,000 nested objects with leaf "__proto__" (30,031 bytes < 64 KiB) -> 400 FORBIDDEN_KEY
    const nestedProto =
      '{"a":'.repeat(5000) + '{"__proto__":{"pwnDeepApi":true}}' + "}".repeat(5000);
    const r4 = await apiRequest(port, "PATCH", "/api/preferences", nestedProto);
    assert.equal(r4.status, 400);
    assert.equal(r4.json.error, "FORBIDDEN_KEY");
    assert.equal(({}).pwnDeepApi, undefined);
  });

  it("enforces exact 65536-byte boundary (fixed Content-Length, multi-byte UTF-8, and chunked)", async () => {
    // Exactly 65536 bytes -> MUST NOT be 413 (returns 400 because notes > 1000, proving 65536 bytes passed body cap!)
    const prefix = '{"notes":"';
    const suffix = '"}';
    const exact64k = prefix + "a".repeat(65536 - prefix.length - suffix.length) + suffix;
    assert.equal(Buffer.byteLength(exact64k, "utf8"), 65536);
    const res64k = await apiRequest(port, "POST", "/api/rest-day/fri", exact64k);
    assert.notEqual(res64k.status, 413);
    assert.equal(res64k.status, 400);

    // 65537 bytes ASCII (fixed Content-Length) -> 413
    const over64k = prefix + "a".repeat(65537 - prefix.length - suffix.length) + suffix;
    assert.equal(Buffer.byteLength(over64k, "utf8"), 65537);
    const resOver = await apiRequest(port, "POST", "/api/rest-day/fri", over64k);
    assert.equal(resOver.status, 413);
    assertApiHeaders(resOver.headers);
    assert.equal(resOver.json.error, "PAYLOAD_TOO_LARGE");

    // Multi-byte UTF-8: 22000 "€" chars = 22012 JS chars (<65536) but 66012 UTF-8 bytes (>65536) -> 413
    const utf8Over = prefix + "€".repeat(22000) + suffix;
    assert.ok(utf8Over.length < 65536);
    assert.ok(Buffer.byteLength(utf8Over, "utf8") > 65536);
    const resUtf8 = await apiRequest(port, "POST", "/api/rest-day/fri", utf8Over);
    assert.equal(resUtf8.status, 413);
    assert.equal(resUtf8.json.error, "PAYLOAD_TOO_LARGE");

    // Chunked transfer-encoding without Content-Length (> 64 KB) -> 413 without ECONNRESET
    const resChunked = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/api/rest-day/fri",
          headers: {
            "Content-Type": "application/json",
            "Transfer-Encoding": "chunked",
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(text) });
          });
        }
      );
      req.on("error", reject);
      req.write(prefix);
      for (let i = 0; i < 66; i += 1) {
        req.write("b".repeat(1024));
      }
      req.end(suffix);
    });
    assert.equal(resChunked.status, 413);
    assert.equal(resChunked.json.error, "PAYLOAD_TOO_LARGE");
  });

  it("rejects invalid/truncated/overlong/surrogate UTF-8 and accepts valid BOM & split-chunk UTF-8 (GAP-B2, GAP-C2-B1)", async () => {
    const invalidBytes = Buffer.concat([
      Buffer.from('{"notes":"hello '),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}'),
    ]);
    const truncBytes = Buffer.concat([
      Buffer.from('{"notes":"dash '),
      Buffer.from([0xe2, 0x80]),
      Buffer.from('"}'),
    ]);
    const truncBomBytes = Buffer.concat([Buffer.from([0xef, 0xbb]), Buffer.from('{"notes":"bad"}')]);
    const overlongBytes = Buffer.concat([
      Buffer.from('{"notes":"over '),
      Buffer.from([0xc0, 0xaf]),
      Buffer.from('"}'),
    ]);
    const loneSurrogateBytes = Buffer.concat([
      Buffer.from('{"notes":"surr '),
      Buffer.from([0xed, 0xa0, 0x80]),
      Buffer.from('"}'),
    ]);

    for (const payload of [
      invalidBytes,
      truncBytes,
      truncBomBytes,
      overlongBytes,
      loneSurrogateBytes,
    ]) {
      const r1 = await apiRequest(port, "POST", "/api/rest-day/fri", payload);
      assert.equal(r1.status, 400);
      assertApiHeaders(r1.headers);
      assert.equal(r1.json.error, "INVALID_JSON");
    }

    const sessionInvalid = Buffer.concat([
      Buffer.from(
        '{"dayId":"mon","activityId":"mon-3","startedAt":"2026-12-30T10:00:00.000Z","endedAt":"2026-12-30T10:01:00.000Z","durationSeconds":60,"setsCompletedAtLog":1,"notes":"bad '
      ),
      Buffer.from([0xe2, 0x80]),
      Buffer.from('"}'),
    ]);
    const r2 = await apiRequest(port, "POST", "/api/sessions/log", sessionInvalid);
    assert.equal(r2.status, 400);
    assertApiHeaders(r2.headers);
    assert.equal(r2.json.error, "INVALID_JSON");

    // Shared decoder must immediately succeed on valid multi-byte UTF-8 right after TypeError rejections
    const recoveredUtf8 = await apiRequest(port, "POST", "/api/rest-day/fri", {
      notes: "Recovered 🏃 café",
    });
    assert.equal(recoveredUtf8.status, 200);
    assert.equal(recoveredUtf8.json.restDayState.notes, "Recovered 🏃 café");

    // Valid UTF-8 BOM JSON split across TCP chunks ([0..2] + [2..]) -> 200 and strips BOM cleanly
    const bomPayload = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('{"notes":"BOM split 🏃"}', "utf8"),
    ]);
    const bomRes = await rawTcpChunkedBodyRequest(port, "POST", "/api/rest-day/fri", [
      bomPayload.subarray(0, 2),
      bomPayload.subarray(2),
    ]);
    assert.equal(bomRes.status, 200);
    assert.equal(bomRes.json.restDayState.notes, "BOM split 🏃");

    // Embedded U+FEFF inside JSON string value is preserved verbatim
    const embeddedFeff = await apiRequest(
      port,
      "POST",
      "/api/rest-day/fri",
      Buffer.from('{"notes":"a\uFEFFb"}', "utf8")
    );
    assert.equal(embeddedFeff.status, 200);
    assert.equal(embeddedFeff.json.restDayState.notes, "a\uFEFFb");

    // Valid multi-byte UTF-8 (emoji + CJK + accented) split 1 byte per TCP chunk -> 200 exact round-trip
    const multiByteNote = "Run 🏃‍♀️🔥 半程马拉松 café";
    const multiByteBuf = Buffer.from(JSON.stringify({ notes: multiByteNote }), "utf8");
    const oneByteChunks = Array.from({ length: multiByteBuf.length }, (_, i) =>
      multiByteBuf.subarray(i, i + 1)
    );
    const splitRes = await rawTcpChunkedBodyRequest(
      port,
      "POST",
      "/api/rest-day/fri",
      oneByteChunks
    );
    assert.equal(splitRes.status, 200);
    assert.equal(splitRes.json.restDayState.notes, multiByteNote);

    // Clean up notes for clean state invariant
    await apiRequest(port, "POST", "/api/reset", { scope: "all" });
    const st = await apiRequest(port, "GET", "/api/state");
    assert.equal(st.json.restDays.fri.notes, "");
    assert.equal(st.json.sessionLogs.length, 0);
  });
});

// ============================================================================
// Suite 9: Atomic Store, Concurrency Storm, Corrupt Recovery & Graceful Shutdown
// ============================================================================
describe("Suite 9: Atomic Store, Concurrency Storm & Corrupt-File Recovery", () => {
  let tmpDir;

  before(() => {
    tmpDir = makeTempDir("stride50-s9-");
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("auto-creates nested parent dirs, enforces structuredClone isolation, and leaves zero .tmp files", async () => {
    const nestedFile = path.join(tmpDir, "deep", "nested", "user-state.json");
    const store = createStore({ dataFile: nestedFile, logger: { warn() {}, error() {} } });
    const s1 = await store.init();
    s1.preferences.soundEnabled = false;
    s1.dayOrder.reverse();

    const s2 = await store.getState();
    assert.equal(s2.preferences.soundEnabled, true);
    assert.deepEqual(s2.dayOrder, ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

    const files = fs.readdirSync(path.dirname(nestedFile));
    assert.deepEqual(files, ["user-state.json"]);
  });

  it("handles 30 parallel concurrent mutations with zero lost updates and zero .tmp leftovers", async () => {
    const dir = path.join(tmpDir, "storm");
    const dataFile = path.join(dir, "user-state.json");
    const app = createApp({ dataFile, publicDir: REAL_PUBLIC_DIR, host: "127.0.0.1", port: 0 });
    const { port } = await app.start();

    try {
      const promises = [];
      for (let i = 0; i < 20; i += 1) {
        promises.push(
          apiRequest(port, "POST", "/api/sessions/log", {
            dayId: "mon",
            activityId: "mon-3",
            startedAt: "2026-12-30T09:00:00.000Z",
            endedAt: "2026-12-30T09:01:00.000Z",
            durationSeconds: 30,
            setsCompletedAtLog: 1,
          })
        );
      }
      for (let i = 1; i <= 7; i += 1) {
        promises.push(
          apiRequest(port, "PATCH", `/api/activities/mon/mon-${i}`, {
            completed: true,
            completedSets: 1,
          })
        );
      }
      for (let i = 1; i <= 3; i += 1) {
        promises.push(
          apiRequest(port, "PATCH", `/api/activities/tue/tue-${i}`, {
            completed: true,
            completedSets: 1,
          })
        );
      }

      const results = await Promise.all(promises);
      assert.equal(results.length, 30);
      for (const r of results) {
        assert.ok(r.status === 200 || r.status === 201, `Unexpected status ${r.status}`);
      }

      const st = await apiRequest(port, "GET", "/api/state");
      assert.equal(st.json.sessionLogs.length, 20);
      assert.equal(st.json.summary.totalRecordedSeconds, 600);
      assert.equal(st.json.activities.mon["mon-3"].recordedSeconds, 600);
      assert.equal(st.json.summary.completedActivities, 10);
      assert.equal(st.json.summary.completedDays, 1); // all 7 of mon complete

      const onDisk = JSON.parse(fs.readFileSync(dataFile, "utf8"));
      assert.equal(onDisk.sessionLogs.length, 20);
      assert.deepEqual(fs.readdirSync(dir), ["user-state.json"]);
    } finally {
      // Also verify idempotent concurrent close()
      await Promise.all([app.close(), app.close()]);
    }
  });

  it("recovers cleanly from all corrupt file variants and preserves distinct forensic backups", async () => {
    const variants = [
      ["truncated", "{bad json"],
      ["empty", ""],
      ["array", "[]"],
      ["wrong-version", JSON.stringify({ ...createInitialState(), schemaVersion: 99 })],
      [
        "proto-polluted",
        '{"schemaVersion":1,"weekStartIso":"2026-12-28","updatedAt":"2026-12-30T00:00:00.000Z","dayOrder":["mon","tue","wed","thu","fri","sat","sun"],"__proto__":{"pwnDisk":1},"preferences":{},"activities":{},"restDays":{},"sessionLogs":[]}',
      ],
    ];

    for (const [label, content] of variants) {
      const dir = path.join(tmpDir, `corrupt-${label}`);
      fs.mkdirSync(dir, { recursive: true });
      const dataFile = path.join(dir, "user-state.json");
      fs.writeFileSync(dataFile, content, "utf8");

      const store = createStore({ dataFile, logger: { warn() {}, error() {} } });
      const recovered = await store.init();
      assert.equal(recovered.schemaVersion, 1);
      assert.equal(recovered.summary.totalRequiredActivities, 35);
      assert.equal(({}).pwnDisk, undefined);

      const entries = fs.readdirSync(dir);
      assert.ok(entries.includes("user-state.json"));
      const backups = entries.filter((f) => f.startsWith("user-state.json.corrupt."));
      assert.equal(backups.length, 1, `Expected 1 corrupt backup for ${label}`);
    }

    // Rapid double-corruption creates 2 distinct backup files without clobbering
    const doubleDir = path.join(tmpDir, "corrupt-double");
    fs.mkdirSync(doubleDir, { recursive: true });
    const doubleFile = path.join(doubleDir, "user-state.json");
    fs.writeFileSync(doubleFile, "{corrupt1", "utf8");
    const store1 = createStore({ dataFile: doubleFile, logger: { warn() {}, error() {} } });
    await store1.init();

    fs.writeFileSync(doubleFile, "{corrupt2", "utf8");
    const store2 = createStore({ dataFile: doubleFile, logger: { warn() {}, error() {} } });
    await store2.init();

    const backups = fs
      .readdirSync(doubleDir)
      .filter((f) => f.startsWith("user-state.json.corrupt."));
    assert.equal(backups.length, 2);
  });

  it("recovers cleanly from deeply nested corrupt state files and handles min-Date updatedAt + flush() drain loop", async () => {
    const deepCorruptVariants = [
      ["deep-arrays", "[".repeat(12000) + "]".repeat(12000)],
      ["deep-objects", '{"a":'.repeat(10000) + "1" + "}".repeat(10000)],
      [
        "deep-proto",
        '{"a":'.repeat(5000) + '{"__proto__":{"pwnDiskDeep":true}}' + "}".repeat(5000),
      ],
    ];

    for (const [label, content] of deepCorruptVariants) {
      const dir = path.join(tmpDir, `corrupt-${label}`);
      fs.mkdirSync(dir, { recursive: true });
      const dataFile = path.join(dir, "user-state.json");
      fs.writeFileSync(dataFile, content, "utf8");

      const store = createStore({ dataFile, logger: { warn() {}, error() {} } });
      const recovered = await store.init();
      assert.equal(recovered.schemaVersion, 1);
      assert.equal(({}).pwnDiskDeep, undefined);

      const backups = fs.readdirSync(dir).filter((f) => f.startsWith("user-state.json.corrupt."));
      assert.equal(backups.length, 1, `Expected 1 corrupt backup for ${label}`);
    }

    // Valid persisted state with JS min-Date updatedAt loads cleanly without throwing RangeError
    const minDateDir = path.join(tmpDir, "min-date-state");
    fs.mkdirSync(minDateDir, { recursive: true });
    const minDateFile = path.join(minDateDir, "user-state.json");
    fs.writeFileSync(
      minDateFile,
      JSON.stringify({
        schemaVersion: 1,
        weekStartIso: "2026-03-02",
        updatedAt: "-271821-04-20T00:00:00Z",
        dayOrder: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
        preferences: {
          soundEnabled: false,
          hapticsEnabled: true,
          autoStartRest: true,
          defaultPlaybackRate: 1,
        },
        activities: {},
        restDays: {},
        sessionLogs: [],
      }),
      "utf8"
    );
    const minDateStore = createStore({ dataFile: minDateFile, logger: { warn() {}, error() {} } });
    const loadedMinDate = await minDateStore.init();
    assert.equal(loadedMinDate.weekStartIso, "2026-03-02");
    assert.equal(loadedMinDate.updatedAt, "-271821-04-20T00:00:00Z");
    assert.equal(loadedMinDate.preferences.soundEnabled, false);
    assert.deepEqual(fs.readdirSync(minDateDir), ["user-state.json"]);

    // store.flush() drains writes enqueued while flush() is already awaiting
    const flushFile = path.join(tmpDir, "flush-drain", "user-state.json");
    const flushStore = createStore({ dataFile: flushFile, logger: { warn() {}, error() {} } });
    await flushStore.init();

    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let secondCommitted = false;

    const firstUpdate = flushStore.update(async (draft) => {
      await firstGate;
      draft.preferences.soundEnabled = false;
    });

    const flushPromise = flushStore.flush();
    // Enqueue a second write AFTER flush() has already started awaiting queueTail
    const secondUpdate = flushStore.update((draft) => {
      draft.preferences.hapticsEnabled = false;
      secondCommitted = true;
    });

    releaseFirst();
    await flushPromise;
    assert.equal(secondCommitted, true, "flush() must drain writes enqueued while awaiting");
    await Promise.all([firstUpdate, secondUpdate]);

    const onDisk = JSON.parse(fs.readFileSync(flushFile, "utf8"));
    assert.equal(onDisk.preferences.soundEnabled, false);
    assert.equal(onDisk.preferences.hapticsEnabled, false);
  });

  it("triggers corrupt-file recovery on truncated UTF-8 and duplicate sessionLogs[].id in DATA_FILE (GAP-B2, GAP-B3)", async () => {
    // 1. Truncated UTF-8 inside valid JSON notes field
    const utf8Dir = path.join(tmpDir, "corrupt-trunc-utf8");
    fs.mkdirSync(utf8Dir, { recursive: true });
    const utf8File = path.join(utf8Dir, "user-state.json");
    const baseState = createInitialState();
    baseState.restDays.fri.notes = "__MARKER__";
    const jsonTemplate = JSON.stringify(baseState);
    const [head, tail] = jsonTemplate.split("__MARKER__");
    fs.writeFileSync(
      utf8File,
      Buffer.concat([Buffer.from(head, "utf8"), Buffer.from([0xe2, 0x80]), Buffer.from(tail, "utf8")])
    );

    const utf8Store = createStore({ dataFile: utf8File, logger: { warn() {}, error() {} } });
    const utf8Recovered = await utf8Store.init();
    assert.equal(utf8Recovered.schemaVersion, 1);
    assert.equal(utf8Recovered.restDays.fri.notes, "");
    const utf8Backups = fs
      .readdirSync(utf8Dir)
      .filter((f) => f.startsWith("user-state.json.corrupt."));
    assert.equal(utf8Backups.length, 1);

    // 2. Duplicate sessionLogs[].id on disk
    const dupDir = path.join(tmpDir, "corrupt-dup-log-ids");
    fs.mkdirSync(dupDir, { recursive: true });
    const dupFile = path.join(dupDir, "user-state.json");
    const dupState = createInitialState();
    const dupEntry = {
      id: "dup-log-id-001",
      dayId: "mon",
      activityId: "mon-3",
      activityTitle: "Dumbbell Goblet Squat",
      category: "strength",
      startedAt: "2026-12-30T10:00:00.000Z",
      endedAt: "2026-12-30T10:01:00.000Z",
      durationSeconds: 60,
      setsCompletedAtLog: 1,
      rpe: null,
      notes: "",
      loggedAt: "2026-12-30T10:01:00.000Z",
    };
    dupState.sessionLogs = [dupEntry, { ...dupEntry }];
    fs.writeFileSync(dupFile, JSON.stringify(dupState), "utf8");

    const dupStore = createStore({ dataFile: dupFile, logger: { warn() {}, error() {} } });
    const dupRecovered = await dupStore.init();
    assert.equal(dupRecovered.schemaVersion, 1);
    assert.deepEqual(dupRecovered.sessionLogs, []);
    const dupBackups = fs
      .readdirSync(dupDir)
      .filter((f) => f.startsWith("user-state.json.corrupt."));
    assert.equal(dupBackups.length, 1);

    // 3. GAP-C2-B1: Valid UTF-8 BOM DATA_FILE loads cleanly (0 .corrupt.* backups, preserves preferences & notes)
    const bomDir = path.join(tmpDir, "valid-bom-datafile");
    fs.mkdirSync(bomDir, { recursive: true });
    const bomFile = path.join(bomDir, "user-state.json");
    const bomState = createInitialState();
    bomState.preferences.soundEnabled = false;
    bomState.restDays.fri.notes = "BOM saved 🏃";
    fs.writeFileSync(
      bomFile,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(bomState), "utf8")])
    );

    const bomStore = createStore({ dataFile: bomFile, logger: { warn() {}, error() {} } });
    const bomLoaded = await bomStore.init();
    assert.equal(bomLoaded.preferences.soundEnabled, false);
    assert.equal(bomLoaded.restDays.fri.notes, "BOM saved 🏃");
    assert.deepEqual(
      fs.readdirSync(bomDir).filter((f) => f.startsWith("user-state.json.corrupt.")),
      []
    );

    // 4. GAP-C2-B1 & GAP-C2-B3: Truncated BOM, overlong UTF-8, lone surrogate, whitespace & non-string log IDs -> .corrupt.*
    const extraCorruptCases = [
      {
        name: "trunc-bom",
        bytes: Buffer.concat([
          Buffer.from([0xef, 0xbb]),
          Buffer.from(JSON.stringify(createInitialState()), "utf8"),
        ]),
      },
      {
        name: "overlong-utf8",
        bytes: Buffer.concat([
          Buffer.from(head, "utf8"),
          Buffer.from([0xc0, 0xaf]),
          Buffer.from(tail, "utf8"),
        ]),
      },
      {
        name: "lone-surrogate-utf8",
        bytes: Buffer.concat([
          Buffer.from(head, "utf8"),
          Buffer.from([0xed, 0xa0, 0x80]),
          Buffer.from(tail, "utf8"),
        ]),
      },
      {
        name: "whitespace-log-id",
        bytes: Buffer.from(
          JSON.stringify({
            ...createInitialState(),
            sessionLogs: [{ ...dupEntry, id: "   \t " }],
          }),
          "utf8"
        ),
      },
      {
        name: "non-string-log-id",
        bytes: Buffer.from(
          JSON.stringify({
            ...createInitialState(),
            sessionLogs: [{ ...dupEntry, id: 123 }],
          }),
          "utf8"
        ),
      },
    ];

    for (const tc of extraCorruptCases) {
      const cDir = path.join(tmpDir, `corrupt-${tc.name}`);
      fs.mkdirSync(cDir, { recursive: true });
      const cFile = path.join(cDir, "user-state.json");
      fs.writeFileSync(cFile, tc.bytes);
      const cStore = createStore({ dataFile: cFile, logger: { warn() {}, error() {} } });
      const cRecovered = await cStore.init();
      assert.equal(cRecovered.schemaVersion, 1, `${tc.name}: expected schemaVersion 1`);
      assert.deepEqual(cRecovered.sessionLogs, [], `${tc.name}: expected empty sessionLogs`);
      const cBackups = fs
        .readdirSync(cDir)
        .filter((f) => f.startsWith("user-state.json.corrupt."));
      assert.equal(cBackups.length, 1, `${tc.name}: expected 1 .corrupt.* backup`);
    }

    // 5. GAP-C2-B2: Persisted disk load normalizes contradictory completedEarly/overSetConfirmed invariants
    const normDir = path.join(tmpDir, "normalize-persisted-flags");
    fs.mkdirSync(normDir, { recursive: true });
    const normFile = path.join(normDir, "user-state.json");
    const normState = createInitialState();
    // Contradictory: completed=false + completedEarly=true, completedSets=0 + overSetConfirmed=true
    normState.activities.mon["mon-3"].completed = false;
    normState.activities.mon["mon-3"].completedEarly = true;
    normState.activities.mon["mon-3"].completedSets = 0;
    normState.activities.mon["mon-3"].overSetConfirmed = true;
    // Contradictory: all 3/3 sets done yet completedEarly=true & overSetConfirmed=true
    normState.activities.mon["mon-4"].completed = true;
    normState.activities.mon["mon-4"].completedEarly = true;
    normState.activities.mon["mon-4"].completedSets = 3;
    normState.activities.mon["mon-4"].overSetConfirmed = true;
    // Contradictory: optional fri-1 cannot be completedEarly
    normState.activities.fri["fri-1"].completed = true;
    normState.activities.fri["fri-1"].completedEarly = true;
    normState.activities.fri["fri-1"].completedSets = 0;
    // Legitimate: tue-4 (targetSets=2, maxSafeSets=3) at 4 sets > maxSafeSets preserves overSetConfirmed=true
    normState.activities.tue["tue-4"].completedSets = 4;
    normState.activities.tue["tue-4"].targetSetsOverride = 5;
    normState.activities.tue["tue-4"].overSetConfirmed = true;
    // Legitimate: mon-5 (targetSets=3) at 1/3 sets completed preserves completedEarly=true
    normState.activities.mon["mon-5"].completed = true;
    normState.activities.mon["mon-5"].completedEarly = true;
    normState.activities.mon["mon-5"].completedSets = 1;
    fs.writeFileSync(normFile, JSON.stringify(normState), "utf8");

    const normStore = createStore({ dataFile: normFile, logger: { warn() {}, error() {} } });
    const normLoaded = await normStore.init();
    assert.deepEqual(
      fs.readdirSync(normDir).filter((f) => f.startsWith("user-state.json.corrupt.")),
      []
    );
    assert.equal(normLoaded.activities.mon["mon-3"].completedEarly, false);
    assert.equal(normLoaded.activities.mon["mon-3"].overSetConfirmed, false);
    assert.equal(normLoaded.activities.mon["mon-4"].completedEarly, false);
    assert.equal(normLoaded.activities.mon["mon-4"].overSetConfirmed, false);
    assert.equal(normLoaded.activities.fri["fri-1"].completedEarly, false);
    assert.equal(normLoaded.activities.tue["tue-4"].overSetConfirmed, true);
    assert.equal(normLoaded.activities.mon["mon-5"].completedEarly, true);
  });

  it("recovers queueTail cleanly across concurrent sync/async throwing updates and read-only dir write failures (GAP-C2-B3)", async () => {
    // 1. Concurrent sync & async throwing store.update() calls never wedge sibling updates
    const throwDir = path.join(tmpDir, "queue-throw-recovery");
    const throwFile = path.join(throwDir, "user-state.json");
    const throwStore = createStore({ dataFile: throwFile, logger: { warn() {}, error() {} } });
    await throwStore.init();

    const [u1, u2, u3, u4, u5] = await Promise.allSettled([
      throwStore.update((draft) => {
        draft.preferences.soundEnabled = false;
      }),
      throwStore.update(() => {
        throw new Error("sync mutator boom");
      }),
      throwStore.update(async () => {
        await Promise.resolve();
        throw new Error("async mutator boom");
      }),
      throwStore.update((draft) => {
        draft.preferences.hapticsEnabled = false;
      }),
      throwStore.update((draft) => {
        draft.preferences.autoStartRest = false;
      }),
    ]);

    assert.equal(u1.status, "fulfilled");
    assert.equal(u2.status, "rejected");
    assert.match(u2.reason.message, /sync mutator boom/);
    assert.equal(u3.status, "rejected");
    assert.match(u3.reason.message, /async mutator boom/);
    assert.equal(u4.status, "fulfilled");
    assert.equal(u5.status, "fulfilled");

    const afterThrows = await throwStore.getState();
    assert.equal(afterThrows.preferences.soundEnabled, false);
    assert.equal(afterThrows.preferences.hapticsEnabled, false);
    assert.equal(afterThrows.preferences.autoStartRest, false);
    const onDiskThrows = JSON.parse(fs.readFileSync(throwFile, "utf8"));
    assert.equal(onDiskThrows.preferences.soundEnabled, false);
    assert.equal(onDiskThrows.preferences.hapticsEnabled, false);
    assert.equal(onDiskThrows.preferences.autoStartRest, false);

    // 2. Read-only directory write failure leaves in-memory state unmodified and recovers after chmod 0755
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const roDir = path.join(tmpDir, "readonly-write-fail");
      const roFile = path.join(roDir, "user-state.json");
      const roStore = createStore({ dataFile: roFile, logger: { warn() {}, error() {} } });
      await roStore.init();
      await roStore.update((draft) => {
        draft.preferences.soundEnabled = false;
      });

      fs.chmodSync(roDir, 0o555);
      try {
        await assert.rejects(
          () =>
            roStore.update((draft) => {
              draft.preferences.hapticsEnabled = false;
            }),
          (err) => err && (err.code === "EACCES" || err.code === "EPERM")
        );
        // In-memory state must NOT have been mutated by failed write
        const afterFailState = await roStore.getState();
        assert.equal(afterFailState.preferences.soundEnabled, false);
        assert.equal(afterFailState.preferences.hapticsEnabled, true);
      } finally {
        fs.chmodSync(roDir, 0o755);
      }

      // Queue remains healthy and subsequent updates succeed after restoring write permission
      await roStore.update((draft) => {
        draft.preferences.autoStartRest = false;
      });
      const recoveredState = await roStore.getState();
      assert.equal(recoveredState.preferences.autoStartRest, false);
      assert.equal(recoveredState.preferences.hapticsEnabled, true);
      const roDisk = JSON.parse(fs.readFileSync(roFile, "utf8"));
      assert.equal(roDisk.preferences.soundEnabled, false);
      assert.equal(roDisk.preferences.hapticsEnabled, true);
      assert.equal(roDisk.preferences.autoStartRest, false);
    }
  });

  it("handles 20-way same-activity contention, 15-way parallel duplicate DELETE, and cross-device reset races cleanly", async () => {
    const dir = path.join(tmpDir, "contention-races");
    const dataFile = path.join(dir, "user-state.json");
    const app = createApp({ dataFile, publicDir: REAL_PUBLIC_DIR, host: "127.0.0.1", port: 0 });
    const { port } = await app.start();

    try {
      // Seed 5 logs on mon/mon-3
      const seededIds = [];
      for (let i = 0; i < 5; i += 1) {
        const created = await apiRequest(port, "POST", "/api/sessions/log", {
          dayId: "mon",
          activityId: "mon-3",
          startedAt: "2026-12-30T09:00:00.000Z",
          endedAt: "2026-12-30T09:00:15.000Z",
          durationSeconds: 15,
          setsCompletedAtLog: 1,
        });
        assert.equal(created.status, 201);
        seededIds.push(created.json.entry.id);
      }

      // 20-way concurrent mixed PATCH + POST + DELETE on mon/mon-3
      const mixedOps = [];
      for (let i = 0; i < 8; i += 1) {
        mixedOps.push(
          apiRequest(port, "PATCH", "/api/activities/mon/mon-3", {
            completedSets: (i % 3) + 1,
          })
        );
      }
      for (let i = 0; i < 7; i += 1) {
        mixedOps.push(
          apiRequest(port, "POST", "/api/sessions/log", {
            dayId: "mon",
            activityId: "mon-3",
            startedAt: "2026-12-30T09:10:00.000Z",
            endedAt: "2026-12-30T09:10:20.000Z",
            durationSeconds: 20,
            setsCompletedAtLog: 2,
          })
        );
      }
      for (const id of seededIds) {
        mixedOps.push(apiRequest(port, "DELETE", `/api/sessions/log/${id}`));
      }

      const mixedResults = await Promise.all(mixedOps);
      assert.equal(mixedResults.length, 20);
      for (const r of mixedResults) {
        assert.ok(r.status === 200 || r.status === 201, `Unexpected mixed status ${r.status}`);
      }

      let st = await apiRequest(port, "GET", "/api/state");
      assert.equal(st.json.sessionLogs.length, 7);
      assert.equal(st.json.activities.mon["mon-3"].recordedSeconds, 140);
      assert.equal(st.json.summary.totalRecordedSeconds, 140);

      // 15-way parallel DELETE on exact same logId -> exact 1x200 + 14x404, zero double-subtraction
      const extraLog = await apiRequest(port, "POST", "/api/sessions/log", {
        dayId: "mon",
        activityId: "mon-3",
        startedAt: "2026-12-30T09:20:00.000Z",
        endedAt: "2026-12-30T09:20:30.000Z",
        durationSeconds: 30,
        setsCompletedAtLog: 2,
      });
      assert.equal(extraLog.status, 201);
      const dupDelId = extraLog.json.entry.id;

      const delResults = await Promise.all(
        Array.from({ length: 15 }, () =>
          apiRequest(port, "DELETE", `/api/sessions/log/${dupDelId}`)
        )
      );
      const del200 = delResults.filter((r) => r.status === 200).length;
      const del404 = delResults.filter((r) => r.status === 404).length;
      assert.equal(del200, 1);
      assert.equal(del404, 14);

      st = await apiRequest(port, "GET", "/api/state");
      assert.equal(st.json.sessionLogs.length, 7);
      assert.equal(st.json.activities.mon["mon-3"].recordedSeconds, 140);
      assert.equal(st.json.summary.totalRecordedSeconds, 140);

      // Cross-device POST /api/reset race with stale POST /api/sessions/log & PATCH
      const resetRaceOps = [
        apiRequest(port, "POST", "/api/reset", { scope: "all" }),
        apiRequest(port, "POST", "/api/sessions/log", {
          dayId: "mon",
          activityId: "mon-3",
          startedAt: "2026-12-30T09:30:00.000Z",
          endedAt: "2026-12-30T09:30:45.000Z",
          durationSeconds: 45,
          setsCompletedAtLog: 1,
        }),
        apiRequest(port, "PATCH", "/api/activities/mon/mon-3", { completedSets: 2 }),
        apiRequest(port, "POST", "/api/reset", { scope: "day", dayId: "mon" }),
        apiRequest(port, "POST", "/api/sessions/log", {
          dayId: "tue",
          activityId: "tue-3",
          startedAt: "2026-12-30T09:31:00.000Z",
          endedAt: "2026-12-30T09:31:25.000Z",
          durationSeconds: 25,
          setsCompletedAtLog: 1,
        }),
      ];
      const raceRes = await Promise.all(resetRaceOps);
      for (const r of raceRes) {
        assert.ok(r.status === 200 || r.status === 201, `Unexpected reset race status ${r.status}`);
      }

      const finalState = (await apiRequest(port, "GET", "/api/state")).json;
      const sumLogs = finalState.sessionLogs.reduce((acc, l) => acc + l.durationSeconds, 0);
      let sumActRec = 0;
      let sumActSets = 0;
      for (const dayActs of Object.values(finalState.activities)) {
        for (const a of Object.values(dayActs)) {
          sumActRec += a.recordedSeconds;
          sumActSets += a.completedSets;
        }
      }
      assert.equal(sumLogs, finalState.summary.totalRecordedSeconds);
      assert.equal(sumActRec, finalState.summary.totalRecordedSeconds);
      assert.equal(sumActSets, finalState.summary.totalSetsLogged);
    } finally {
      await app.close();
    }
  });
});

// ============================================================================
// Suite 10: Real-MP4 RFC 9110 Range Streaming & Static/PWA Routes
// ============================================================================
describe("Suite 10: Real-MP4 RFC 9110 Range Streaming & Static/PWA Routes", () => {
  let tmpDir;
  let app;
  let port;
  let gobletBytes;

  before(async () => {
    tmpDir = makeTempDir("stride50-s10-");
    gobletBytes = fs.readFileSync(path.join(REAL_PUBLIC_DIR, "videos", "goblet-squat.mp4"));
    app = createApp({
      dataFile: path.join(tmpDir, "state.json"),
      publicDir: REAL_PUBLIC_DIR,
      host: "127.0.0.1",
      port: 0,
    });
    port = (await app.start()).port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parseByteRange unit verification covers all RFC 9110 edge cases including BigInt overflow", () => {
    assert.deepEqual(parseByteRange(undefined, 100), { kind: "none" });
    assert.deepEqual(parseByteRange("", 100), { kind: "none" });
    assert.deepEqual(parseByteRange("bytes=0-1", 100), { kind: "partial", start: 0, end: 1, length: 2 });
    assert.deepEqual(parseByteRange("bytes=90-999", 100), { kind: "partial", start: 90, end: 99, length: 10 });
    assert.deepEqual(parseByteRange("bytes=95-", 100), { kind: "partial", start: 95, end: 99, length: 5 });
    assert.deepEqual(parseByteRange("bytes=-10", 100), { kind: "partial", start: 90, end: 99, length: 10 });
    assert.deepEqual(parseByteRange("bytes=-9999", 100), { kind: "partial", start: 0, end: 99, length: 100 });
    assert.deepEqual(parseByteRange("BYTES=0-0", 100), { kind: "partial", start: 0, end: 0, length: 1 });
    assert.deepEqual(parseByteRange("items=0-10", 100), { kind: "none" });
    assert.deepEqual(parseByteRange("bytes=0-10, 20-30", 100), { kind: "none" });

    for (const bad of [
      "bytes=100-",
      "bytes=50-10",
      "bytes=-0",
      "bytes=-",
      "bytes=",
      "bytes=abc-def",
      "bytes=-10-20",
      "bytes=1.5-5",
      "bytes=+0-5",
      "bytes=10",
      "bytes=0-10-20",
      "bytes=999999999999999999999999999-",
      "garbage",
      "bytes =0-15",
      "bytes = 0-15",
      "bytes= 0-15",
      "bytes=\t0-15",
      "bytes=0-10, bad",
      "bytes=200-300, 400-500",
    ]) {
      assert.deepEqual(parseByteRange(bad, 100), { kind: "unsatisfiable" }, `Expected 416 for ${bad}`);
    }
    assert.deepEqual(parseByteRange("bytes=0-0", 0), { kind: "unsatisfiable" });
  });

  it("streams real goblet-squat.mp4 with full 200, 206, 304, 416, If-Range, and HEAD accuracy", async () => {
    const size = gobletBytes.length;

    // Full GET
    const full = await rawRequest({ port, method: "GET", path: "/videos/goblet-squat.mp4" });
    assert.equal(full.status, 200);
    assert.equal(full.headers["content-type"], "video/mp4");
    assert.equal(full.headers["accept-ranges"], "bytes");
    assert.equal(full.headers["cache-control"], "public, max-age=86400");
    assert.equal(Number(full.headers["content-length"]), size);
    assert.ok(full.headers.etag);
    assert.ok(full.headers["last-modified"]);
    assert.equal(Buffer.compare(full.buffer, gobletBytes), 0);

    // HEAD full -> 0 bytes body
    const headFull = await rawRequest({ port, method: "HEAD", path: "/videos/goblet-squat.mp4" });
    assert.equal(headFull.status, 200);
    assert.equal(Number(headFull.headers["content-length"]), size);
    assert.equal(headFull.buffer.length, 0);

    // If-None-Match -> 304 (including RFC 9110 §13.2.2 precedence when Range header is also present)
    const notMod = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { "If-None-Match": full.headers.etag },
    });
    assert.equal(notMod.status, 304);
    assert.equal(notMod.buffer.length, 0);

    const notModWithBytesRange = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { "If-None-Match": full.headers.etag, Range: "bytes=0-15" },
    });
    assert.equal(notModWithBytesRange.status, 304);
    assert.equal(notModWithBytesRange.buffer.length, 0);

    const notModWithUnknownRange = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { "If-None-Match": full.headers.etag, Range: "items=0-15" },
    });
    assert.equal(notModWithUnknownRange.status, 304);
    assert.equal(notModWithUnknownRange.buffer.length, 0);

    const mismatchInmWithRange = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { "If-None-Match": '"different-etag"', Range: "bytes=0-15" },
    });
    assert.equal(mismatchInmWithRange.status, 206);
    assert.equal(mismatchInmWithRange.buffer.length, 16);

    // Strict RFC 9110 §8.8.3 weak ETag grammar: W/"etag" matches (304), but W/ "etag" and W/\t"etag" MUST NOT match (206)
    const validWeakInm = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { "If-None-Match": `W/${full.headers.etag}`, Range: "bytes=0-15" },
    });
    assert.equal(validWeakInm.status, 304);
    assert.equal(validWeakInm.buffer.length, 0);

    const validWeakListInm = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { "If-None-Match": `"other", W/${full.headers.etag}`, Range: "bytes=0-15" },
    });
    assert.equal(validWeakListInm.status, 304);
    assert.equal(validWeakListInm.buffer.length, 0);

    for (const invalidWeakHeader of [
      `W/ ${full.headers.etag}`,
      `W/\t${full.headers.etag}`,
      `"other", W/ ${full.headers.etag}`,
    ]) {
      const invalidWeakRes = await rawRequest({
        port,
        method: "GET",
        path: "/videos/goblet-squat.mp4",
        headers: { "If-None-Match": invalidWeakHeader, Range: "bytes=0-15" },
      });
      assert.equal(
        invalidWeakRes.status,
        206,
        `Expected 206 (not 304) for invalid weak If-None-Match: ${JSON.stringify(invalidWeakHeader)}`
      );
      assert.equal(invalidWeakRes.buffer.length, 16);
      assert.equal(Buffer.compare(invalidWeakRes.buffer, gobletBytes.subarray(0, 16)), 0);
    }

    // iOS Safari probe: bytes=0-1
    const probe = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=0-1" },
    });
    assert.equal(probe.status, 206);
    assert.equal(probe.headers["content-range"], `bytes 0-1/${size}`);
    assert.equal(probe.headers["content-length"], "2");
    assert.equal(Buffer.compare(probe.buffer, gobletBytes.subarray(0, 2)), 0);

    // bytes=4-7 -> "ftyp"
    const ftyp = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=4-7" },
    });
    assert.equal(ftyp.status, 206);
    assert.equal(ftyp.buffer.toString("ascii"), "ftyp");

    // Open-ended bytes=74000-
    const openEnd = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=74000-" },
    });
    assert.equal(openEnd.status, 206);
    assert.equal(openEnd.headers["content-range"], `bytes 74000-${size - 1}/${size}`);
    assert.equal(Buffer.compare(openEnd.buffer, gobletBytes.subarray(74000)), 0);

    // Suffix bytes=-512
    const suffix = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=-512" },
    });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers["content-range"], `bytes ${size - 512}-${size - 1}/${size}`);
    assert.equal(Buffer.compare(suffix.buffer, gobletBytes.subarray(size - 512)), 0);

    // Oversized suffix bytes=-9999999 -> clamped to full file
    const bigSuffix = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=-9999999" },
    });
    assert.equal(bigSuffix.status, 206);
    assert.equal(bigSuffix.headers["content-range"], `bytes 0-${size - 1}/${size}`);
    assert.equal(Buffer.compare(bigSuffix.buffer, gobletBytes), 0);

    // End clamp bytes=70000-999999
    const clamp = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=70000-999999" },
    });
    assert.equal(clamp.status, 206);
    assert.equal(clamp.headers["content-range"], `bytes 70000-${size - 1}/${size}`);
    assert.equal(Buffer.compare(clamp.buffer, gobletBytes.subarray(70000)), 0);

    // Case-insensitive BYTES=0-15 + HEAD Range
    const upper = await rawRequest({
      port,
      method: "HEAD",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "BYTES=0-15" },
    });
    assert.equal(upper.status, 206);
    assert.equal(upper.headers["content-range"], `bytes 0-15/${size}`);
    assert.equal(upper.headers["content-length"], "16");
    assert.equal(upper.buffer.length, 0);

    // If-Range match -> 206; mismatch -> 200; weak ETag -> 200
    const ifMatch = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=0-15", "If-Range": full.headers.etag },
    });
    assert.equal(ifMatch.status, 206);

    const ifMismatch = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=0-15", "If-Range": '"stale-etag"' },
    });
    assert.equal(ifMismatch.status, 200);
    assert.equal(ifMismatch.buffer.length, size);

    const ifWeak = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=0-15", "If-Range": `W/${full.headers.etag}` },
    });
    assert.equal(ifWeak.status, 200);

    // Blank/whitespace-only If-Range falls back cleanly to 200 OK
    const ifBlank = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=0-15", "If-Range": "    " },
    });
    assert.equal(ifBlank.status, 200);
    assert.equal(ifBlank.buffer.length, size);

    // Unknown unit & valid multi-range -> 200
    const itemsUnit = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "items=0-10" },
    });
    assert.equal(itemsUnit.status, 200);

    const multiValid = await rawRequest({
      port,
      method: "GET",
      path: "/videos/goblet-squat.mp4",
      headers: { Range: "bytes=0-10, 20-30" },
    });
    assert.equal(multiValid.status, 200);

    // Unsatisfiable / malformed -> 416 + Content-Range: bytes */<size>
    for (const badRange of [
      `bytes=${size}-`,
      "bytes=999999-",
      "bytes=500-100",
      "bytes=-0",
      "bytes=-",
      "bytes=",
      "bytes=abc-def",
      "bytes=-10-20",
      "bytes=1.5-5",
      "bytes=9999999999999999999999999-",
      "garbage",
      "bytes =0-15",
      "bytes = 0-15",
      "bytes= 0-15",
      "bytes=0-10, bad",
      "bytes=999999-, 888888-",
    ]) {
      const r = await rawRequest({
        port,
        method: "GET",
        path: "/videos/goblet-squat.mp4",
        headers: { Range: badRange },
      });
      assert.equal(r.status, 416, `Expected 416 for Range: ${badRange}`);
      assert.equal(r.headers["content-range"], `bytes */${size}`);
      assert.equal(r.headers["content-length"], "0");
    }
  });

  it("handles mid-stream client TCP abort cleanly without leaking or crashing", async () => {
    await new Promise((resolve) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: "GET", path: "/videos/long-run-endurance.mp4" },
        (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        }
      );
      req.on("error", () => resolve());
      req.end();
    });

    // Server remains completely healthy right after abort
    const health = await apiRequest(port, "GET", "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.status, "ok");
  });

  it("serves all 24 MP4s, 24 posters, icons, domain JS, real PWA routes/manifest alias, and absent-file 404s", async () => {
    for (const m of MOVEMENT_CATALOG) {
      const diskMp4 = fs.statSync(path.join(REAL_PUBLIC_DIR, "videos", `${m.slug}.mp4`)).size;
      const rMp4 = await rawRequest({ port, method: "HEAD", path: `/videos/${m.slug}.mp4` });
      assert.equal(rMp4.status, 200);
      assert.equal(rMp4.headers["content-type"], "video/mp4");
      assert.equal(Number(rMp4.headers["content-length"]), diskMp4);

      const diskPng = fs.statSync(
        path.join(REAL_PUBLIC_DIR, "videos", "posters", `${m.slug}.png`)
      ).size;
      const rPng = await rawRequest({
        port,
        method: "HEAD",
        path: `/videos/posters/${m.slug}.png`,
      });
      assert.equal(rPng.status, 200);
      assert.equal(rPng.headers["content-type"], "image/png");
      assert.equal(Number(rPng.headers["content-length"]), diskPng);
    }

    const icon = await rawRequest({ port, method: "HEAD", path: "/icons/icon-192.png" });
    assert.equal(icon.status, 200);
    assert.equal(icon.headers["content-type"], "image/png");

    const jsMod = await rawRequest({ port, method: "GET", path: "/js/domain/routine.js" });
    assert.equal(jsMod.status, 200);
    assert.equal(jsMod.headers["content-type"], "application/javascript; charset=utf-8");

    // Non-GET/HEAD on static route -> 405 + Allow: GET, HEAD
    const postStatic = await rawRequest({ port, method: "POST", path: "/icons/icon-192.png" });
    assert.equal(postStatic.status, 405);
    assert.equal(postStatic.headers.allow, "GET, HEAD");

    // Real publicDir PWA routes: unconditional 200 + exact headers & byte-identical body (M9)
    const pwaRouteSpecs = [
      {
        path: "/",
        backingRel: "index.html",
        contentType: "text/html; charset=utf-8",
        cacheControl: "no-cache",
      },
      {
        path: "/manifest.webmanifest",
        backingRel: "manifest.webmanifest",
        contentType: "application/manifest+json; charset=utf-8",
        cacheControl: "no-cache",
      },
      {
        path: "/manifest.json",
        backingRel: "manifest.webmanifest",
        contentType: "application/manifest+json; charset=utf-8",
        cacheControl: "no-cache",
      },
      {
        path: "/sw.js",
        backingRel: "sw.js",
        contentType: "application/javascript; charset=utf-8",
        cacheControl: "no-cache",
      },
    ];
    for (const route of pwaRouteSpecs) {
      const r = await rawRequest({ port, method: "GET", path: route.path });
      assert.equal(r.status, 200, `Expected unconditional 200 for real ${route.path}`);
      assert.equal(r.headers["content-type"], route.contentType);
      assert.equal(r.headers["cache-control"], route.cacheControl);
      assert.deepEqual(
        r.buffer,
        fs.readFileSync(path.join(REAL_PUBLIC_DIR, route.backingRel)),
        `Expected ${route.path} body to match ${route.backingRel} byte-for-byte`
      );
    }

    // Temp publicDir verifying graceful 404s, standalone manifest.json fallback (M7),
    // dual-file precedence (M8), directory & symlink-to-directory fallback (GAP-B1), and 200s/416
    const pwaDir = path.join(tmpDir, "pwa-public");
    fs.mkdirSync(path.join(pwaDir, "css"), { recursive: true });

    const pwaApp = createApp({
      dataFile: path.join(tmpDir, "pwa-state.json"),
      publicDir: pwaDir,
      host: "127.0.0.1",
      port: 0,
    });
    const { port: pwaPort } = await pwaApp.start();
    try {
      // Absent PWA files (including /manifest.json when manifest.webmanifest is absent) -> 404 (never 500)
      for (const absentPath of ["/", "/manifest.webmanifest", "/manifest.json", "/sw.js"]) {
        const missingRes = await rawRequest({ port: pwaPort, method: "GET", path: absentPath });
        assert.equal(missingRes.status, 404, `Expected 404 for absent ${absentPath}`);
      }

      // M7: Standalone manifest.json-only fallback (manifest.webmanifest absent)
      fs.writeFileSync(path.join(pwaDir, "manifest.json"), '{"source":"json-only"}');
      const jsonOnlyRes = await rawRequest({ port: pwaPort, path: "/manifest.json" });
      assert.equal(jsonOnlyRes.status, 200);
      assert.equal(jsonOnlyRes.headers["content-type"], "application/manifest+json; charset=utf-8");
      assert.equal(jsonOnlyRes.text, '{"source":"json-only"}');
      const missingWebmanifest = await rawRequest({ port: pwaPort, path: "/manifest.webmanifest" });
      assert.equal(missingWebmanifest.status, 404);

      // GAP-B1: Directory named manifest.webmanifest -> /manifest.json falls through to manifest.json
      fs.mkdirSync(path.join(pwaDir, "manifest.webmanifest"));
      const dirFallback = await rawRequest({ port: pwaPort, path: "/manifest.json" });
      assert.equal(dirFallback.status, 200);
      assert.equal(dirFallback.headers["content-type"], "application/manifest+json; charset=utf-8");
      assert.equal(dirFallback.text, '{"source":"json-only"}');
      const dirDirect = await rawRequest({ port: pwaPort, path: "/manifest.webmanifest" });
      assert.equal(dirDirect.status, 404);
      fs.rmdirSync(path.join(pwaDir, "manifest.webmanifest"));

      // GAP-B1: Symlink-to-directory manifest.webmanifest -> /manifest.json falls through to manifest.json
      const internalDir = path.join(pwaDir, "subdir-target");
      fs.mkdirSync(internalDir);
      fs.symlinkSync(internalDir, path.join(pwaDir, "manifest.webmanifest"));
      const symlinkDirFallback = await rawRequest({ port: pwaPort, path: "/manifest.json" });
      assert.equal(symlinkDirFallback.status, 200);
      assert.equal(symlinkDirFallback.text, '{"source":"json-only"}');
      const symlinkDirDirect = await rawRequest({ port: pwaPort, path: "/manifest.webmanifest" });
      assert.equal(symlinkDirDirect.status, 404);
      fs.unlinkSync(path.join(pwaDir, "manifest.webmanifest"));
      fs.rmdirSync(internalDir);

      // GAP-C2-B3 (GAP-B1 security guard): Symlink-to-outside-dir manifest.webmanifest + valid manifest.json MUST fail closed 403
      const outsideManifestDir = path.join(tmpDir, "outside-manifest-target");
      fs.mkdirSync(outsideManifestDir, { recursive: true });
      fs.symlinkSync(outsideManifestDir, path.join(pwaDir, "manifest.webmanifest"));
      const escapeViaManifestJson = await rawRequest({ port: pwaPort, path: "/manifest.json" });
      assert.equal(escapeViaManifestJson.status, 403);
      const escapeViaWebmanifest = await rawRequest({
        port: pwaPort,
        path: "/manifest.webmanifest",
      });
      assert.equal(escapeViaWebmanifest.status, 403);
      fs.unlinkSync(path.join(pwaDir, "manifest.webmanifest"));
      fs.rmdirSync(outsideManifestDir);

      // M8: Dual-file precedence (manifest.webmanifest wins over manifest.json)
      fs.writeFileSync(path.join(pwaDir, "manifest.webmanifest"), '{"source":"webmanifest"}');
      fs.writeFileSync(path.join(pwaDir, "manifest.json"), '{"source":"json"}');
      const dualRes = await rawRequest({ port: pwaPort, path: "/manifest.json" });
      assert.equal(dualRes.status, 200);
      assert.equal(dualRes.text, '{"source":"webmanifest"}');
      fs.unlinkSync(path.join(pwaDir, "manifest.json"));

      fs.writeFileSync(path.join(pwaDir, "index.html"), "<!doctype html><title>Stride50</title>");
      fs.writeFileSync(path.join(pwaDir, "manifest.webmanifest"), '{"name":"Stride50"}');
      fs.writeFileSync(path.join(pwaDir, "sw.js"), "self.addEventListener('fetch', () => {});");
      fs.writeFileSync(path.join(pwaDir, "css", "app.css"), "body { color: #1C1917; }");
      fs.writeFileSync(path.join(pwaDir, "logo.svg"), "<svg></svg>");
      fs.writeFileSync(path.join(pwaDir, "favicon.ico"), Buffer.from([0, 0, 1, 0]));
      fs.writeFileSync(path.join(pwaDir, "empty.txt"), Buffer.alloc(0));

      const idx = await rawRequest({ port: pwaPort, path: "/" });
      assert.equal(idx.status, 200);
      assert.equal(idx.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(idx.headers["cache-control"], "no-cache");

      const man1 = await rawRequest({ port: pwaPort, path: "/manifest.webmanifest" });
      assert.equal(man1.status, 200);
      assert.equal(man1.headers["content-type"], "application/manifest+json; charset=utf-8");

      const man2 = await rawRequest({ port: pwaPort, path: "/manifest.json" });
      assert.equal(man2.status, 200);
      assert.equal(man2.headers["content-type"], "application/manifest+json; charset=utf-8");
      assert.equal(man2.text, '{"name":"Stride50"}');

      const sw = await rawRequest({ port: pwaPort, path: "/sw.js" });
      assert.equal(sw.status, 200);
      assert.equal(sw.headers["content-type"], "application/javascript; charset=utf-8");
      assert.equal(sw.headers["cache-control"], "no-cache");

      const css = await rawRequest({ port: pwaPort, path: "/css/app.css" });
      assert.equal(css.status, 200);
      assert.equal(css.headers["content-type"], "text/css; charset=utf-8");

      const svg = await rawRequest({ port: pwaPort, path: "/logo.svg" });
      assert.equal(svg.status, 200);
      assert.equal(svg.headers["content-type"], "image/svg+xml; charset=utf-8");

      const ico = await rawRequest({ port: pwaPort, path: "/favicon.ico" });
      assert.equal(ico.status, 200);
      assert.equal(ico.headers["content-type"], "image/x-icon");

      const empty200 = await rawRequest({ port: pwaPort, path: "/empty.txt" });
      assert.equal(empty200.status, 200);
      assert.equal(empty200.headers["content-length"], "0");

      const empty416 = await rawRequest({
        port: pwaPort,
        path: "/empty.txt",
        headers: { Range: "bytes=0-0" },
      });
      assert.equal(empty416.status, 416);
      assert.equal(empty416.headers["content-range"], "bytes */0");
    } finally {
      await pwaApp.close();
    }
  });
});

// ============================================================================
// Suite 11: Path Traversal, Prototype-Slug & Symlink Escape Defense
// ============================================================================
describe("Suite 11: Path Traversal, Prototype-Slug & Symlink Escape Defense", () => {
  let tmpDir;
  let app;
  let port;

  before(async () => {
    tmpDir = makeTempDir("stride50-s11-");
    app = createApp({
      dataFile: path.join(tmpDir, "state.json"),
      publicDir: REAL_PUBLIC_DIR,
      host: "127.0.0.1",
      port: 0,
    });
    port = (await app.start()).port;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("blocks raw & encoded path traversal, null bytes, backslashes, double-slashes, malformed encodings, and dotfiles", async () => {
    const bad400Paths = [
      "/videos/../../../etc/passwd",
      "/videos/..%2F..%2Fetc%2Fpasswd",
      "/videos/%2e%2e/%2e%2e/package.json",
      "/videos/..%5c..%5cpackage.json",
      "/videos/..\\..\\package.json",
      "/%2e%2e/package.json",
      "/icons/icon-192.png/../../package.json",
      "/icons/icon-192.png/../icon-192.png",
      "//videos/goblet-squat.mp4",
      "/videos//goblet-squat.mp4",
      "/videos/goblet-squat.mp4%00.png",
      "/videos/%E0%A4%A.mp4",
      "/videos/%ZZ.mp4",
      "/videos/%2.mp4",
    ];
    for (const p of bad400Paths) {
      const r = await rawRequest({ port, method: "GET", path: p });
      assert.equal(r.status, 400, `Expected 400 for raw path ${p}`);
    }

    // Raw TCP literal NUL byte frame (bypasses http.request client validation)
    const nulRes = await rawTcpRequest(
      port,
      "GET /videos/goblet-squat.mp4\x00.png HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
    );
    assert.equal(nulRes.status, 400);

    // Dotfile blocked with 403
    const dotfile = await rawRequest({ port, method: "GET", path: "/.env" });
    assert.equal(dotfile.status, 403);

    // Direct unit check on resolveStaticRequestTarget
    assert.equal(resolveStaticRequestTarget("http://evil.com/a").status, 400);
    assert.equal(resolveStaticRequestTarget("*").status, 400);
  });

  it("enforces prototype-safe video/poster slug validation and allows query-string cache busting", async () => {
    assert.equal((await rawRequest({ port, path: "/videos/constructor.mp4" })).status, 404);
    assert.equal((await rawRequest({ port, path: "/videos/posters/constructor.png" })).status, 404);
    assert.equal((await rawRequest({ port, path: "/videos/nonexistent.mp4" })).status, 404);
    assert.equal((await rawRequest({ port, path: "/videos/" })).status, 404);
    assert.equal((await rawRequest({ port, path: "/videos/posters/" })).status, 404);

    assert.equal((await rawRequest({ port, path: "/videos/toString.mp4" })).status, 400);
    assert.equal((await rawRequest({ port, path: "/videos/__proto__.mp4" })).status, 400);
    assert.equal((await rawRequest({ port, path: "/videos/Goblet-Squat.mp4" })).status, 400);

    // Query-string cache buster on valid video succeeds
    const bust = await rawRequest({ port, method: "HEAD", path: "/videos/goblet-squat.mp4?v=1" });
    assert.equal(bust.status, 200);
    assert.equal(bust.headers["content-type"], "video/mp4");
  });

  it("blocks symlink escapes outside publicDir and circular symlinks (ELOOP) with 403", async () => {
    const outsideSecret = path.join(tmpDir, "secret.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET_DATA", "utf8");

    const pubDir = path.join(tmpDir, "sym-public");
    fs.mkdirSync(path.join(pubDir, "videos"), { recursive: true });
    fs.symlinkSync(outsideSecret, path.join(pubDir, "escape.txt"));
    fs.symlinkSync(outsideSecret, path.join(pubDir, "videos", "goblet-squat.mp4"));
    fs.symlinkSync(path.join(pubDir, "loopB.txt"), path.join(pubDir, "loopA.txt"));
    fs.symlinkSync(path.join(pubDir, "loopA.txt"), path.join(pubDir, "loopB.txt"));

    const symApp = createApp({
      dataFile: path.join(tmpDir, "sym-state.json"),
      publicDir: pubDir,
      host: "127.0.0.1",
      port: 0,
    });
    const { port: sPort } = await symApp.start();
    try {
      const r1 = await rawRequest({ port: sPort, path: "/escape.txt" });
      assert.equal(r1.status, 403);
      assert.ok(!r1.text.includes("TOP_SECRET_DATA"));

      const r2 = await rawRequest({ port: sPort, path: "/videos/goblet-squat.mp4" });
      assert.equal(r2.status, 403);
      assert.ok(!r2.text.includes("TOP_SECRET_DATA"));

      const r3 = await rawRequest({ port: sPort, path: "/loopA.txt" });
      assert.equal(r3.status, 403);
    } finally {
      await symApp.close();
    }
  });

  it("blocks internal dotfile symlinks and maps unreadable chmod 000 files to 403 Forbidden", async () => {
    const pubDir = path.join(tmpDir, "dot-and-perm-public");
    fs.mkdirSync(path.join(pubDir, "sub", ".hidden-dir"), { recursive: true });
    const dotSecret = path.join(pubDir, ".secret");
    fs.writeFileSync(dotSecret, "SECRET_LOOT_DOTFILE\n", "utf8");
    const nestedDotSecret = path.join(pubDir, "sub", ".hidden-dir", "inside.txt");
    fs.writeFileSync(nestedDotSecret, "NESTED_SECRET_DOTFILE\n", "utf8");

    fs.symlinkSync(dotSecret, path.join(pubDir, "sneaky-dot-link.txt"));
    fs.symlinkSync(nestedDotSecret, path.join(pubDir, "nested-dot-link.txt"));

    const lockedFile = path.join(pubDir, "locked.txt");
    fs.writeFileSync(lockedFile, "UNREADABLE_CONTENT\n", "utf8");
    const lockedEmptyFile = path.join(pubDir, "locked-empty.txt");
    fs.writeFileSync(lockedEmptyFile, "", "utf8");

    const permApp = createApp({
      dataFile: path.join(tmpDir, "dot-perm-state.json"),
      publicDir: pubDir,
      host: "127.0.0.1",
      port: 0,
    });
    const { port: pPort } = await permApp.start();
    try {
      const directDot = await rawRequest({ port: pPort, path: "/.secret" });
      assert.equal(directDot.status, 403);

      const symDot = await rawRequest({ port: pPort, path: "/sneaky-dot-link.txt" });
      assert.equal(symDot.status, 403);
      assert.ok(!symDot.text.includes("SECRET_LOOT_DOTFILE"));

      const nestedSymDot = await rawRequest({ port: pPort, path: "/nested-dot-link.txt" });
      assert.equal(nestedSymDot.status, 403);
      assert.ok(!nestedSymDot.text.includes("NESTED_SECRET_DOTFILE"));

      const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
      if (!isRoot) {
        fs.chmodSync(lockedFile, 0o000);
        fs.chmodSync(lockedEmptyFile, 0o000);
        try {
          const lockedRes = await rawRequest({ port: pPort, path: "/locked.txt" });
          assert.equal(lockedRes.status, 403);
          assert.equal(lockedRes.text, "Forbidden\n");

          const lockedHeadRes = await rawRequest({ port: pPort, method: "HEAD", path: "/locked.txt" });
          assert.equal(lockedHeadRes.status, 403);
          assert.equal(lockedHeadRes.buffer.length, 0);

          const lockedEmptyRes = await rawRequest({ port: pPort, path: "/locked-empty.txt" });
          assert.equal(lockedEmptyRes.status, 403);
          assert.equal(lockedEmptyRes.text, "Forbidden\n");
        } finally {
          fs.chmodSync(lockedFile, 0o600);
          fs.chmodSync(lockedEmptyFile, 0o600);
        }
      }
    } finally {
      await permApp.close();
    }
  });

  it("maps ENAMETOOLONG static path segments (>=256 bytes and >PATH_MAX) to 404 Not Found on GET and HEAD", async () => {
    const seg255 = "a".repeat(255);
    const seg256 = "a".repeat(256);
    const overPathMax = `/${`${"b".repeat(200)}/`.repeat(22)}tail.txt`;

    const cases = [
      { method: "GET", path: `/${seg255}` },
      { method: "GET", path: `/${seg256}` },
      { method: "HEAD", path: `/${seg256}` },
      { method: "GET", path: `/icons/${seg256}.png` },
      { method: "HEAD", path: `/icons/${seg256}.png` },
      { method: "GET", path: overPathMax },
      { method: "HEAD", path: overPathMax },
    ];

    for (const c of cases) {
      const res = await rawRequest({ port, method: c.method, path: c.path });
      assert.equal(res.status, 404, `Expected 404 (not 500) for ${c.method} ${c.path.slice(0, 32)}...`);
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      if (c.method === "HEAD") {
        assert.equal(res.buffer.length, 0);
      } else {
        assert.equal(res.text, "Not Found\n");
      }
    }
  });
});

// ============================================================================
// Suite 12: CLI Lifecycle, SIGTERM Shutdown, start.sh Launcher & package.json
// ============================================================================
describe("Suite 12: CLI Lifecycle, SIGTERM Shutdown, start.sh & package.json", () => {
  let tmpDir;

  before(() => {
    tmpDir = makeTempDir("stride50-s12-");
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parsePort, parseCliConfig, and formatStartupBanner handle boundaries and PORT=0 cleanly", () => {
    assert.equal(parsePort("0"), 0);
    assert.equal(parsePort(0), 0);
    assert.equal(parsePort(undefined), 3000);
    assert.equal(parsePort(""), 3000);
    assert.equal(parsePort("8080"), 8080);

    for (const bad of ["abc", "-1", "70000", "3.14", "100px"]) {
      assert.throws(() => parsePort(bad), /Invalid PORT/);
    }

    const cfg = parseCliConfig(
      { PORT: "0", HOST: "127.0.0.1", PUBLIC_HOST: "192.0.2.10", DATA_FILE: "custom.json" },
      "/tmp"
    );
    assert.equal(cfg.port, 0);
    assert.equal(cfg.host, "127.0.0.1");
    assert.equal(cfg.publicHost, "192.0.2.10");
    assert.equal(cfg.dataFile, "/tmp/custom.json");

    const banner = formatStartupBanner({
      networkInfo: {
        localhostUrl: "http://localhost:41234",
        primaryMobileUrl: "http://192.0.2.10:41234",
        lanUrls: ["http://192.0.2.10:41234"],
      },
      dataFile: "/tmp/custom.json",
      publicHost: "192.0.2.10",
      videoStatus: { present: 24, total: 24, missing: 0 },
      terminalQr: "████\n█  █\n████",
    });
    assert.ok(banner.includes("http://localhost:41234"));
    assert.ok(banner.includes("http://192.0.2.10:41234"));
    assert.ok(banner.includes("(PUBLIC_HOST override)"));
    assert.ok(banner.includes("24/24 ready"));
    assert.ok(banner.includes("████"));

    // Malformed PUBLIC_HOST must NOT claim "(PUBLIC_HOST override)" and MUST show No-LAN guidance
    for (const malformedHost of ["http://", "ftp://bad.host", "192.168.1.5:0", "user@192.168.1.5"]) {
      const badBanner = formatStartupBanner({
        networkInfo: {
          port: 3000,
          localhostUrl: "http://localhost:3000",
          primaryMobileUrl: "http://localhost:3000",
          lanUrls: [],
        },
        dataFile: "/tmp/custom.json",
        publicHost: malformedHost,
        videoStatus: { present: 24, total: 24, missing: 0 },
      });
      assert.ok(
        !badBanner.includes("(PUBLIC_HOST override)"),
        `Banner must not show override tag for malformed PUBLIC_HOST=${malformedHost}`
      );
      assert.ok(
        badBanner.includes("No LAN IPv4 detected"),
        `Banner must show No LAN IPv4 guidance for malformed PUBLIC_HOST=${malformedHost}`
      );
    }
  });

  it("verifies package.json contract and start.sh executable permissions", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.type, "module");
    assert.equal(pkg.version, "1.0.0");
    assert.equal(pkg.private, true);
    assert.equal(pkg.dependencies.qrcode, "1.5.4");
    assert.equal(pkg.scripts.start, "node server/index.js");
    assert.equal(pkg.scripts["generate-media"], "python3 scripts/generate_media.py");
    assert.equal(pkg.scripts["test:unit"], "node --test tests/unit/*.test.js");
    assert.equal(pkg.scripts["test:e2e"], "python3 -m unittest discover -s tests/e2e -v");
    assert.equal(pkg.scripts.test, "npm run test:unit && npm run test:e2e");

    const startStat = fs.statSync(path.join(REPO_ROOT, "start.sh"));
    assert.ok((startStat.mode & 0o111) !== 0, "start.sh must be executable");
  });

  async function spawnAndVerifyServer({
    cmd,
    args,
    cwd,
    env,
    expectedMobileHost,
    stopSignal = "SIGTERM",
    expectCustomIndex = null,
  }) {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });

    const boundPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Server failed to print banner within 3s.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 3_000);

      const check = () => {
        const match = /http:\/\/localhost:(\d+)/.exec(stdout);
        if (match && stdout.includes("Press Ctrl+C to stop cleanly.")) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      };

      child.stdout.on("data", check);
      child.on("exit", (code, sig) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early (code=${code}, sig=${sig}).\nstderr:\n${stderr}`));
      });
    });

    try {
      assert.ok(boundPort > 0);
      assert.ok(stdout.includes(`http://localhost:${boundPort}`));
      assert.ok(stdout.includes("Scan with your phone camera"));
      if (expectedMobileHost) {
        assert.ok(stdout.includes(`http://${expectedMobileHost}:${boundPort}`));
      }

      const health = await apiRequest(boundPort, "GET", "/api/health");
      assert.equal(health.status, 200);
      assert.equal(health.json.status, "ok");

      if (expectCustomIndex !== null) {
        const rootRes = await rawRequest({ port: boundPort, method: "GET", path: "/" });
        assert.equal(rootRes.status, 200);
        assert.equal(rootRes.text, expectCustomIndex);
      } else {
        assert.ok(stdout.includes("24/24 ready"));
        assert.equal(health.json.missingVideos, 0);
      }

      const pref = await apiRequest(boundPort, "PATCH", "/api/preferences", { soundEnabled: false });
      assert.equal(pref.status, 200);

      const exitInfo = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`Server did not exit cleanly within 3s of ${stopSignal}`));
        }, 3_000);
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
        child.kill(stopSignal);
      });

      assert.equal(exitInfo.code, 0, `Expected exit 0, got code=${exitInfo.code} sig=${exitInfo.signal}\nstderr=${stderr}`);
      assert.equal(exitInfo.signal, null);
    } catch (err) {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
      throw err;
    }
  }

  it("boots node server/index.js with PORT=0 + PUBLIC_HOST, serves health, flushes state, and exits 0 on SIGTERM", async () => {
    const cliDir = path.join(tmpDir, "cli-run");
    const dataFile = path.join(cliDir, "cli.json");
    await spawnAndVerifyServer({
      cmd: process.execPath,
      args: [path.join(REPO_ROOT, "server", "index.js")],
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_FILE: dataFile,
        PUBLIC_HOST: "192.0.2.55",
      },
      expectedMobileHost: "192.0.2.55",
    });

    const persisted = JSON.parse(await fsp.readFile(dataFile, "utf8"));
    assert.equal(persisted.preferences.soundEnabled, false);
    assert.deepEqual(fs.readdirSync(cliDir), ["cli.json"]);
  });

  it("launches cleanly via start.sh from arbitrary CWD (/tmp) and exits 0 on SIGTERM via exec forwarding", async () => {
    const launcherDir = path.join(tmpDir, "launcher-run");
    const dataFile = path.join(launcherDir, "launcher.json");
    await spawnAndVerifyServer({
      cmd: path.join(REPO_ROOT, "start.sh"),
      args: [],
      cwd: "/tmp",
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_FILE: dataFile,
      },
    });

    const persisted = JSON.parse(await fsp.readFile(dataFile, "utf8"));
    assert.equal(persisted.preferences.soundEnabled, false);
    assert.deepEqual(fs.readdirSync(launcherDir), ["launcher.json"]);
  });

  it("resolves relative DATA_FILE in start.sh against caller PWD when invoked from /tmp", async () => {
    const relCallerDir = path.join(tmpDir, "rel-caller");
    fs.mkdirSync(relCallerDir, { recursive: true });
    const relativeDataFile = "rel-data-sub/state-from-rel.json";
    const expectedAbsFile = path.join(relCallerDir, relativeDataFile);
    const wrongRepoFile = path.join(REPO_ROOT, relativeDataFile);

    await spawnAndVerifyServer({
      cmd: path.join(REPO_ROOT, "start.sh"),
      args: [],
      cwd: relCallerDir,
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_FILE: relativeDataFile,
      },
    });

    assert.ok(fs.existsSync(expectedAbsFile), "Expected DATA_FILE to resolve against caller PWD");
    assert.equal(fs.existsSync(wrongRepoFile), false, "Must NOT resolve relative DATA_FILE inside repo root");
    const persisted = JSON.parse(await fsp.readFile(expectedAbsFile, "utf8"));
    assert.equal(persisted.preferences.soundEnabled, false);
  });

  it("treats whitespace-only PUBLIC_DIR in start.sh as unset fallback rather than $PWD/<spaces>", async () => {
    const wsDataFile = path.join(tmpDir, "ws-public-dir", "state.json");
    await spawnAndVerifyServer({
      cmd: path.join(REPO_ROOT, "start.sh"),
      args: [],
      cwd: "/tmp",
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_FILE: wsDataFile,
        PUBLIC_DIR: "   \t  ",
      },
    });
    assert.ok(fs.existsSync(wsDataFile));
  });

  it("exits 0 with flushed state on SIGINT for node server/index.js", async () => {
    const sigintDir = path.join(tmpDir, "sigint-run");
    const dataFile = path.join(sigintDir, "sigint-state.json");
    await spawnAndVerifyServer({
      cmd: process.execPath,
      args: [path.join(REPO_ROOT, "server", "index.js")],
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_FILE: dataFile,
      },
      stopSignal: "SIGINT",
    });

    const persisted = JSON.parse(await fsp.readFile(dataFile, "utf8"));
    assert.equal(persisted.preferences.soundEnabled, false);
    assert.deepEqual(fs.readdirSync(sigintDir), ["sigint-state.json"]);
  });

  it("trims leading/trailing whitespace on absolute and relative DATA_FILE and PUBLIC_DIR in start.sh (GAP-B6)", async () => {
    // 1. Whitespace-padded absolute DATA_FILE + PUBLIC_DIR
    const absPubDir = path.join(tmpDir, "ws-abs-pub");
    fs.mkdirSync(absPubDir, { recursive: true });
    fs.writeFileSync(path.join(absPubDir, "index.html"), "WS_ABS_INDEX");
    const absDataFile = path.join(tmpDir, "ws-abs-data", "state.json");

    await spawnAndVerifyServer({
      cmd: path.join(REPO_ROOT, "start.sh"),
      args: [],
      cwd: "/tmp",
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_FILE: `  ${absDataFile}  `,
        PUBLIC_DIR: `  ${absPubDir}\t `,
      },
      expectCustomIndex: "WS_ABS_INDEX",
    });
    assert.ok(fs.existsSync(absDataFile), "Expected trimmed absolute DATA_FILE to be created");
    assert.equal(JSON.parse(fs.readFileSync(absDataFile, "utf8")).preferences.soundEnabled, false);

    // 2. Whitespace-padded relative DATA_FILE + PUBLIC_DIR
    const relCaller = path.join(tmpDir, "ws-rel-caller");
    const relPubSub = path.join(relCaller, "custom-rel-pub");
    fs.mkdirSync(relPubSub, { recursive: true });
    fs.writeFileSync(path.join(relPubSub, "index.html"), "WS_REL_INDEX");
    const expectedRelData = path.join(relCaller, "rel-trimmed-sub", "state.json");

    await spawnAndVerifyServer({
      cmd: path.join(REPO_ROOT, "start.sh"),
      args: [],
      cwd: relCaller,
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_FILE: "  rel-trimmed-sub/state.json  ",
        PUBLIC_DIR: "\tcustom-rel-pub  ",
      },
      expectCustomIndex: "WS_REL_INDEX",
    });
    assert.ok(fs.existsSync(expectedRelData), "Expected trimmed relative DATA_FILE to be created");
    assert.equal(
      JSON.parse(fs.readFileSync(expectedRelData, "utf8")).preferences.soundEnabled,
      false
    );

    // 3. GAP-C2-B3: Internal spaces + outer whitespace in absolute & relative DATA_FILE / PUBLIC_DIR
    const spaceAbsPub = path.join(tmpDir, "my abs pub", "nested dir");
    fs.mkdirSync(spaceAbsPub, { recursive: true });
    fs.writeFileSync(path.join(spaceAbsPub, "index.html"), "SPACE_ABS_INDEX");
    const spaceAbsData = path.join(tmpDir, "my abs data dir", "my state.json");

    await spawnAndVerifyServer({
      cmd: path.join(REPO_ROOT, "start.sh"),
      args: [],
      cwd: "/tmp",
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_FILE: `  ${spaceAbsData}  `,
        PUBLIC_DIR: `  ${spaceAbsPub}\t `,
      },
      expectCustomIndex: "SPACE_ABS_INDEX",
    });
    assert.ok(fs.existsSync(spaceAbsData), "Expected internal-space absolute DATA_FILE to exist");
    assert.equal(
      JSON.parse(fs.readFileSync(spaceAbsData, "utf8")).preferences.soundEnabled,
      false
    );

    const spaceRelCaller = path.join(tmpDir, "space-rel-caller");
    const spaceRelPub = path.join(spaceRelCaller, "rel pub with space");
    fs.mkdirSync(spaceRelPub, { recursive: true });
    fs.writeFileSync(path.join(spaceRelPub, "index.html"), "SPACE_REL_INDEX");
    const expectedSpaceRelData = path.join(spaceRelCaller, "rel dir with space", "my state.json");

    await spawnAndVerifyServer({
      cmd: path.join(REPO_ROOT, "start.sh"),
      args: [],
      cwd: spaceRelCaller,
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_FILE: "  rel dir with space/my state.json  ",
        PUBLIC_DIR: "\trel pub with space  ",
      },
      expectCustomIndex: "SPACE_REL_INDEX",
    });
    assert.ok(
      fs.existsSync(expectedSpaceRelData),
      "Expected internal-space relative DATA_FILE to exist"
    );
    assert.equal(
      JSON.parse(fs.readFileSync(expectedSpaceRelData, "utf8")).preferences.soundEnabled,
      false
    );
  });

  it("reports clear EADDRINUSE suggestions on busy port and suggests PORT=3000 (not 65536) on PORT=65535 (GAP-C2-B3)", async () => {
    const runBusyPortCheck = async (portToTest, expectedSuggestedPort) => {
      const childDataFile = path.join(tmpDir, `eaddrinuse-${portToTest}`, "state.json");
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(REPO_ROOT, "server", "index.js")], {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            PORT: String(portToTest),
            HOST: "127.0.0.1",
            DATA_FILE: childDataFile,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (d) => {
          stderr += d;
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`Timed out waiting for EADDRINUSE exit on port ${portToTest}`));
        }, 5_000);
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, stderr, expectedSuggestedPort });
        });
      });
    };

    // 1. Busy ephemeral port P -> suggests PORT=P+1
    const blocker1 = net.createServer();
    await new Promise((resolve, reject) => {
      blocker1.once("error", reject);
      blocker1.listen(0, "127.0.0.1", resolve);
    });
    const busyEphemeralPort = blocker1.address().port;
    try {
      const r1 = await runBusyPortCheck(busyEphemeralPort, busyEphemeralPort + 1);
      assert.equal(r1.code, 1);
      assert.match(r1.stderr, new RegExp(`PORT=${busyEphemeralPort + 1}`));
    } finally {
      await new Promise((resolve) => blocker1.close(resolve));
    }

    // 2. Busy PORT=65535 -> suggests PORT=3000 and NEVER PORT=65536
    const blocker65535 = net.createServer();
    let blockerBound = false;
    await new Promise((resolve) => {
      blocker65535.once("error", () => resolve()); // If already busy externally, child will still hit EADDRINUSE
      blocker65535.listen(65535, "127.0.0.1", () => {
        blockerBound = true;
        resolve();
      });
    });
    try {
      const r2 = await runBusyPortCheck(65535, 3000);
      assert.equal(r2.code, 1);
      assert.match(r2.stderr, /PORT=3000/);
      assert.equal(r2.stderr.includes("PORT=65536"), false);
    } finally {
      if (blockerBound) {
        await new Promise((resolve) => blocker65535.close(resolve));
      }
    }
  });
});
