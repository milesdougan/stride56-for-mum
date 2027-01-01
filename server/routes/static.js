/**
 * Static File Server, PWA Asset Serving & RFC 9110 Byte-Range Video Streaming (`server/routes/static.js`).
 *
 * Security invariants:
 * - Inspects raw `req.url` BEFORE any decoding or URL normalization (prevents Node URL traversal collapse).
 * - Blocks raw/encoded dot-segments, null bytes, backslashes, encoded slashes, double slashes, and dotfiles.
 * - Enforces canonical `fs.realpath` containment to defeat symlink escapes & circular symlink DoS (`ELOOP`).
 * - Validates `/videos/:slug.mp4` and `/videos/posters/:slug.png` via both `/^[a-z0-9-]+$/` and prototype-safe `getMovementBySlug`.
 * - Implements full RFC 9110 byte-range parsing (`206` / `416` / `If-Range` / `If-None-Match` / `HEAD`) using BigInt.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { MOVEMENT_CATALOG, getMovementBySlug } from "../../public/js/domain/routine.js";

export const VALID_SLUG_RE = /^[a-z0-9-]+$/;

export const MIME_TYPES = Object.freeze(
  Object.assign(Object.create(null), {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".mp4": "video/mp4",
    ".png": "image/png",
    ".svg": "image/svg+xml; charset=utf-8",
    ".ico": "image/x-icon",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
  })
);

const MEDIA_CACHE_EXTS = new Set([
  ".mp4",
  ".png",
  ".svg",
  ".ico",
  ".jpg",
  ".jpeg",
  ".webp",
  ".woff2",
]);

const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RANGE_SPEC_RE = /^(\d*)-(\d*)$/;

function parseSingleByteRangeSpec(spec, sizeBig) {
  const match = RANGE_SPEC_RE.exec(spec);
  if (!match) {
    return { syntaxValid: false, satisfiable: false };
  }

  const startStr = match[1];
  const endStr = match[2];

  if (startStr === "" && endStr === "") {
    return { syntaxValid: false, satisfiable: false };
  }

  if (startStr === "" && endStr !== "") {
    // Suffix byte-range: bytes=-N
    const suffix = BigInt(endStr);
    if (suffix === 0n || sizeBig === 0n) {
      return { syntaxValid: true, satisfiable: false };
    }
    const start = suffix >= sizeBig ? 0n : sizeBig - suffix;
    const end = sizeBig - 1n;
    return {
      syntaxValid: true,
      satisfiable: true,
      start: Number(start),
      end: Number(end),
      length: Number(end - start + 1n),
    };
  }

  if (startStr !== "" && endStr === "") {
    // Open-ended range: bytes=start-
    const start = BigInt(startStr);
    if (sizeBig === 0n || start >= sizeBig) {
      return { syntaxValid: true, satisfiable: false };
    }
    const end = sizeBig - 1n;
    return {
      syntaxValid: true,
      satisfiable: true,
      start: Number(start),
      end: Number(end),
      length: Number(end - start + 1n),
    };
  }

  // Closed range: bytes=start-end
  const start = BigInt(startStr);
  const rawEnd = BigInt(endStr);
  if (start > rawEnd) {
    return { syntaxValid: false, satisfiable: false };
  }
  if (sizeBig === 0n || start >= sizeBig) {
    return { syntaxValid: true, satisfiable: false };
  }
  const end = rawEnd >= sizeBig ? sizeBig - 1n : rawEnd;
  return {
    syntaxValid: true,
    satisfiable: true,
    start: Number(start),
    end: Number(end),
    length: Number(end - start + 1n),
  };
}

/**
 * Pure RFC 9110 Byte-Range parser using BigInt arithmetic.
 *
 * Returns one of:
 * - `{ kind: "none" }` → serve full 200 OK
 * - `{ kind: "partial", start, end, length }` → serve 206 Partial Content
 * - `{ kind: "unsatisfiable" }` → serve 416 Range Not Satisfiable
 */
