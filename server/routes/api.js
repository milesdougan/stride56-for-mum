/**
 * Stride50 REST API Route Handler (`server/routes/api.js`).
 *
 * Implements all 11 Contract 3 REST endpoints with strict validation, 64 KB body
 * protection, prototype-pollution guards, M1 routine integration, M2 set-warning
 * & spacing guardrail integration, and uniform JSON error envelopes.
 */

import { randomUUID } from "node:crypto";
import {
  WEEKLY_PLAN,
  applyDayOrder,
  getPlan,
  getDayById,
  getActivityById,
} from "../../public/js/domain/routine.js";
import {
  evaluateSetWarnings,
  resolveEffectiveTargetSets,
  validateTargetSetsOverride,
  checkDaySwapSpacing,
} from "../../public/js/domain/set-warnings.js";
import {
  CANONICAL_DAY_MAP,
  MAX_NOTES_LENGTH,
  MAX_REST_SECONDS_OVERRIDE,
  MAX_SESSION_DURATION_SECONDS,
  MAX_SETS_VALUE,
  REST_CHECKLIST_IDS_BY_DAY,
  VALID_PLAYBACK_RATES,
  VALID_REST_FEELINGS,
  createInitialActivityState,
  createInitialRestDayState,
  createInitialState,
  hasForbiddenKeysDeep,
  isPlainObject,
  isValidIsoTimestamp,
} from "../lib/store.js";
import { checkCatalogVideoHealth } from "./static.js";

export const MAX_API_BODY_BYTES = 65_536; // 64 KiB strict cap

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const VALID_PLAYBACK_RATE_SET = new Set(VALID_PLAYBACK_RATES);
const VALID_REST_FEELING_SET = new Set(VALID_REST_FEELINGS);

const ALLOWED_ACTIVITY_PATCH_KEYS = new Set([
  "completedSets",
  "targetSetsOverride",
  "restSecondsOverride",
  "completed",
  "completedEarly",
  "overSetConfirmed",
]);

const ALLOWED_SESSION_LOG_KEYS = new Set([
  "dayId",
  "activityId",
  "startedAt",
  "endedAt",
  "durationSeconds",
  "setsCompletedAtLog",
  "rpe",
  "notes",
  "durationMs",
]);

const ALLOWED_REST_DAY_KEYS = new Set([
  "checkedItemIds",
  "feeling",
  "notes",
  "completed",
]);

const ALLOWED_PREFERENCES_KEYS = new Set([
  "soundEnabled",
  "hapticsEnabled",
  "autoStartRest",
  "defaultPlaybackRate",
]);

const ALLOWED_SWAP_KEYS = new Set(["dayIdA", "dayIdB", "confirmed"]);
const ALLOWED_RESET_KEYS = new Set(["scope", "dayId"]);

export class HttpError extends Error {
  constructor(status, error, message, details = undefined, extraHeaders = undefined) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.error = error;
    this.details = details;
    this.extraHeaders = extraHeaders;
  }
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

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

function decodePathSegment(rawSegment) {
  if (
    typeof rawSegment !== "string" ||
    rawSegment.length === 0 ||
    /%2f/i.test(rawSegment) ||
    /%5c/i.test(rawSegment) ||
    /%00/i.test(rawSegment)
  ) {
    throw new HttpError(400, "INVALID_PARAM", "Malformed URL path parameter.");
  }

  let decoded;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new HttpError(400, "INVALID_PARAM", "Malformed URL percent-encoding.");
  }

  if (
    decoded.length === 0 ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(decoded)
  ) {
    throw new HttpError(400, "INVALID_PARAM", "Malformed URL path parameter.");
  }

  return decoded;
}

