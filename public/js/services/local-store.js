/**
 * Standalone Browser Storage Backend (`local-store.js`) for Stride50.
 *
 * Mirrors the authoritative server state schema, validation rules, weekly summary
 * calculations, set-warning evaluations, and day-swap spacing guardrails entirely
 * in browser `localStorage` so Stride50 runs 100% standalone on static hosts
 * (Cloudflare Pages, Netlify, GitHub Pages) with zero backend server required.
 */

import {
  WEEKLY_PLAN,
  applyDayOrder,
  getActivityById,
  getDayById,
  getPlan,
} from "../domain/routine.js";
import {
  checkDaySwapSpacing,
  evaluateSetWarnings,
  resolveEffectiveTargetSets,
  validateTargetSetsOverride,
} from "../domain/set-warnings.js";

export const STANDALONE_STATE_STORAGE_KEY = "stride50:standalone-state:v1";
export const STATIC_HOST_MARKER_KEY = "stride50:static-host:v1";

export const SCHEMA_VERSION = 1;
export const DEFAULT_DAY_ORDER = Object.freeze(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
export const DEFAULT_PREFERENCES = Object.freeze({
  soundEnabled: true,
  hapticsEnabled: true,
  autoStartRest: true,
  defaultPlaybackRate: 1,
});
const VALID_PLAYBACK_RATE_SET = new Set([0.5, 0.75, 1, 1.25]);
const VALID_REST_FEELING_SET = new Set(["fresh", "normal", "sore", "fatigued"]);
const FORBIDDEN_KEY_SET = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_DAY_SET = new Set(DEFAULT_DAY_ORDER);

const MAX_SESSION_DURATION_SECONDS = 43_200;
const MAX_SETS_VALUE = 50;
const MAX_REST_SECONDS_OVERRIDE = 600;
const MAX_NOTES_LENGTH = 1000;

const CANONICAL_DAY_MAP = new Map();
const REST_CHECKLIST_IDS_BY_DAY = new Map();

for (const day of WEEKLY_PLAN) {
  CANONICAL_DAY_MAP.set(day.id, day);
  if (day.isRestDay && day.restDayConfig && Array.isArray(day.restDayConfig.checklistItems)) {
    REST_CHECKLIST_IDS_BY_DAY.set(
      day.id,
      new Set(day.restDayConfig.checklistItems.map((item) => item.id))
    );
  }
}

/**
 * Resolves leading-slash asset paths (e.g. "/videos/goblet-squat.mp4") relative to
 * the current document base URL so media works at both root ("/") and subpath hosts
 * (such as "https://user.github.io/stride50/").
 */
export function resolveAssetUrl(url) {
  if (typeof url !== "string" || url.length === 0) {
    return "";
  }
  if (!url.startsWith("/") || url.startsWith("//")) {
    return url;
  }
  try {
    if (typeof document !== "undefined" && typeof document.baseURI === "string" && document.baseURI) {
      return new URL(`./${url.slice(1)}`, document.baseURI).href;
    }
    if (typeof window !== "undefined" && window.location && window.location.href) {
      return new URL(`./${url.slice(1)}`, window.location.href).href;
    }
  } catch {
    // Fall back to original URL in non-browser contexts
  }
  return url;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKeysDeep(value) {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const visited = new WeakSet();
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i += 1) {
        if (current[i] !== null && typeof current[i] === "object") {
          stack.push(current[i]);
        }
      }
    }
    const ownKeys = Object.getOwnPropertyNames(current);
    for (let i = 0; i < ownKeys.length; i += 1) {
      const key = ownKeys[i];
      if (FORBIDDEN_KEY_SET.has(key)) {
        return true;
      }
      const child = current[key];
      if (child !== null && typeof child === "object" && !visited.has(child)) {
        stack.push(child);
      }
    }
  }
  return false;
}