export function parseByteRange(rangeHeader, fileSize) {
  if (rangeHeader === undefined || rangeHeader === null) {
    return { kind: "none" };
  }
  const raw = Array.isArray(rangeHeader) ? rangeHeader.join(", ") : rangeHeader;
  if (typeof raw !== "string") {
    return { kind: "none" };
  }

  const trimmed = raw.trim();
  if (trimmed === "") {
    return { kind: "none" };
  }

  if (typeof fileSize !== "number" || !Number.isInteger(fileSize) || fileSize < 0) {
    return { kind: "unsatisfiable" };
  }

  const eqIdx = trimmed.indexOf("=");
  if (eqIdx === -1) {
    return { kind: "unsatisfiable" };
  }

  const unit = trimmed.slice(0, eqIdx);
  const rawSet = trimmed.slice(eqIdx + 1);

  if (!HTTP_TOKEN_RE.test(unit)) {
    return { kind: "unsatisfiable" };
  }

  // RFC 9110 §14.1.1 / §14.2: unknown valid range units MUST be ignored (serve 200 OK)
  if (unit.toLowerCase() !== "bytes") {
    return { kind: "none" };
  }

  // RFC 9110 §14.1.1: ranges-specifier = range-unit "=" range-set (no leading whitespace after "=")
  if (rawSet === "" || /^\s/.test(rawSet)) {
    return { kind: "unsatisfiable" };
  }

  const parts = rawSet.split(",").map((part) => part.trim());
  if (parts.some((part) => part === "")) {
    return { kind: "unsatisfiable" };
  }

  const sizeBig = BigInt(fileSize);
  const parsedParts = parts.map((part) => parseSingleByteRangeSpec(part, sizeBig));

  if (parsedParts.length === 1) {
    const single = parsedParts[0];
    if (!single.syntaxValid || !single.satisfiable) {
      return { kind: "unsatisfiable" };
    }
    return {
      kind: "partial",
      start: single.start,
      end: single.end,
      length: single.length,
    };
  }

  // Multi-range handling (RFC 9110 §14.2):
  // If any spec is malformed or zero specs are satisfiable → 416;
  // otherwise serve full 200 OK (never silently drop secondary ranges).
  if (parsedParts.some((p) => !p.syntaxValid)) {
    return { kind: "unsatisfiable" };
  }
  if (!parsedParts.some((p) => p.satisfiable)) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "none" };
}

/**
 * Pure static request-target validator & classifier operating on RAW `req.url`.
 */