function sendJson(req, res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  const byteLength = Buffer.byteLength(body, "utf8");
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(byteLength),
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

function sendMethodNotAllowed(req, res, allowedMethods) {
  sendJson(
    req,
    res,
    405,
    {
      error: "METHOD_NOT_ALLOWED",
      message: `Method ${req.method} is not allowed for this endpoint.`,
    },
    {
      Allow: allowedMethods.join(", "),
    }
  );
}

/**
 * Reads and parses a JSON object body with strict UTF-8 byte cap (64 KiB)
 * and deep prototype-pollution rejection.
 *
 * Avoids premature req.destroy() on 413 so clients receive the 413 JSON response
 * cleanly instead of hitting ECONNRESET/EPIPE.
 */
async function readJsonBody(req, { maxBytes = MAX_API_BODY_BYTES, allowEmpty = false } = {}) {
  const rawContentLength = req.headers["content-length"];
  if (rawContentLength !== undefined) {
    const parsedLength = Number(Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      req.on("error", () => {});
      req.resume();
      throw new HttpError(
        413,
        "PAYLOAD_TOO_LARGE",
        "Request body exceeds 64 KB limit.",
        undefined,
        { Connection: "close" }
      );
    }
  }

  const rawBuffer = await new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let tooLarge = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (tooLarge) {
        return;
      }
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        // Keep draining incoming bytes rather than destroying the socket immediately
        finishError(
          new HttpError(
            413,
            "PAYLOAD_TOO_LARGE",
            "Request body exceeds 64 KB limit.",
            undefined,
            { Connection: "close" }
          )
        );
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes));
    });

    req.on("aborted", () => {
      finishError(new HttpError(400, "REQUEST_ABORTED", "Request body stream was aborted."));
    });

    req.on("error", () => {
      finishError(new HttpError(400, "REQUEST_ERROR", "Error reading request body."));
    });
  });

  if (rawBuffer.length === 0) {
    if (allowEmpty) {
      return {};
    }
    throw new HttpError(400, "INVALID_JSON", "Request body must be a JSON object.");
  }

  let rawText;
  try {
    rawText = STRICT_UTF8_DECODER.decode(rawBuffer);
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body must be valid UTF-8 JSON.");
  }
  if (rawText.trim() === "") {
    if (allowEmpty) {
      return {};
    }
    throw new HttpError(400, "INVALID_JSON", "Request body must be a JSON object.");
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Malformed JSON request body.");
  }

  if (hasForbiddenKeysDeep(parsed)) {
    throw new HttpError(
      400,
      "FORBIDDEN_KEY",
      "Request body contains a forbidden property key."
    );
  }

  if (!isPlainObject(parsed)) {
    throw new HttpError(400, "INVALID_BODY", "Request body must be a JSON object.");
  }

  return parsed;
}

function assertAllowedKeys(body, allowedSet) {
  for (const key of Object.keys(body)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(
        400,
        "UNKNOWN_FIELD",
        `Unknown or disallowed field "${key}".`,
        { field: key }
      );
    }
  }
}

async function computeVideoHealth(publicDir) {
  const { present, missing } = await checkCatalogVideoHealth(publicDir);
  return {
    videoCount: present,
    missingVideos: missing,
  };
}

/**
 * Matches raw `/api/...` pathname into a concrete route + decoded params.
 * Returns null if the path does not correspond to any known API route.
 */