function deepClone(value) {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

function generateId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `log_${crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(16).slice(2, 14);
  return `log_${Date.now().toString(36)}_${rand}`;
}

function getWeekStartIso(date = new Date()) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  const utcDay = d.getUTCDay();
  const diffToMonday = utcDay === 0 ? -6 : 1 - utcDay;
  const midnight = new Date(0);
  midnight.setUTCFullYear(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const monday = new Date(midnight.getTime() + diffToMonday * 86_400_000);
  return monday.toISOString().slice(0, 10);
}

export function createInitialActivityState() {
  return {
    completedSets: 0,
    targetSetsOverride: null,
    restSecondsOverride: null,
    completed: false,
    completedEarly: false,
    overSetConfirmed: false,
    recordedSeconds: 0,
    lastUpdatedAt: null,
  };
}

export function createInitialRestDayState() {
  return {
    checkedItemIds: [],
    feeling: null,
    notes: "",
    completed: false,
    completedAt: null,
    updatedAt: null,
  };
}

export function reconcileRecordedSeconds(state) {
  for (const day of WEEKLY_PLAN) {
    if (!Object.hasOwn(state.activities, day.id)) {
      state.activities[day.id] = {};
    }
    const dayActivities = state.activities[day.id];
    for (const act of day.activities) {
      if (!Object.hasOwn(dayActivities, act.id)) {
        dayActivities[act.id] = createInitialActivityState();
      }
      dayActivities[act.id].recordedSeconds = 0;
    }
  }

  if (Array.isArray(state.sessionLogs)) {
    for (const entry of state.sessionLogs) {
      if (!entry || typeof entry !== "object") continue;
      if (
        typeof entry.dayId === "string" &&
        typeof entry.activityId === "string" &&
        Object.hasOwn(state.activities, entry.dayId) &&
        Object.hasOwn(state.activities[entry.dayId], entry.activityId) &&
        typeof entry.durationSeconds === "number" &&
        Number.isInteger(entry.durationSeconds) &&
        entry.durationSeconds > 0
      ) {
        state.activities[entry.dayId][entry.activityId].recordedSeconds += entry.durationSeconds;
      }
    }
  }
}

export function computeWeeklySummary(state) {
  const activitiesByDay = isPlainObject(state?.activities) ? state.activities : {};
  const restDaysByDay = isPlainObject(state?.restDays) ? state.restDays : {};
  const sessionLogs = Array.isArray(state?.sessionLogs) ? state.sessionLogs : [];

  let completedDays = 0;
  let completedActivities = 0;
  let totalRequiredActivities = 0;
  let restDaysLogged = 0;
  let totalRestDays = 0;
  let totalSetsLogged = 0;

  const pillars = {
    runs: { done: 0, total: 0 },
    strength: { done: 0, total: 0 },
    balance: { done: 0, total: 0 },
    yogaRest: { done: 0, total: 0 },
  };

  for (const day of WEEKLY_PLAN) {
    const dayActivities =
      Object.hasOwn(activitiesByDay, day.id) && isPlainObject(activitiesByDay[day.id])
        ? activitiesByDay[day.id]
        : {};

    let requiredInDay = 0;
    let completedRequiredInDay = 0;

    for (const act of day.activities) {
      const actState =
        Object.hasOwn(dayActivities, act.id) && isPlainObject(dayActivities[act.id])
          ? dayActivities[act.id]
          : null;

      if (
        actState &&
        typeof actState.completedSets === "number" &&
        Number.isInteger(actState.completedSets) &&
        actState.completedSets > 0
      ) {
        totalSetsLogged += actState.completedSets;
      }

      if (act.optional === true) {
        continue;
      }

      totalRequiredActivities += 1;
      requiredInDay += 1;

      const isDone = actState?.completed === true;
      if (isDone) {
        completedActivities += 1;
        completedRequiredInDay += 1;
      }

      if (act.category === "running") {
        pillars.runs.total += 1;
        if (isDone) pillars.runs.done += 1;
      } else if (act.category === "strength" || act.category === "core") {
        pillars.strength.total += 1;
        if (isDone) pillars.strength.done += 1;
      } else if (act.category === "balance") {
        pillars.balance.total += 1;
        if (isDone) pillars.balance.done += 1;
      } else if (act.category === "yoga") {
        pillars.yogaRest.total += 1;
        if (isDone) pillars.yogaRest.done += 1;
      }
    }

    if (day.isRestDay === true) {
      totalRestDays += 1;
      pillars.yogaRest.total += 1;
      const restState =
        Object.hasOwn(restDaysByDay, day.id) && isPlainObject(restDaysByDay[day.id])
          ? restDaysByDay[day.id]
          : null;
      if (restState?.completed === true) {
        restDaysLogged += 1;
        completedDays += 1;
        pillars.yogaRest.done += 1;
      }
    } else if (requiredInDay > 0 && completedRequiredInDay === requiredInDay) {
      completedDays += 1;
    }
  }

  let totalRecordedSeconds = 0;
  for (const entry of sessionLogs) {
    if (
      entry &&
      typeof entry === "object" &&
      typeof entry.durationSeconds === "number" &&
      Number.isInteger(entry.durationSeconds) &&
      entry.durationSeconds > 0
    ) {
      totalRecordedSeconds += entry.durationSeconds;
    }
  }

  const totalUnits = totalRequiredActivities + totalRestDays;
  const doneUnits = completedActivities + restDaysLogged;
  const completionPercent =
    totalUnits > 0 ? Math.min(100, Math.max(0, Math.round((doneUnits / totalUnits) * 100))) : 0;

  return {
    completedDays,
    totalDays: WEEKLY_PLAN.length,
    completedActivities,
    totalRequiredActivities,
    restDaysLogged,
    totalRestDays,
    totalRecordedSeconds,
    totalSetsLogged,
    completionPercent,
    pillars,
  };
}

export function createInitialLocalState(now = new Date()) {
  const date = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const activities = {};
  const restDays = {};

  for (const day of WEEKLY_PLAN) {
    activities[day.id] = {};
    for (const act of day.activities) {
      activities[day.id][act.id] = createInitialActivityState();
    }
    if (day.isRestDay === true) {
      restDays[day.id] = createInitialRestDayState();
    }
  }

  const state = {
    schemaVersion: SCHEMA_VERSION,
    weekStartIso: getWeekStartIso(date),
    updatedAt: date.toISOString(),
    dayOrder: [...DEFAULT_DAY_ORDER],
    preferences: { ...DEFAULT_PREFERENCES },
    activities,
    restDays,
    sessionLogs: [],
    summary: null,
  };

  state.summary = computeWeeklySummary(state);
  return state;
}

function isValidDayOrder(dayOrder) {
  if (!Array.isArray(dayOrder) || dayOrder.length !== DEFAULT_DAY_ORDER.length) {
    return false;
  }
  const seen = new Set();
  for (const item of dayOrder) {
    if (typeof item !== "string" || !DEFAULT_DAY_SET.has(item) || seen.has(item)) {
      return false;
    }
    seen.add(item);
  }
  return seen.size === DEFAULT_DAY_ORDER.length;
}

/**
 * Validates and normalizes a persisted or imported Stride50 state object or backup wrapper.
 * Returns `{ valid: true, state }` or `{ valid: false, reason }`.
 */
export function validateAndNormalizeLocalState(rawInput) {
  let parsed = rawInput;
  if (typeof rawInput === "string") {
    if (!rawInput.trim()) {
      return { valid: false, reason: "Backup file is empty." };
    }
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      return { valid: false, reason: "Backup file is not valid JSON." };
    }
  }

  if (hasForbiddenKeysDeep(parsed) || !isPlainObject(parsed)) {
    return { valid: false, reason: "Backup data has an invalid format." };
  }

  // Unwrap exported backup envelope `{ app: "Stride56" | "Stride50", state: { ... } }` if present
  const candidate =
    (parsed.app === "Stride56" || parsed.app === "Stride50") && isPlainObject(parsed.state)
      ? parsed.state
      : parsed;

  if (candidate.schemaVersion !== SCHEMA_VERSION) {
    return { valid: false, reason: "Unsupported Stride56 backup schema version." };
  }
  if (!isPlainObject(candidate.activities)) {
    return { valid: false, reason: "Backup is missing workout activity records." };
  }

  const now = new Date();
  const normalized = createInitialLocalState(now);

  if (typeof candidate.weekStartIso === "string" && /^\d{4}-\d{2}-\d{2}$/.test(candidate.weekStartIso)) {
    normalized.weekStartIso = candidate.weekStartIso;
  }
  if (typeof candidate.updatedAt === "string" && Number.isFinite(Date.parse(candidate.updatedAt))) {
    normalized.updatedAt = candidate.updatedAt;
  }
  if (isValidDayOrder(candidate.dayOrder)) {
    normalized.dayOrder = [...candidate.dayOrder];
  }

  if (isPlainObject(candidate.preferences)) {
    const p = candidate.preferences;
    if (typeof p.soundEnabled === "boolean") normalized.preferences.soundEnabled = p.soundEnabled;
    if (typeof p.hapticsEnabled === "boolean") normalized.preferences.hapticsEnabled = p.hapticsEnabled;
    if (typeof p.autoStartRest === "boolean") normalized.preferences.autoStartRest = p.autoStartRest;
    if (typeof p.defaultPlaybackRate === "number" && VALID_PLAYBACK_RATE_SET.has(p.defaultPlaybackRate)) {
      normalized.preferences.defaultPlaybackRate = p.defaultPlaybackRate;
    }
  }

  for (const day of WEEKLY_PLAN) {
    const srcDay = isPlainObject(candidate.activities[day.id]) ? candidate.activities[day.id] : {};
    for (const act of day.activities) {
      const src = isPlainObject(srcDay[act.id]) ? srcDay[act.id] : null;
      if (!src) continue;
      const dst = normalized.activities[day.id][act.id];

      if (
        typeof src.completedSets === "number" &&
        Number.isInteger(src.completedSets) &&
        src.completedSets >= 0 &&
        src.completedSets <= MAX_SETS_VALUE
      ) {
        dst.completedSets = src.completedSets === 0 ? 0 : src.completedSets;
      }
      if (src.targetSetsOverride === null) {
        dst.targetSetsOverride = null;
      } else if (src.targetSetsOverride !== undefined) {
        const v = validateTargetSetsOverride(src.targetSetsOverride, act.maxSafeSets);
        if (v.valid) dst.targetSetsOverride = v.clamped;
      }
      if (src.restSecondsOverride === null) {
        dst.restSecondsOverride = null;
      } else if (
        typeof src.restSecondsOverride === "number" &&
        Number.isInteger(src.restSecondsOverride) &&
        src.restSecondsOverride >= 0 &&
        src.restSecondsOverride <= MAX_REST_SECONDS_OVERRIDE
      ) {
        dst.restSecondsOverride = src.restSecondsOverride;
      }
      if (typeof src.completed === "boolean") dst.completed = src.completed;
      if (typeof src.completedEarly === "boolean") dst.completedEarly = src.completedEarly;
      if (typeof src.overSetConfirmed === "boolean") dst.overSetConfirmed = src.overSetConfirmed;
      if (typeof src.lastUpdatedAt === "string" && Number.isFinite(Date.parse(src.lastUpdatedAt))) {
        dst.lastUpdatedAt = src.lastUpdatedAt;
      }

      const effectiveTarget = resolveEffectiveTargetSets(dst, act);
      if (dst.completed !== true || act.optional === true || dst.completedSets >= effectiveTarget) {
        dst.completedEarly = false;
      }
      if (dst.completedSets <= effectiveTarget && dst.completedSets <= act.maxSafeSets) {
        dst.overSetConfirmed = false;
      }
    }

    if (day.isRestDay === true) {
      const srcRest = isPlainObject(candidate.restDays?.[day.id]) ? candidate.restDays[day.id] : null;
      if (srcRest) {
        const dstRest = normalized.restDays[day.id];
        const validChecklist = REST_CHECKLIST_IDS_BY_DAY.get(day.id) || new Set();
        if (Array.isArray(srcRest.checkedItemIds)) {
          const seen = new Set();
          for (const itemId of srcRest.checkedItemIds) {
            if (typeof itemId === "string" && validChecklist.has(itemId) && !seen.has(itemId)) {
              seen.add(itemId);
              dstRest.checkedItemIds.push(itemId);
            }
          }
        }
        if (srcRest.feeling === null || (typeof srcRest.feeling === "string" && VALID_REST_FEELING_SET.has(srcRest.feeling))) {
          dstRest.feeling = srcRest.feeling;
        }
        if (typeof srcRest.notes === "string") {
          dstRest.notes = srcRest.notes.slice(0, MAX_NOTES_LENGTH);
        }
        if (typeof srcRest.completed === "boolean") {
          dstRest.completed = srcRest.completed;
        }
        if (typeof srcRest.completedAt === "string" && Number.isFinite(Date.parse(srcRest.completedAt))) {
          dstRest.completedAt = dstRest.completed ? srcRest.completedAt : null;
        }
        if (typeof srcRest.updatedAt === "string" && Number.isFinite(Date.parse(srcRest.updatedAt))) {
          dstRest.updatedAt = srcRest.updatedAt;
        }
      }
    }
  }

  if (Array.isArray(candidate.sessionLogs)) {
    const seenIds = new Set();
    for (const entry of candidate.sessionLogs) {
      if (!isPlainObject(entry)) continue;
      const actPlan =
        typeof entry.dayId === "string" && typeof entry.activityId === "string"
          ? getActivityById(entry.dayId, entry.activityId)
          : null;
      if (!actPlan) continue;
      if (
        typeof entry.durationSeconds !== "number" ||
        !Number.isInteger(entry.durationSeconds) ||
        entry.durationSeconds < 1 ||
        entry.durationSeconds > MAX_SESSION_DURATION_SECONDS
      ) {
        continue;
      }
      const id =
        typeof entry.id === "string" && entry.id.trim() && !seenIds.has(entry.id)
          ? entry.id
          : generateId();
      seenIds.add(id);

      const setsAtLog =
        typeof entry.setsCompletedAtLog === "number" &&
        Number.isInteger(entry.setsCompletedAtLog) &&
        entry.setsCompletedAtLog >= 0 &&
        entry.setsCompletedAtLog <= MAX_SETS_VALUE
          ? entry.setsCompletedAtLog
          : 0;

      const rpe =
        typeof entry.rpe === "number" && Number.isFinite(entry.rpe) && entry.rpe >= 1 && entry.rpe <= 10
          ? entry.rpe
          : null;

      normalized.sessionLogs.push({
        id,
        dayId: entry.dayId,
        activityId: entry.activityId,
        activityTitle: actPlan.title,
        category: actPlan.category,
        startedAt:
          typeof entry.startedAt === "string" && Number.isFinite(Date.parse(entry.startedAt))
            ? entry.startedAt
            : normalized.updatedAt,
        endedAt:
          typeof entry.endedAt === "string" && Number.isFinite(Date.parse(entry.endedAt))
            ? entry.endedAt
            : normalized.updatedAt,
        durationSeconds: entry.durationSeconds,
        setsCompletedAtLog: setsAtLog,
        rpe,
        notes: typeof entry.notes === "string" ? entry.notes.slice(0, MAX_NOTES_LENGTH) : "",
        loggedAt:
          typeof entry.loggedAt === "string" && Number.isFinite(Date.parse(entry.loggedAt))
            ? entry.loggedAt
            : normalized.updatedAt,
      });
    }
  }

  reconcileRecordedSeconds(normalized);
  normalized.summary = computeWeeklySummary(normalized);
  return { valid: true, state: normalized };
}

function createValidationError(ApiErrorCtor, message, code = "VALIDATION_ERROR", status = 400) {
  if (typeof ApiErrorCtor === "function") {
    return new ApiErrorCtor({ status, code, message, isNetworkError: false });
  }
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/**
 * Creates a standalone localStorage-backed API implementation matching Stride50's
 * REST API response shapes.
 */
export function createLocalApiBackend({
  storage = typeof localStorage !== "undefined" ? localStorage : null,
  storageKey = STANDALONE_STATE_STORAGE_KEY,
  ApiErrorCtor = null,
} = {}) {
  let memoryFallbackState = null;

  function loadState() {
    if (storage) {
      try {
        const raw = storage.getItem(storageKey);
        if (raw !== null) {
          const checked = validateAndNormalizeLocalState(raw);
          if (checked.valid) {
            memoryFallbackState = checked.state;
            return deepClone(checked.state);
          }
        }
      } catch {
        // Ignore storage read restrictions and use in-memory fallback
      }
    }
    if (!memoryFallbackState) {
      memoryFallbackState = createInitialLocalState();
      persistState(memoryFallbackState);
    }
    return deepClone(memoryFallbackState);
  }

  function persistState(state) {
    reconcileRecordedSeconds(state);
    state.summary = computeWeeklySummary(state);
    memoryFallbackState = deepClone(state);
    if (storage) {
      try {
        storage.setItem(storageKey, JSON.stringify(memoryFallbackState));
      } catch {
        // Ignore quota/private-browsing write errors; memory state remains consistent
      }
    }
    return deepClone(memoryFallbackState);
  }

  function getCurrentShareUrl() {
    try {
      if (typeof window !== "undefined" && window.location && window.location.href) {
        const u = new URL(window.location.href);
        u.hash = "";
        return u.href;
      }
    } catch {
      // Ignore
    }
    return "";
  }

  return {
    getHealth() {
      return {
        status: "ok",
        mode: "standalone",
        version: "1.0.0",
        uptimeSeconds: 0,
        videoCount: 24,
        missingVideos: [],
        timestamp: new Date().toISOString(),
      };
    },

    getNetworkInfo() {
      const shareUrl = getCurrentShareUrl();
      return {
        mode: "standalone",
        primaryMobileUrl: shareUrl,
        localhostUrl: shareUrl,
        lanUrls: shareUrl ? [shareUrl] : [],
        qrSvg: null,
      };
    },

    getPlan() {
      const state = loadState();
      return getPlan(state.dayOrder);
    },

    getState() {
      return loadState();
    },

    patchActivity(dayId, activityId, patch) {
      const activityPlan = getActivityById(dayId, activityId);
      if (!activityPlan) {
        throw createValidationError(
          ApiErrorCtor,
          `Activity "${dayId}/${activityId}" was not found.`,
          "ACTIVITY_NOT_FOUND",
          404
        );
      }
      if (!isPlainObject(patch) || Object.keys(patch).length === 0) {
        throw createValidationError(ApiErrorCtor, "Provide at least one activity field.", "EMPTY_PATCH");
      }

      const updates = {};
      if (Object.hasOwn(patch, "completedSets")) {
        const v = patch.completedSets;
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_SETS_VALUE) {
          throw createValidationError(
            ApiErrorCtor,
            `completedSets must be an integer between 0 and ${MAX_SETS_VALUE}.`
          );
        }
        updates.completedSets = v === 0 ? 0 : v;
      }
      if (Object.hasOwn(patch, "targetSetsOverride")) {
        const v = patch.targetSetsOverride;
        if (v === null) {
          updates.targetSetsOverride = null;
        } else {
          const checked = validateTargetSetsOverride(v, activityPlan.maxSafeSets);
          if (!checked.valid) {
            throw createValidationError(
              ApiErrorCtor,
              "targetSetsOverride must be null or an integer between 1 and 10."
            );
          }
          updates.targetSetsOverride = checked.clamped;
        }
      }
      if (Object.hasOwn(patch, "restSecondsOverride")) {
        const v = patch.restSecondsOverride;
        if (v === null) {
          updates.restSecondsOverride = null;
        } else if (
          typeof v === "number" &&
          Number.isInteger(v) &&
          v >= 0 &&
          v <= MAX_REST_SECONDS_OVERRIDE
        ) {
          updates.restSecondsOverride = v === 0 ? 0 : v;
        } else {
          throw createValidationError(
            ApiErrorCtor,
            `restSecondsOverride must be null or an integer between 0 and ${MAX_REST_SECONDS_OVERRIDE}.`
          );
        }
      }
      for (const boolKey of ["completed", "completedEarly", "overSetConfirmed"]) {
        if (Object.hasOwn(patch, boolKey)) {
          if (typeof patch[boolKey] !== "boolean") {
            throw createValidationError(ApiErrorCtor, `${boolKey} must be a boolean.`);
          }
          updates[boolKey] = patch[boolKey];
        }
      }

      const nowIso = new Date().toISOString();
      const draft = loadState();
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

      const saved = persistState(draft);
      const warnings = evaluateSetWarnings(saved.activities[dayId][activityId], activityPlan);

      return {
        activityState: saved.activities[dayId][activityId],
        warnings,
        summary: saved.summary,
        updatedAt: saved.updatedAt,
      };
    },

    logSession({ savedEntry, setsCompletedAtLog, rpe, notes }) {
      const activityPlan = getActivityById(savedEntry?.dayId, savedEntry?.activityId);
      if (!activityPlan) {
        throw createValidationError(ApiErrorCtor, "Activity not found.", "ACTIVITY_NOT_FOUND", 404);
      }
      const durationSeconds = savedEntry.durationSeconds;
      if (
        typeof durationSeconds !== "number" ||
        !Number.isInteger(durationSeconds) ||
        durationSeconds < 1 ||
        durationSeconds > MAX_SESSION_DURATION_SECONDS
      ) {
        throw createValidationError(ApiErrorCtor, "Invalid session duration.");
      }

      const safeSets = Math.max(0, Math.min(MAX_SETS_VALUE, Math.floor(Number(setsCompletedAtLog) || 0)));
      const nowIso = new Date().toISOString();
      const entry = {
        id: generateId(),
        dayId: savedEntry.dayId,
        activityId: savedEntry.activityId,
        activityTitle: activityPlan.title,
        category: activityPlan.category,
        startedAt: savedEntry.startedAt || nowIso,
        endedAt: savedEntry.endedAt || nowIso,
        durationSeconds,
        setsCompletedAtLog: safeSets,
        rpe:
          typeof rpe === "number" && Number.isFinite(rpe) && rpe >= 1 && rpe <= 10 ? rpe : null,
        notes: typeof notes === "string" ? notes.slice(0, MAX_NOTES_LENGTH) : "",
        loggedAt: nowIso,
      };

      const draft = loadState();
      draft.sessionLogs.unshift(entry);
      draft.activities[entry.dayId][entry.activityId].lastUpdatedAt = nowIso;
      draft.updatedAt = nowIso;

      const saved = persistState(draft);
      return {
        entry,
        activityState: saved.activities[entry.dayId][entry.activityId],
        summary: saved.summary,
      };
    },

    deleteSessionLog(logId) {
      const nowIso = new Date().toISOString();
      const draft = loadState();
      const idx = draft.sessionLogs.findIndex((entry) => entry.id === logId);
      if (idx === -1) {
        throw createValidationError(ApiErrorCtor, "Session log entry not found.", "LOG_NOT_FOUND", 404);
      }
      const [removed] = draft.sessionLogs.splice(idx, 1);
      if (
        Object.hasOwn(draft.activities, removed.dayId) &&
        Object.hasOwn(draft.activities[removed.dayId], removed.activityId)
      ) {
        draft.activities[removed.dayId][removed.activityId].lastUpdatedAt = nowIso;
      }
      draft.updatedAt = nowIso;

      const saved = persistState(draft);
      return {
        deletedId: logId,
        summary: saved.summary,
      };
    },

    updateRestDay(dayId, payload) {
      const day = getDayById(dayId);
      if (!day) {
        throw createValidationError(ApiErrorCtor, `Day "${dayId}" not found.`, "DAY_NOT_FOUND", 404);
      }
      if (day.isRestDay !== true) {
        throw createValidationError(
          ApiErrorCtor,
          `Day "${dayId}" is not a scheduled rest day.`,
          "NOT_A_REST_DAY"
        );
      }
      if (!isPlainObject(payload) || Object.keys(payload).length === 0) {
        throw createValidationError(ApiErrorCtor, "Provide at least one rest-day field.", "EMPTY_PAYLOAD");
      }

      const validChecklist = REST_CHECKLIST_IDS_BY_DAY.get(dayId) || new Set();
      const updates = {};

      if (Object.hasOwn(payload, "checkedItemIds")) {
        if (!Array.isArray(payload.checkedItemIds)) {
          throw createValidationError(ApiErrorCtor, "checkedItemIds must be an array.");
        }
        const deduped = [];
        const seen = new Set();
        for (const itemId of payload.checkedItemIds) {
          if (typeof itemId !== "string" || !validChecklist.has(itemId)) {
            throw createValidationError(ApiErrorCtor, `Invalid checklist item "${String(itemId)}".`);
          }
          if (!seen.has(itemId)) {
            seen.add(itemId);
            deduped.push(itemId);
          }
        }
        updates.checkedItemIds = deduped;
      }
      if (Object.hasOwn(payload, "feeling")) {
        if (payload.feeling === null) {
          updates.feeling = null;
        } else if (typeof payload.feeling === "string" && VALID_REST_FEELING_SET.has(payload.feeling)) {
          updates.feeling = payload.feeling;
        } else {
          throw createValidationError(ApiErrorCtor, "Invalid readiness feeling.");
        }
      }
      if (Object.hasOwn(payload, "notes")) {
        if (payload.notes === null) {
          updates.notes = "";
        } else if (typeof payload.notes === "string" && payload.notes.length <= MAX_NOTES_LENGTH) {
          updates.notes = payload.notes;
        } else {
          throw createValidationError(
            ApiErrorCtor,
            `notes must be a string with at most ${MAX_NOTES_LENGTH} characters.`
          );
        }
      }
      if (Object.hasOwn(payload, "completed")) {
        if (typeof payload.completed !== "boolean") {
          throw createValidationError(ApiErrorCtor, "completed must be a boolean.");
        }
        updates.completed = payload.completed;
      }

      const nowIso = new Date().toISOString();
      const draft = loadState();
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

      const saved = persistState(draft);
      return {
        restDayState: saved.restDays[dayId],
        summary: saved.summary,
        updatedAt: saved.updatedAt,
      };
    },

    patchPreferences(patch) {
      if (!isPlainObject(patch) || Object.keys(patch).length === 0) {
        throw createValidationError(ApiErrorCtor, "Provide at least one preference.", "EMPTY_PATCH");
      }
      const updates = {};
      for (const boolKey of ["soundEnabled", "hapticsEnabled", "autoStartRest"]) {
        if (Object.hasOwn(patch, boolKey)) {
          if (typeof patch[boolKey] !== "boolean") {
            throw createValidationError(ApiErrorCtor, `${boolKey} must be a boolean.`);
          }
          updates[boolKey] = patch[boolKey];
        }
      }
      if (Object.hasOwn(patch, "defaultPlaybackRate")) {
        if (
          typeof patch.defaultPlaybackRate !== "number" ||
          !VALID_PLAYBACK_RATE_SET.has(patch.defaultPlaybackRate)
        ) {
          throw createValidationError(ApiErrorCtor, "Invalid playback rate.");
        }
        updates.defaultPlaybackRate = patch.defaultPlaybackRate;
      }

      const nowIso = new Date().toISOString();
      const draft = loadState();
      Object.assign(draft.preferences, updates);
      draft.updatedAt = nowIso;
      const saved = persistState(draft);

      return { preferences: saved.preferences };
    },

    swapSchedule({ dayIdA, dayIdB, confirmed }) {
      if (typeof dayIdA !== "string" || !CANONICAL_DAY_MAP.has(dayIdA)) {
        throw createValidationError(ApiErrorCtor, "dayIdA must be a valid weekday ID.");
      }
      if (typeof dayIdB !== "string" || !CANONICAL_DAY_MAP.has(dayIdB)) {
        throw createValidationError(ApiErrorCtor, "dayIdB must be a valid weekday ID.");
      }
      if (dayIdA === dayIdB) {
        throw createValidationError(
          ApiErrorCtor,
          "dayIdA and dayIdB must be different days.",
          "SAME_DAY_SWAP"
        );
      }

      const draft = loadState();
      const currentDays = applyDayOrder(WEEKLY_PLAN, draft.dayOrder);
      const spacing = checkDaySwapSpacing(currentDays, dayIdA, dayIdB);

      if (confirmed === false && !spacing.safe) {
        return {
          dayOrder: [...draft.dayOrder],
          spacingWarning: spacing.warning,
          days: currentDays,
          updatedAt: draft.updatedAt,
          swapped: false,
          requiresConfirmation: true,
        };
      }

      const idxA = draft.dayOrder.indexOf(dayIdA);
      const idxB = draft.dayOrder.indexOf(dayIdB);
      const nextOrder = [...draft.dayOrder];
      nextOrder[idxA] = dayIdB;
      nextOrder[idxB] = dayIdA;

      const nowIso = new Date().toISOString();
      draft.dayOrder = nextOrder;
      draft.updatedAt = nowIso;

      const saved = persistState(draft);
      const nextDays = applyDayOrder(WEEKLY_PLAN, saved.dayOrder);
      return {
        dayOrder: [...saved.dayOrder],
        spacingWarning: spacing.warning,
        days: nextDays,
        updatedAt: saved.updatedAt,
        swapped: true,
        requiresConfirmation: false,
      };
    },

    resetProgress({ scope = "all", dayId = undefined } = {}) {
      const nowIso = new Date().toISOString();
      const draft = loadState();

      if (scope === "all") {
        const preservedPreferences = { ...draft.preferences };
        const fresh = createInitialLocalState(new Date(nowIso));
        fresh.preferences = preservedPreferences;
        fresh.updatedAt = nowIso;
        const saved = persistState(fresh);
        return { status: "reset", state: saved };
      }

      if (scope === "day") {
        const targetDay = CANONICAL_DAY_MAP.get(dayId);
        if (!targetDay) {
          throw createValidationError(ApiErrorCtor, "dayId must be a valid weekday ID.");
        }
        draft.activities[targetDay.id] = {};
        for (const act of targetDay.activities) {
          draft.activities[targetDay.id][act.id] = createInitialActivityState();
        }
        draft.sessionLogs = draft.sessionLogs.filter((entry) => entry.dayId !== targetDay.id);
        if (targetDay.isRestDay === true) {
          draft.restDays[targetDay.id] = createInitialRestDayState();
        }
        draft.updatedAt = nowIso;
        const saved = persistState(draft);
        return { status: "reset", state: saved };
      }

      throw createValidationError(ApiErrorCtor, 'scope must be "all" or "day".');
    },

    exportBackupJson(overrideState = null) {
      const state = overrideState ? deepClone(overrideState) : loadState();
      return JSON.stringify(
        {
          app: "Stride56",
          exportedAt: new Date().toISOString(),
          state,
        },
        null,
        2
      );
    },

    importBackupJson(rawText) {
      const checked = validateAndNormalizeLocalState(rawText);
      if (!checked.valid) {
        throw createValidationError(ApiErrorCtor, checked.reason, "INVALID_BACKUP");
      }
      checked.state.updatedAt = new Date().toISOString();
      const saved = persistState(checked.state);
      return {
        plan: getPlan(saved.dayOrder),
        state: saved,
      };
    },
  };
}