export function resolveStaticRequestTarget(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/")) {
    return { ok: false, status: 400, message: "Bad Request" };
  }

  const qIdx = rawUrl.indexOf("?");
  const hIdx = rawUrl.indexOf("#");
  let cut = rawUrl.length;
  if (qIdx !== -1 && qIdx < cut) cut = qIdx;
  if (hIdx !== -1 && hIdx < cut) cut = hIdx;
  const rawPath = rawUrl.slice(0, cut);

  // Pre-decode security rejections (400 Bad Request)
  if (
    rawPath.startsWith("//") ||
    /[\x00-\x1f\x7f]/.test(rawPath) ||
    /%00/i.test(rawPath) ||
    rawPath.includes("\\") ||
    /%5c/i.test(rawPath) ||
    /%2f/i.test(rawPath)
  ) {
    return { ok: false, status: 400, message: "Bad Request" };
  }

  if (rawPath.split("/").some((seg) => seg === "." || seg === "..")) {
    return { ok: false, status: 400, message: "Bad Request" };
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return { ok: false, status: 400, message: "Malformed percent-encoding" };
  }

  // Post-decode security rejections
  if (
    /[\x00-\x1f\x7f]/.test(decodedPath) ||
    decodedPath.includes("\\") ||
    decodedPath.includes("//")
  ) {
    return { ok: false, status: 400, message: "Bad Request" };
  }

  const decodedSegments = decodedPath.split("/");
  if (decodedSegments.some((seg) => seg === "." || seg === "..")) {
    return { ok: false, status: 400, message: "Bad Request" };
  }

  // Block hidden dotfiles/directories (e.g. /.env, /.git/config)
  if (decodedSegments.some((seg) => seg.length > 0 && seg.startsWith("."))) {
    return { ok: false, status: 403, message: "Forbidden" };
  }

  // 1. Root HTML shell
  if (decodedPath === "/") {
    return {
      ok: true,
      candidates: ["index.html"],
      contentType: "text/html; charset=utf-8",
      cacheControl: "no-cache",
    };
  }

  // 2. PWA Manifest routes
  if (decodedPath === "/manifest.webmanifest") {
    return {
      ok: true,
      candidates: ["manifest.webmanifest"],
      contentType: "application/manifest+json; charset=utf-8",
      cacheControl: "no-cache",
    };
  }
  if (decodedPath === "/manifest.json") {
    return {
      ok: true,
      candidates: ["manifest.webmanifest", "manifest.json"],
      contentType: "application/manifest+json; charset=utf-8",
      cacheControl: "no-cache",
    };
  }

  // 3. Service worker
  if (decodedPath === "/sw.js") {
    return {
      ok: true,
      candidates: ["sw.js"],
      contentType: "application/javascript; charset=utf-8",
      cacheControl: "no-cache",
    };
  }

  // 4. Strict Video & Poster catalog validation
  if (decodedPath === "/videos" || decodedPath.startsWith("/videos/")) {
    if (
      decodedPath === "/videos" ||
      decodedPath === "/videos/" ||
      decodedPath === "/videos/posters" ||
      decodedPath === "/videos/posters/"
    ) {
      return { ok: false, status: 404, message: "Not Found" };
    }

    const posterMatch = /^\/videos\/posters\/([^/]+)$/.exec(decodedPath);
    if (posterMatch) {
      const filename = posterMatch[1];
      if (!filename.endsWith(".png")) {
        return { ok: false, status: 404, message: "Not Found" };
      }
      const slug = filename.slice(0, -4);
      if (!VALID_SLUG_RE.test(slug)) {
        return { ok: false, status: 400, message: "Invalid movement slug" };
      }
      if (!getMovementBySlug(slug)) {
        return { ok: false, status: 404, message: "Not Found" };
      }
      return {
        ok: true,
        candidates: [`videos/posters/${slug}.png`],
        contentType: "image/png",
        cacheControl: "public, max-age=86400",
      };
    }

    const videoMatch = /^\/videos\/([^/]+)$/.exec(decodedPath);
    if (videoMatch) {
      const filename = videoMatch[1];
      if (!filename.endsWith(".mp4")) {
        return { ok: false, status: 404, message: "Not Found" };
      }
      const slug = filename.slice(0, -4);
      if (!VALID_SLUG_RE.test(slug)) {
        return { ok: false, status: 400, message: "Invalid movement slug" };
      }
      if (!getMovementBySlug(slug)) {
        return { ok: false, status: 404, message: "Not Found" };
      }
      return {
        ok: true,
        candidates: [`videos/${slug}.mp4`],
        contentType: "video/mp4",
        cacheControl: "public, max-age=86400",
      };
    }

    return { ok: false, status: 404, message: "Not Found" };
  }

  // 5. General static files (icons, CSS, JS, favicon, etc.)
  if (decodedPath.endsWith("/")) {
    return { ok: false, status: 404, message: "Not Found" };
  }

  const relativePath = decodedPath.slice(1);
  const ext = path.extname(relativePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const cacheControl = MEDIA_CACHE_EXTS.has(ext) ? "public, max-age=86400" : "no-cache";

  return {
    ok: true,
    candidates: [relativePath],
    contentType,
    cacheControl,
  };
}