function matchApiRoute(rawPath) {
  if (rawPath === "/api/health") {
    return { name: "health", allowedMethods: ["GET", "HEAD"], params: {} };
  }
  if (rawPath === "/api/network-info") {
    return { name: "network-info", allowedMethods: ["GET", "HEAD"], params: {} };
  }
  if (rawPath === "/api/plan") {
    return { name: "plan", allowedMethods: ["GET", "HEAD"], params: {} };
  }
  if (rawPath === "/api/state") {
    return { name: "state", allowedMethods: ["GET", "HEAD"], params: {} };
  }
  if (rawPath === "/api/sessions/log") {
    return { name: "sessions-log-create", allowedMethods: ["POST"], params: {} };
  }
  if (rawPath === "/api/preferences") {
    return { name: "preferences", allowedMethods: ["PATCH"], params: {} };
  }
  if (rawPath === "/api/schedule/swap") {
    return { name: "schedule-swap", allowedMethods: ["POST"], params: {} };
  }
  if (rawPath === "/api/reset") {
    return { name: "reset", allowedMethods: ["POST"], params: {} };
  }

  const parts = rawPath.split("/");
  // parts[0] === "", parts[1] === "api"

  // /api/activities/:dayId/:activityId
  if (parts.length === 5 && parts[2] === "activities" && parts[3] !== "" && parts[4] !== "") {
    return {
      name: "activity-patch",
      allowedMethods: ["PATCH"],
      params: {
        dayId: decodePathSegment(parts[3]),
        activityId: decodePathSegment(parts[4]),
      },
    };
  }

  // /api/sessions/log/:logId
  if (parts.length === 5 && parts[2] === "sessions" && parts[3] === "log" && parts[4] !== "") {
    return {
      name: "sessions-log-delete",
      allowedMethods: ["DELETE"],
      params: {
        logId: decodePathSegment(parts[4]),
      },
    };
  }

  // /api/rest-day/:dayId
  if (parts.length === 4 && parts[2] === "rest-day" && parts[3] !== "") {
    return {
      name: "rest-day-post",
      allowedMethods: ["POST"],
      params: {
        dayId: decodePathSegment(parts[3]),
      },
    };
  }

  return null;
}

/**
 * Creates the `/api/*` request handler wired to the store, media dir, and network info provider.
 */