function isStrictlyInsideDir(realRoot, realCandidate) {
  const rel = path.relative(realRoot, realCandidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function hasDotfileSegment(relativePath) {
  return relativePath.split(path.sep).some((seg) => seg.length > 0 && seg.startsWith("."));
}

function sendPlainError(req, res, statusCode, message, extraHeaders = {}) {
  const body = `${message}\n`;
  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    ...extraHeaders,
  };
  if (!res.headersSent) {
    res.writeHead(statusCode, headers);
  }
  if (req.method === "HEAD") {
    res.end();
  } else {
    res.end(body);
  }
}

function matchesIfRange(ifRangeHeader, etag, lastModified) {
  if (ifRangeHeader === undefined || ifRangeHeader === null) {
    return true;
  }
  const raw = Array.isArray(ifRangeHeader)
    ? ifRangeHeader.length === 1
      ? ifRangeHeader[0]
      : ""
    : ifRangeHeader;
  if (typeof raw !== "string") {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return false;
  }
  // RFC 9110 §13.1.5: weak ETags never match If-Range; strong ETags match exact string
  if (trimmed.startsWith("W/")) {
    return false;
  }
  if (trimmed.startsWith('"')) {
    return trimmed === etag;
  }
  return trimmed === lastModified;
}

function matchesIfNoneMatch(ifNoneMatchHeader, etag) {
  if (ifNoneMatchHeader === undefined || ifNoneMatchHeader === null) {
    return false;
  }
  const raw = Array.isArray(ifNoneMatchHeader) ? ifNoneMatchHeader.join(",") : ifNoneMatchHeader;
  if (typeof raw !== "string" || raw.trim() === "") {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed === "*") {
    return true;
  }
  const tags = trimmed.split(",").map((t) => t.trim());
  for (const tag of tags) {
    const normalized = tag.startsWith("W/") ? tag.slice(2) : tag;
    if (normalized === etag) {
      return true;
    }
  }
  return false;
}

async function resolveVerifiedFile(configuredRoot, candidates) {
  let realRoot;
  try {
    realRoot = await fsp.realpath(configuredRoot);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { ok: false, status: 404, message: "Not Found" };
    }
    return { ok: false, status: 500, message: "Internal Server Error" };
  }

  for (const relativePath of candidates) {
    const candidatePath = path.resolve(configuredRoot, relativePath);
    if (!isStrictlyInsideDir(configuredRoot, candidatePath)) {
      return { ok: false, status: 403, message: "Forbidden" };
    }

    let realFilePath;
    try {
      realFilePath = await fsp.realpath(candidatePath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR" || err?.code === "ENAMETOOLONG") {
        continue;
      }
      if (err?.code === "EACCES" || err?.code === "EPERM" || err?.code === "ELOOP") {
        return { ok: false, status: 403, message: "Forbidden" };
      }
      return { ok: false, status: 500, message: "Internal Server Error" };
    }

    if (!isStrictlyInsideDir(realRoot, realFilePath)) {
      return { ok: false, status: 403, message: "Forbidden" };
    }

    if (hasDotfileSegment(path.relative(realRoot, realFilePath))) {
      return { ok: false, status: 403, message: "Forbidden" };
    }

    let stat;
    try {
      stat = await fsp.stat(realFilePath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR" || err?.code === "ENAMETOOLONG") {
        continue;
      }
      if (err?.code === "EACCES" || err?.code === "EPERM" || err?.code === "ELOOP") {
        return { ok: false, status: 403, message: "Forbidden" };
      }
      return { ok: false, status: 500, message: "Internal Server Error" };
    }

    if (!stat.isFile()) {
      continue;
    }

    try {
      await fsp.access(realFilePath, fs.constants.R_OK);
    } catch (err) {
      if (err?.code === "EACCES" || err?.code === "EPERM") {
        return { ok: false, status: 403, message: "Forbidden" };
      }
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR" || err?.code === "ENAMETOOLONG") {
        continue;
      }
      return { ok: false, status: 500, message: "Internal Server Error" };
    }

    return { ok: true, realFilePath, stat };
  }

  return { ok: false, status: 404, message: "Not Found" };
}

/**
 * Verifies how many canonical catalog MP4 videos under `publicDir/videos/`
 * are real, readable, non-empty regular files strictly contained inside
 * `publicDir` (blocking symlink escapes, dotfile targets, and circular links).
 */
export async function checkCatalogVideoHealth(publicDir) {
  const total = MOVEMENT_CATALOG.length;
  const configuredRoot = path.resolve(publicDir);

  let realRoot;
  try {
    realRoot = await fsp.realpath(configuredRoot);
  } catch {
    return { present: 0, total, missing: total };
  }

  const videosDir = path.join(configuredRoot, "videos");
  const checks = await Promise.all(
    MOVEMENT_CATALOG.map(async (movement) => {
      const candidatePath = path.resolve(videosDir, `${movement.slug}.mp4`);
      if (!isStrictlyInsideDir(configuredRoot, candidatePath)) {
        return false;
      }
      try {
        const realFilePath = await fsp.realpath(candidatePath);
        if (!isStrictlyInsideDir(realRoot, realFilePath)) {
          return false;
        }
        if (hasDotfileSegment(path.relative(realRoot, realFilePath))) {
          return false;
        }
        const stat = await fsp.stat(realFilePath);
        if (!stat.isFile() || stat.size <= 0) {
          return false;
        }
        await fsp.access(realFilePath, fs.constants.R_OK);
        return true;
      } catch {
        return false;
      }
    })
  );

  let present = 0;
  for (const ok of checks) {
    if (ok) present += 1;
  }
  return {
    present,
    total,
    missing: total - present,
  };
}

/**
 * Creates the static & RFC 9110 Range media request handler for `publicDir`.
 */
export function createStaticHandler({ publicDir }) {
  const configuredRoot = path.resolve(publicDir);

  return async function handleStaticRequest(req, res) {
    const method = (req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendPlainError(req, res, 405, "Method Not Allowed", {
        Allow: "GET, HEAD",
      });
      return;
    }

    const target = resolveStaticRequestTarget(typeof req.url === "string" ? req.url : "/");
    if (!target.ok) {
      sendPlainError(req, res, target.status, target.message);
      return;
    }

    const resolved = await resolveVerifiedFile(configuredRoot, target.candidates);
    if (!resolved.ok) {
      sendPlainError(req, res, resolved.status, resolved.message);
      return;
    }

    const { realFilePath, stat } = resolved;
    const fileSize = stat.size;
    const etag = `"${fileSize.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
    const lastModified = stat.mtime.toUTCString();

    const baseHeaders = {
      "Content-Type": target.contentType,
      "Accept-Ranges": "bytes",
      ETag: etag,
      "Last-Modified": lastModified,
      "Cache-Control": target.cacheControl,
      "X-Content-Type-Options": "nosniff",
    };

    // RFC 9110 §13.2.2: Evaluate If-None-Match (Step 3) before If-Range / Range (Step 5)
    if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
      res.writeHead(304, {
        ETag: etag,
        "Last-Modified": lastModified,
        "Cache-Control": target.cacheControl,
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
      });
      res.end();
      return;
    }

    const rawRangeHeader = req.headers.range;
    const hasRangeHeader =
      rawRangeHeader !== undefined &&
      rawRangeHeader !== null &&
      String(rawRangeHeader).trim() !== "";

    // Evaluate If-Range before applying Range
    let rangeResult = { kind: "none" };
    if (hasRangeHeader && matchesIfRange(req.headers["if-range"], etag, lastModified)) {
      rangeResult = parseByteRange(rawRangeHeader, fileSize);
    }

    if (rangeResult.kind === "unsatisfiable") {
      res.writeHead(416, {
        "Content-Range": `bytes */${fileSize}`,
        "Content-Length": "0",
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end();
      return;
    }

    const statusCode = rangeResult.kind === "partial" ? 206 : 200;
    const responseHeaders =
      rangeResult.kind === "partial"
        ? {
            ...baseHeaders,
            "Content-Range": `bytes ${rangeResult.start}-${rangeResult.end}/${fileSize}`,
            "Content-Length": String(rangeResult.length),
          }
        : {
            ...baseHeaders,
            "Content-Length": String(fileSize),
          };

    // HEAD requests NEVER open a file descriptor
    if (method === "HEAD") {
      res.writeHead(statusCode, responseHeaders);
      res.end();
      return;
    }

    // 0-byte 200 OK short-circuit (avoids empty ReadStream edge cases)
    if (statusCode === 200 && fileSize === 0) {
      try {
        await fsp.access(realFilePath, fs.constants.R_OK);
      } catch (err) {
        if (err?.code === "EACCES" || err?.code === "EPERM") {
          sendPlainError(req, res, 403, "Forbidden");
          return;
        }
        if (err?.code === "ENOENT" || err?.code === "EISDIR" || err?.code === "ENAMETOOLONG") {
          sendPlainError(req, res, 404, "Not Found");
          return;
        }
        sendPlainError(req, res, 500, "Internal Server Error");
        return;
      }
      res.writeHead(200, responseHeaders);
      res.end();
      return;
    }

    const stream = fs.createReadStream(
      realFilePath,
      rangeResult.kind === "partial"
        ? { start: rangeResult.start, end: rangeResult.end }
        : undefined
    );

    let closed = false;
    const destroyStream = () => {
      if (closed) return;
      closed = true;
      if (!stream.destroyed) {
        stream.destroy();
      }
    };

    res.on("close", () => {
      if (!res.writableEnded) {
        destroyStream();
      }
    });
    res.on("error", destroyStream);
    req.on("error", destroyStream);

    stream.once("open", () => {
      if (closed || res.destroyed || res.writableEnded) {
        destroyStream();
        return;
      }
      res.writeHead(statusCode, responseHeaders);
      stream.pipe(res);
    });

    stream.on("end", () => {
      closed = true;
    });

    stream.on("error", (err) => {
      destroyStream();
      if (!res.headersSent) {
        if (err?.code === "EACCES" || err?.code === "EPERM") {
          sendPlainError(req, res, 403, "Forbidden");
        } else if (
          err?.code === "ENOENT" ||
          err?.code === "EISDIR" ||
          err?.code === "ENAMETOOLONG"
        ) {
          sendPlainError(req, res, 404, "Not Found");
        } else {
          sendPlainError(req, res, 500, "Internal Server Error");
        }
      } else if (!res.writableEnded) {
        res.destroy(err);
      }
    });
  };
}