export function createApiHandler({
  store,
  publicDir,
  getNetworkInfo,
  startedAtMs = Date.now(),
  version = "1.0.0",
  logger = console,
}) {
  return async function handleApiRequest(req, res, rawPathArg) {
    try {
      const rawPath = typeof rawPathArg === "string" ? rawPathArg : extractRawPath(req.url || "");

      if (
        !rawPath.startsWith("/api") ||
        /[\x00-\x1f\x7f]/.test(rawPath) ||
        /%00/i.test(rawPath) ||
        rawPath.includes("\\") ||
        /%5c/i.test(rawPath)
      ) {
        throw new HttpError(400, "BAD_REQUEST", "Malformed API request URL.");
      }

      const route = matchApiRoute(rawPath);
      if (!route) {
        throw new HttpError(404, "NOT_FOUND", "API endpoint not found.");
      }

      const method = (req.method || "GET").toUpperCase();
      if (!route.allowedMethods.includes(method)) {
        sendMethodNotAllowed(req, res, route.allowedMethods);
        return;
      }

      switch (route.name) {
        case "health": {
          const { videoCount, missingVideos } = await computeVideoHealth(publicDir);
          const uptimeSeconds = Math.max(0, Number(((Date.now() - startedAtMs) / 1000).toFixed(3)));
          sendJson(req, res, 200, {
            status: "ok",
            version,
            uptimeSeconds,
            videoCount,
            missingVideos,
            timestamp: new Date().toISOString(),
          });
          return;
        }

        case "network-info": {
          const info = await getNetworkInfo();
          sendJson(req, res, 200, info);
          return;
        }

        case "plan": {
          const state = await store.getState();
          sendJson(req, res, 200, getPlan(state.dayOrder));
          return;
        }

        case "state": {
          const state = await store.getState();
          sendJson(req, res, 200, state);
          return;
        }

        case "activity-patch": {
          const { dayId, activityId } = route.params;
          const body = await readJsonBody(req, { allowEmpty: false });

          const activityPlan = getActivityById(dayId, activityId);
          if (!activityPlan) {
            throw new HttpError(
              404,
              "ACTIVITY_NOT_FOUND",
              `Activity "${dayId}/${activityId}" was not found.`
            );
          }

          assertAllowedKeys(body, ALLOWED_ACTIVITY_PATCH_KEYS);
          const keys = Object.keys(body);
          if (keys.length === 0) {
            throw new HttpError(
              400,
              "EMPTY_PATCH",
              "Provide at least one updatable activity field."
            );
          }

          const updates = {};

          if (Object.hasOwn(body, "completedSets")) {
            const v = body.completedSets;
            if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_SETS_VALUE) {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                `completedSets must be an integer between 0 and ${MAX_SETS_VALUE}.`,
                { field: "completedSets" }
              );
            }
            updates.completedSets = normalizeZero(v);
          }

          if (Object.hasOwn(body, "targetSetsOverride")) {
            const v = body.targetSetsOverride;
            if (v === null) {
              updates.targetSetsOverride = null;
            } else {
              const validation = validateTargetSetsOverride(v, activityPlan.maxSafeSets);
              if (!validation.valid) {
                throw new HttpError(
                  400,
                  "VALIDATION_ERROR",
                  "targetSetsOverride must be null or an integer between 1 and 10.",
                  { field: "targetSetsOverride" }
                );
              }
              updates.targetSetsOverride = validation.clamped;
            }
          }

          if (Object.hasOwn(body, "restSecondsOverride")) {
            const v = body.restSecondsOverride;
            if (v === null) {
              updates.restSecondsOverride = null;
            } else if (
              typeof v === "number" &&
              Number.isInteger(v) &&
              v >= 0 &&
              v <= MAX_REST_SECONDS_OVERRIDE
            ) {
              updates.restSecondsOverride = normalizeZero(v);
            } else {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                `restSecondsOverride must be null or an integer between 0 and ${MAX_REST_SECONDS_OVERRIDE}.`,
                { field: "restSecondsOverride" }
              );
            }
          }

          for (const boolKey of ["completed", "completedEarly", "overSetConfirmed"]) {
            if (Object.hasOwn(body, boolKey)) {
              if (typeof body[boolKey] !== "boolean") {
                throw new HttpError(
                  400,
                  "VALIDATION_ERROR",
                  `${boolKey} must be a boolean.`,
                  { field: boolKey }
                );
              }
              updates[boolKey] = body[boolKey];
            }
          }

          const { state, result } = await store.update((draft, { nowIso }) => {
            const actState = draft.activities[dayId][activityId];
            Object.assign(actState, updates);

            const effectiveTarget = resolveEffectiveTargetSets(actState, activityPlan);

            if (
              actState.completed !== true ||
              activityPlan.optional === true ||
              actState.completedSets >= effectiveTarget
            ) {
              actState.completedEarly = false;
            }

            if (
              actState.completedSets <= effectiveTarget &&
              actState.completedSets <= activityPlan.maxSafeSets
            ) {
              actState.overSetConfirmed = false;
            }

            actState.lastUpdatedAt = nowIso;
            draft.updatedAt = nowIso;

            const warnings = evaluateSetWarnings(actState, activityPlan);
            return { warnings };
          });

          sendJson(req, res, 200, {
            activityState: state.activities[dayId][activityId],
            warnings: result.warnings,
            summary: state.summary,
            updatedAt: state.updatedAt,
          });
          return;
        }

        case "sessions-log-create": {
          const body = await readJsonBody(req, { allowEmpty: false });
          assertAllowedKeys(body, ALLOWED_SESSION_LOG_KEYS);

          if (typeof body.dayId !== "string" || body.dayId.trim() === "") {
            throw new HttpError(400, "VALIDATION_ERROR", "dayId must be a non-empty string.", {
              field: "dayId",
            });
          }
          if (typeof body.activityId !== "string" || body.activityId.trim() === "") {
            throw new HttpError(
              400,
              "VALIDATION_ERROR",
              "activityId must be a non-empty string.",
              { field: "activityId" }
            );
          }

          const activityPlan = getActivityById(body.dayId, body.activityId);
          if (!activityPlan) {
            throw new HttpError(
              404,
              "ACTIVITY_NOT_FOUND",
              `Activity "${body.dayId}/${body.activityId}" was not found.`
            );
          }

          if (!isValidIsoTimestamp(body.startedAt)) {
            throw new HttpError(
              400,
              "VALIDATION_ERROR",
              "startedAt must be a valid ISO-8601 timestamp.",
              { field: "startedAt" }
            );
          }
          if (!isValidIsoTimestamp(body.endedAt)) {
            throw new HttpError(
              400,
              "VALIDATION_ERROR",
              "endedAt must be a valid ISO-8601 timestamp.",
              { field: "endedAt" }
            );
          }
          if (Date.parse(body.endedAt) < Date.parse(body.startedAt)) {
            throw new HttpError(
              400,
              "INVALID_TIME_RANGE",
              "endedAt must be greater than or equal to startedAt."
            );
          }

          if (
            typeof body.durationSeconds !== "number" ||
            !Number.isInteger(body.durationSeconds) ||
            body.durationSeconds < 1 ||
            body.durationSeconds > MAX_SESSION_DURATION_SECONDS
          ) {
            throw new HttpError(
              400,
              "VALIDATION_ERROR",
              `durationSeconds must be an integer between 1 and ${MAX_SESSION_DURATION_SECONDS}.`,
              { field: "durationSeconds" }
            );
          }

          if (
            typeof body.setsCompletedAtLog !== "number" ||
            !Number.isInteger(body.setsCompletedAtLog) ||
            body.setsCompletedAtLog < 0 ||
            body.setsCompletedAtLog > MAX_SETS_VALUE
          ) {
            throw new HttpError(
              400,
              "VALIDATION_ERROR",
              `setsCompletedAtLog must be an integer between 0 and ${MAX_SETS_VALUE}.`,
              { field: "setsCompletedAtLog" }
            );
          }

          let rpe = null;
          if (Object.hasOwn(body, "rpe") && body.rpe !== undefined && body.rpe !== null) {
            if (typeof body.rpe !== "number" || !Number.isFinite(body.rpe) || body.rpe < 1 || body.rpe > 10) {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                "rpe must be null or a finite number between 1 and 10.",
                { field: "rpe" }
              );
            }
            rpe = body.rpe;
          }

          let notes = "";
          if (Object.hasOwn(body, "notes") && body.notes !== undefined && body.notes !== null) {
            if (typeof body.notes !== "string" || body.notes.length > MAX_NOTES_LENGTH) {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                `notes must be a string with at most ${MAX_NOTES_LENGTH} characters.`,
                { field: "notes" }
              );
            }
            notes = body.notes;
          }

          if (
            Object.hasOwn(body, "durationMs") &&
            body.durationMs !== undefined &&
            body.durationMs !== null
          ) {
            if (
              typeof body.durationMs !== "number" ||
              !Number.isFinite(body.durationMs) ||
              body.durationMs < 0
            ) {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                "durationMs must be a finite non-negative number when provided.",
                { field: "durationMs" }
              );
            }
          }

          const { state, result } = await store.update((draft, { nowIso }) => {
            const entry = {
              id: `log_${randomUUID()}`,
              dayId: body.dayId,
              activityId: body.activityId,
              activityTitle: activityPlan.title,
              category: activityPlan.category,
              startedAt: body.startedAt,
              endedAt: body.endedAt,
              durationSeconds: body.durationSeconds,
              setsCompletedAtLog: normalizeZero(body.setsCompletedAtLog),
              rpe,
              notes,
              loggedAt: nowIso,
            };

            draft.sessionLogs.unshift(entry);
            draft.activities[body.dayId][body.activityId].lastUpdatedAt = nowIso;
            draft.updatedAt = nowIso;

            return { entry };
          });

          sendJson(req, res, 201, {
            entry: result.entry,
            activityState: state.activities[body.dayId][body.activityId],
            summary: state.summary,
          });
          return;
        }

        case "sessions-log-delete": {
          const { logId } = route.params;

          const { state } = await store.update((draft, { nowIso }) => {
            const idx = draft.sessionLogs.findIndex((entry) => entry.id === logId);
            if (idx === -1) {
              throw new HttpError(404, "LOG_NOT_FOUND", "Session log entry not found.");
            }
            const [removed] = draft.sessionLogs.splice(idx, 1);
            if (
              Object.hasOwn(draft.activities, removed.dayId) &&
              Object.hasOwn(draft.activities[removed.dayId], removed.activityId)
            ) {
              draft.activities[removed.dayId][removed.activityId].lastUpdatedAt = nowIso;
            }
            draft.updatedAt = nowIso;
            return { deletedId: logId };
          });

          sendJson(req, res, 200, {
            deletedId: logId,
            summary: state.summary,
          });
          return;
        }

        case "rest-day-post": {
          const { dayId } = route.params;
          const body = await readJsonBody(req, { allowEmpty: false });

          const day = getDayById(dayId);
          if (!day) {
            throw new HttpError(404, "DAY_NOT_FOUND", `Day "${dayId}" was not found.`);
          }
          if (day.isRestDay !== true) {
            throw new HttpError(
              400,
              "NOT_A_REST_DAY",
              `Day "${dayId}" is not a scheduled rest day.`
            );
          }

          assertAllowedKeys(body, ALLOWED_REST_DAY_KEYS);
          if (Object.keys(body).length === 0) {
            throw new HttpError(
              400,
              "EMPTY_PAYLOAD",
              "Provide at least one rest-day field to update."
            );
          }

          const validChecklist = REST_CHECKLIST_IDS_BY_DAY.get(dayId) || new Set();
          const updates = {};

          if (Object.hasOwn(body, "checkedItemIds")) {
            if (!Array.isArray(body.checkedItemIds)) {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                "checkedItemIds must be an array of checklist item IDs.",
                { field: "checkedItemIds" }
              );
            }
            const deduped = [];
            const seen = new Set();
            for (const itemId of body.checkedItemIds) {
              if (typeof itemId !== "string" || !validChecklist.has(itemId)) {
                throw new HttpError(
                  400,
                  "VALIDATION_ERROR",
                  `Invalid rest-day checklist item ID "${String(itemId)}".`,
                  { field: "checkedItemIds" }
                );
              }
              if (!seen.has(itemId)) {
                seen.add(itemId);
                deduped.push(itemId);
              }
            }
            updates.checkedItemIds = deduped;
          }

          if (Object.hasOwn(body, "feeling")) {
            if (body.feeling === null) {
              updates.feeling = null;
            } else if (
              typeof body.feeling === "string" &&
              VALID_REST_FEELING_SET.has(body.feeling)
            ) {
              updates.feeling = body.feeling;
            } else {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                `feeling must be null or one of: ${VALID_REST_FEELINGS.join(", ")}.`,
                { field: "feeling" }
              );
            }
          }

          if (Object.hasOwn(body, "notes")) {
            if (body.notes === null) {
              updates.notes = "";
            } else if (typeof body.notes === "string" && body.notes.length <= MAX_NOTES_LENGTH) {
              updates.notes = body.notes;
            } else {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                `notes must be a string with at most ${MAX_NOTES_LENGTH} characters.`,
                { field: "notes" }
              );
            }
          }

          if (Object.hasOwn(body, "completed")) {
            if (typeof body.completed !== "boolean") {
              throw new HttpError(400, "VALIDATION_ERROR", "completed must be a boolean.", {
                field: "completed",
              });
            }
            updates.completed = body.completed;
          }

          const { state } = await store.update((draft, { nowIso }) => {
            if (!Object.hasOwn(draft.restDays, dayId)) {
              draft.restDays[dayId] = createInitialRestDayState();
            }
            const restState = draft.restDays[dayId];
            const prevCompletedAt = restState.completedAt;
            Object.assign(restState, updates);

            if (Object.hasOwn(updates, "completed")) {
              restState.completedAt = updates.completed ? prevCompletedAt ?? nowIso : null;
            }
            restState.updatedAt = nowIso;
            draft.updatedAt = nowIso;
          });

          sendJson(req, res, 200, {
            restDayState: state.restDays[dayId],
            summary: state.summary,
            updatedAt: state.updatedAt,
          });
          return;
        }

        case "preferences": {
          const body = await readJsonBody(req, { allowEmpty: false });
          assertAllowedKeys(body, ALLOWED_PREFERENCES_KEYS);

          if (Object.keys(body).length === 0) {
            throw new HttpError(
              400,
              "EMPTY_PATCH",
              "Provide at least one preference field to update."
            );
          }

          const updates = {};
          for (const boolKey of ["soundEnabled", "hapticsEnabled", "autoStartRest"]) {
            if (Object.hasOwn(body, boolKey)) {
              if (typeof body[boolKey] !== "boolean") {
                throw new HttpError(400, "VALIDATION_ERROR", `${boolKey} must be a boolean.`, {
                  field: boolKey,
                });
              }
              updates[boolKey] = body[boolKey];
            }
          }

          if (Object.hasOwn(body, "defaultPlaybackRate")) {
            if (
              typeof body.defaultPlaybackRate !== "number" ||
              !VALID_PLAYBACK_RATE_SET.has(body.defaultPlaybackRate)
            ) {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                `defaultPlaybackRate must be one of: ${VALID_PLAYBACK_RATES.join(", ")}.`,
                { field: "defaultPlaybackRate" }
              );
            }
            updates.defaultPlaybackRate = body.defaultPlaybackRate;
          }

          const { state } = await store.update((draft, { nowIso }) => {
            Object.assign(draft.preferences, updates);
            draft.updatedAt = nowIso;
          });

          sendJson(req, res, 200, {
            preferences: state.preferences,
          });
          return;
        }

        case "schedule-swap": {
          const body = await readJsonBody(req, { allowEmpty: false });
          assertAllowedKeys(body, ALLOWED_SWAP_KEYS);

          if (typeof body.dayIdA !== "string" || !CANONICAL_DAY_MAP.has(body.dayIdA)) {
            throw new HttpError(400, "VALIDATION_ERROR", "dayIdA must be a valid weekday ID.", {
              field: "dayIdA",
            });
          }
          if (typeof body.dayIdB !== "string" || !CANONICAL_DAY_MAP.has(body.dayIdB)) {
            throw new HttpError(400, "VALIDATION_ERROR", "dayIdB must be a valid weekday ID.", {
              field: "dayIdB",
            });
          }
          if (body.dayIdA === body.dayIdB) {
            throw new HttpError(
              400,
              "SAME_DAY_SWAP",
              "dayIdA and dayIdB must be different days."
            );
          }
          if (
            Object.hasOwn(body, "confirmed") &&
            body.confirmed !== undefined &&
            typeof body.confirmed !== "boolean"
          ) {
            throw new HttpError(400, "VALIDATION_ERROR", "confirmed must be a boolean.", {
              field: "confirmed",
            });
          }

          const { result } = await store.update((draft, { nowIso }) => {
            const currentDays = applyDayOrder(WEEKLY_PLAN, draft.dayOrder);
            const spacing = checkDaySwapSpacing(currentDays, body.dayIdA, body.dayIdB);

            if (body.confirmed === false && !spacing.safe) {
              return {
                skipWrite: true,
                payload: {
                  dayOrder: [...draft.dayOrder],
                  spacingWarning: spacing.warning,
                  days: currentDays,
                  updatedAt: draft.updatedAt,
                  swapped: false,
                  requiresConfirmation: true,
                },
              };
            }

            const idxA = draft.dayOrder.indexOf(body.dayIdA);
            const idxB = draft.dayOrder.indexOf(body.dayIdB);
            const nextOrder = [...draft.dayOrder];
            nextOrder[idxA] = body.dayIdB;
            nextOrder[idxB] = body.dayIdA;

            draft.dayOrder = nextOrder;
            draft.updatedAt = nowIso;

            const nextDays = applyDayOrder(WEEKLY_PLAN, draft.dayOrder);
            return {
              payload: {
                dayOrder: [...draft.dayOrder],
                spacingWarning: spacing.warning,
                days: nextDays,
                updatedAt: nowIso,
                swapped: true,
                requiresConfirmation: false,
              },
            };
          });

          sendJson(req, res, 200, result.payload);
          return;
        }

        case "reset": {
          const body = await readJsonBody(req, { allowEmpty: true });
          assertAllowedKeys(body, ALLOWED_RESET_KEYS);

          const scope =
            Object.hasOwn(body, "scope") && body.scope !== undefined ? body.scope : "all";

          if (scope !== "all" && scope !== "day") {
            throw new HttpError(400, "VALIDATION_ERROR", 'scope must be "all" or "day".', {
              field: "scope",
            });
          }

          if (scope === "day") {
            if (typeof body.dayId !== "string" || !CANONICAL_DAY_MAP.has(body.dayId)) {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                'dayId must be a valid weekday ID when scope is "day".',
                { field: "dayId" }
              );
            }
          } else if (
            Object.hasOwn(body, "dayId") &&
            body.dayId !== undefined &&
            body.dayId !== null
          ) {
            throw new HttpError(
              400,
              "VALIDATION_ERROR",
              'dayId is only valid when scope is "day".',
              { field: "dayId" }
            );
          }

          const { state } = await store.update((draft, { nowIso }) => {
            if (scope === "all") {
              const preservedPreferences = { ...draft.preferences };
              const fresh = createInitialState(new Date(nowIso));
              fresh.preferences = preservedPreferences;
              fresh.updatedAt = nowIso;

              draft.schemaVersion = fresh.schemaVersion;
              draft.weekStartIso = fresh.weekStartIso;
              draft.updatedAt = fresh.updatedAt;
              draft.dayOrder = fresh.dayOrder;
              draft.preferences = fresh.preferences;
              draft.activities = fresh.activities;
              draft.restDays = fresh.restDays;
              draft.sessionLogs = fresh.sessionLogs;
              draft.summary = fresh.summary;
            } else {
              const targetDay = CANONICAL_DAY_MAP.get(body.dayId);
              draft.activities[targetDay.id] = {};
              for (const act of targetDay.activities) {
                draft.activities[targetDay.id][act.id] = createInitialActivityState();
              }
              draft.sessionLogs = draft.sessionLogs.filter(
                (entry) => entry.dayId !== targetDay.id
              );
              if (targetDay.isRestDay === true) {
                draft.restDays[targetDay.id] = createInitialRestDayState();
              }
              draft.updatedAt = nowIso;
            }
          });

          sendJson(req, res, 200, {
            status: "reset",
            state,
          });
          return;
        }

        default: {
          throw new HttpError(404, "NOT_FOUND", "API endpoint not found.");
        }
      }
    } catch (err) {
      if (err instanceof HttpError) {
        const errorBody =
          err.details !== undefined
            ? { error: err.error, message: err.message, details: err.details }
            : { error: err.error, message: err.message };
        sendJson(req, res, err.status, errorBody, err.extraHeaders || {});
        return;
      }

      logger?.error?.("[stride50] Unexpected API error:", err?.message || err);
      sendJson(req, res, 500, {
        error: "INTERNAL_ERROR",
        message: "An unexpected server error occurred.",
      });
    }
  };
}
