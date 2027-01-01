/**
 * Atomic JSON Persistence Store & Authoritative Weekly Summary Engine (Stride50).
 *
 * Guarantees crash-safe atomic writes (temp file + fsync + rename), serialized
 * in-process promise queue, corrupt-file recovery with collision-free backup,
 * prototype-pollution protection, and structuredClone memory isolation.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { WEEKLY_PLAN } from "../../public/js/domain/routine.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_DATA_FILE = path.join(REPO_ROOT, "data", "user-state.json");

export const SCHEMA_VERSION = 1;
export const DEFAULT_DAY_ORDER = Object.freeze(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
export const DEFAULT_PREFERENCES = Object.freeze({
  soundEnabled: true,
  hapticsEnabled: true,
  autoStartRest: true,
  defaultPlaybackRate: 1,
});
export const VALID_PLAYBACK_RATES = Object.freeze([0.5, 0.75, 1, 1.25]);
export const VALID_REST_FEELINGS = Object.freeze(["fresh", "normal", "sore", "fatigued"]);
export const FORBIDDEN_KEYS = Object.freeze(["__proto__", "constructor", "prototype"]);

export const MAX_SESSION_DURATION_SECONDS = 43_200;
export const MAX_SETS_VALUE = 50;
export const MAX_REST_SECONDS_OVERRIDE = 600;
export const MAX_NOTES_LENGTH = 1000;

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const FORBIDDEN_KEY_SET = new Set(FORBIDDEN_KEYS);
const VALID_PLAYBACK_RATE_SET = new Set(VALID_PLAYBACK_RATES);
const VALID_REST_FEELING_SET = new Set(VALID_REST_FEELINGS);
const DEFAULT_DAY_SET = new Set(DEFAULT_DAY_ORDER);

const ISO_8601_RE =
  /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const DATE_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Prototype-safe canonical lookup tables built once from M1 WEEKLY_PLAN
export const CANONICAL_DAY_MAP = new Map();
export const CANONICAL_ACTIVITY_MAP = new Map();
export const REST_CHECKLIST_IDS_BY_DAY = new Map();

for (const day of WEEKLY_PLAN) {
  CANONICAL_DAY_MAP.set(day.id, day);
  const actMap = new Map();
  for (const activity of day.activities) {
    actMap.set(activity.id, activity);
  }
  CANONICAL_ACTIVITY_MAP.set(day.id, actMap);

  if (day.isRestDay && day.restDayConfig && Array.isArray(day.restDayConfig.checklistItems)) {
    REST_CHECKLIST_IDS_BY_DAY.set(
      day.id,
      new Set(day.restDayConfig.checklistItems.map((item) => item.id))
    );
  }
}

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12) {
    return false;
  }
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth =
    month === 2
      ? isLeap
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  return day >= 1 && day <= daysInMonth;
}

export function isValidDateIso(value) {
  if (typeof value !== "string") {
    return false;
  }
  const match = DATE_ISO_RE.exec(value);
  if (!match) {
    return false;
  }
  return isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

/**
 * Strict Gregorian ISO-8601 timestamp validator mirroring M2 timer.js.
 * Prevents lenient Date.parse bypasses like "2026-02-31T00:00:00Z".
 */
export function isValidIsoTimestamp(value) {
  if (typeof value !== "string") {
    return false;
  }
  const match = ISO_8601_RE.exec(value);
  if (!match || match[1] === "-000000") {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (!isValidCalendarDate(year, month, day)) {
    return false;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  if (match[7] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMin = Number(match[9]);
    if (tzHour > 23 || tzMin > 59) {
      return false;
    }
  }
  return Number.isFinite(Date.parse(value));
}

/**
 * Iteratively detects own prototype-pollution keys (__proto__, constructor, prototype)
 * at arbitrary nesting depth with O(1) call-stack usage.
 */
export function hasForbiddenKeysDeep(value, visited = new WeakSet()) {
  if (value === null || typeof value !== "object") {
    return false;
  }

  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || typeof current !== "object") {
      continue;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i += 1) {
        const item = current[i];
        if (item !== null && typeof item === "object") {
          stack.push(item);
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

function computeUtcMondayIso(d) {
  const utcDay = d.getUTCDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
  const diffToMonday = utcDay === 0 ? -6 : 1 - utcDay;
  const midnight = new Date(0);
  midnight.setUTCFullYear(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const monday = new Date(midnight.getTime() + diffToMonday * 86_400_000);
  if (!Number.isFinite(monday.getTime())) {
    return null;
  }
  const year = monday.getUTCFullYear();
  if (year < 0 || year > 9999) {
    return null;
  }
  return monday.toISOString().slice(0, 10);
}

/**
 * Returns the UTC Monday "YYYY-MM-DD" for the given date.
 * Safe across years 0000..9999 and min-Date underflow (falls back to current UTC week Monday).
 */
export function getWeekStartIso(date = new Date()) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  const iso = computeUtcMondayIso(d);
  if (iso !== null) {
    return iso;
  }
  return computeUtcMondayIso(new Date());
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

/**
 * Recomputes every canonical activity's `recordedSeconds` directly from `state.sessionLogs`
 * so `sum(activityState.recordedSeconds) === summary.totalRecordedSeconds` always holds.
 */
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

/**
 * Computes the authoritative Contract 3 WeeklySummary across canonical WEEKLY_PLAN
 * (invariant under swapped dayOrder).
 */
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
    const dayActivities = Object.hasOwn(activitiesByDay, day.id) && isPlainObject(activitiesByDay[day.id])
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

export function createInitialState(now = new Date()) {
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

function normalizeZero(n) {
  return n === 0 ? 0 : n;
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
 * Strictly validates and normalizes persisted JSON state from disk.
 * Returns { valid: true, state } or { valid: false, reason }.
 */
function validateAndNormalizePersistedState(rawText) {
  if (typeof rawText !== "string" || rawText.trim() === "") {
    return { valid: false, reason: "Empty state file" };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { valid: false, reason: `Malformed JSON: ${err.message}` };
  }

  if (hasForbiddenKeysDeep(parsed)) {
    return { valid: false, reason: "Forbidden prototype property detected" };
  }

  if (!isPlainObject(parsed)) {
    return { valid: false, reason: "Root state must be a JSON object" };
  }

  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    return { valid: false, reason: `Unsupported schemaVersion: ${String(parsed.schemaVersion)}` };
  }

  if (!isValidDateIso(parsed.weekStartIso)) {
    return { valid: false, reason: "Invalid weekStartIso" };
  }

  if (!isValidIsoTimestamp(parsed.updatedAt)) {
    return { valid: false, reason: "Invalid updatedAt timestamp" };
  }

  if (!isValidDayOrder(parsed.dayOrder)) {
    return { valid: false, reason: "Invalid dayOrder permutation" };
  }

  if (
    !isPlainObject(parsed.preferences) ||
    !isPlainObject(parsed.activities) ||
    !isPlainObject(parsed.restDays) ||
    !Array.isArray(parsed.sessionLogs)
  ) {
    return { valid: false, reason: "Missing or invalid top-level collections" };
  }

  const normalized = createInitialState();
  normalized.weekStartIso = parsed.weekStartIso;
  normalized.updatedAt = parsed.updatedAt;
  normalized.dayOrder = [...parsed.dayOrder];

  // Preferences
  const rawPrefs = parsed.preferences;
  for (const boolKey of ["soundEnabled", "hapticsEnabled", "autoStartRest"]) {
    if (Object.hasOwn(rawPrefs, boolKey)) {
      if (typeof rawPrefs[boolKey] !== "boolean") {
        return { valid: false, reason: `Invalid preference ${boolKey}` };
      }
      normalized.preferences[boolKey] = rawPrefs[boolKey];
    }
  }
  if (Object.hasOwn(rawPrefs, "defaultPlaybackRate")) {
    if (
      typeof rawPrefs.defaultPlaybackRate !== "number" ||
      !VALID_PLAYBACK_RATE_SET.has(rawPrefs.defaultPlaybackRate)
    ) {
      return { valid: false, reason: "Invalid preference defaultPlaybackRate" };
    }
    normalized.preferences.defaultPlaybackRate = rawPrefs.defaultPlaybackRate;
  }

  // Activities
  for (const day of WEEKLY_PLAN) {
    if (!Object.hasOwn(parsed.activities, day.id)) {
      continue;
    }
    const rawDayActs = parsed.activities[day.id];
    if (!isPlainObject(rawDayActs)) {
      return { valid: false, reason: `Invalid activities map for ${day.id}` };
    }

    for (const act of day.activities) {
      if (!Object.hasOwn(rawDayActs, act.id)) {
        continue;
      }
      const rawAct = rawDayActs[act.id];
      if (!isPlainObject(rawAct)) {
        return { valid: false, reason: `Invalid activity state for ${day.id}/${act.id}` };
      }
      const target = normalized.activities[day.id][act.id];

      if (Object.hasOwn(rawAct, "completedSets")) {
        if (
          typeof rawAct.completedSets !== "number" ||
          !Number.isInteger(rawAct.completedSets) ||
          rawAct.completedSets < 0 ||
          rawAct.completedSets > MAX_SETS_VALUE
        ) {
          return { valid: false, reason: `Invalid completedSets for ${act.id}` };
        }
        target.completedSets = normalizeZero(rawAct.completedSets);
      }

      if (Object.hasOwn(rawAct, "targetSetsOverride")) {
        if (rawAct.targetSetsOverride === null) {
          target.targetSetsOverride = null;
        } else if (
          typeof rawAct.targetSetsOverride === "number" &&
          Number.isInteger(rawAct.targetSetsOverride) &&
          rawAct.targetSetsOverride >= 1 &&
          rawAct.targetSetsOverride <= 10
        ) {
          target.targetSetsOverride = rawAct.targetSetsOverride;
        } else {
          return { valid: false, reason: `Invalid targetSetsOverride for ${act.id}` };
        }
      }

      if (Object.hasOwn(rawAct, "restSecondsOverride")) {
        if (rawAct.restSecondsOverride === null) {
          target.restSecondsOverride = null;
        } else if (
          typeof rawAct.restSecondsOverride === "number" &&
          Number.isInteger(rawAct.restSecondsOverride) &&
          rawAct.restSecondsOverride >= 0 &&
          rawAct.restSecondsOverride <= MAX_REST_SECONDS_OVERRIDE
        ) {
          target.restSecondsOverride = normalizeZero(rawAct.restSecondsOverride);
        } else {
          return { valid: false, reason: `Invalid restSecondsOverride for ${act.id}` };
        }
      }

      for (const boolKey of ["completed", "completedEarly", "overSetConfirmed"]) {
        if (Object.hasOwn(rawAct, boolKey)) {
          if (typeof rawAct[boolKey] !== "boolean") {
            return { valid: false, reason: `Invalid ${boolKey} for ${act.id}` };
          }
          target[boolKey] = rawAct[boolKey];
        }
      }

      const effectiveTarget = target.targetSetsOverride ?? act.targetSets;
      if (
        target.completed !== true ||
        act.optional === true ||
        target.completedSets >= effectiveTarget
      ) {
        target.completedEarly = false;
      }
      if (
        target.completedSets <= effectiveTarget &&
        target.completedSets <= act.maxSafeSets
      ) {
        target.overSetConfirmed = false;
      }

      if (Object.hasOwn(rawAct, "recordedSeconds")) {
        if (
          typeof rawAct.recordedSeconds !== "number" ||
          !Number.isInteger(rawAct.recordedSeconds) ||
          rawAct.recordedSeconds < 0
        ) {
          return { valid: false, reason: `Invalid recordedSeconds for ${act.id}` };
        }
        target.recordedSeconds = normalizeZero(rawAct.recordedSeconds);
      }

      if (Object.hasOwn(rawAct, "lastUpdatedAt")) {
        if (rawAct.lastUpdatedAt === null) {
          target.lastUpdatedAt = null;
        } else if (isValidIsoTimestamp(rawAct.lastUpdatedAt)) {
          target.lastUpdatedAt = rawAct.lastUpdatedAt;
        } else {
          return { valid: false, reason: `Invalid lastUpdatedAt for ${act.id}` };
        }
      }
    }
  }

  // Rest days
  for (const day of WEEKLY_PLAN) {
    if (day.isRestDay !== true || !Object.hasOwn(parsed.restDays, day.id)) {
      continue;
    }
    const rawRest = parsed.restDays[day.id];
    if (!isPlainObject(rawRest)) {
      return { valid: false, reason: `Invalid restDay state for ${day.id}` };
    }
    const validChecklist = REST_CHECKLIST_IDS_BY_DAY.get(day.id) || new Set();
    const target = normalized.restDays[day.id];

    if (Object.hasOwn(rawRest, "checkedItemIds")) {
      if (!Array.isArray(rawRest.checkedItemIds)) {
        return { valid: false, reason: `Invalid checkedItemIds for ${day.id}` };
      }
      const deduped = [];
      const seen = new Set();
      for (const id of rawRest.checkedItemIds) {
        if (typeof id !== "string" || !validChecklist.has(id)) {
          return { valid: false, reason: `Unknown checklist item ${String(id)}` };
        }
        if (!seen.has(id)) {
          seen.add(id);
          deduped.push(id);
        }
      }
      target.checkedItemIds = deduped;
    }

    if (Object.hasOwn(rawRest, "feeling")) {
      if (rawRest.feeling === null) {
        target.feeling = null;
      } else if (typeof rawRest.feeling === "string" && VALID_REST_FEELING_SET.has(rawRest.feeling)) {
        target.feeling = rawRest.feeling;
      } else {
        return { valid: false, reason: `Invalid feeling for ${day.id}` };
      }
    }

    if (Object.hasOwn(rawRest, "notes")) {
      if (typeof rawRest.notes !== "string" || rawRest.notes.length > MAX_NOTES_LENGTH) {
        return { valid: false, reason: `Invalid notes for ${day.id}` };
      }
      target.notes = rawRest.notes;
    }

    if (Object.hasOwn(rawRest, "completed")) {
      if (typeof rawRest.completed !== "boolean") {
        return { valid: false, reason: `Invalid completed for ${day.id}` };
      }
      target.completed = rawRest.completed;
    }

    if (Object.hasOwn(rawRest, "completedAt")) {
      if (rawRest.completedAt === null) {
        target.completedAt = null;
      } else if (isValidIsoTimestamp(rawRest.completedAt)) {
        target.completedAt = rawRest.completedAt;
      } else {
        return { valid: false, reason: `Invalid completedAt for ${day.id}` };
      }
    }

    if (Object.hasOwn(rawRest, "updatedAt")) {
      if (rawRest.updatedAt === null) {
        target.updatedAt = null;
      } else if (isValidIsoTimestamp(rawRest.updatedAt)) {
        target.updatedAt = rawRest.updatedAt;
      } else {
        return { valid: false, reason: `Invalid updatedAt for ${day.id}` };
      }
    }
  }

  // Session logs
  const normalizedLogs = [];
  const seenLogIds = new Set();
  for (const rawEntry of parsed.sessionLogs) {
    if (!isPlainObject(rawEntry)) {
      return { valid: false, reason: "Session log entry must be an object" };
    }
    if (typeof rawEntry.id !== "string" || rawEntry.id.trim() === "") {
      return { valid: false, reason: "Session log entry missing id" };
    }
    if (seenLogIds.has(rawEntry.id)) {
      return { valid: false, reason: `Duplicate session log id: ${rawEntry.id}` };
    }
    seenLogIds.add(rawEntry.id);
    const dayActs = CANONICAL_ACTIVITY_MAP.get(rawEntry.dayId);
    const actPlan = dayActs ? dayActs.get(rawEntry.activityId) : null;
    if (!actPlan) {
      return { valid: false, reason: "Session log entry references unknown activity" };
    }
    if (!isValidIsoTimestamp(rawEntry.startedAt) || !isValidIsoTimestamp(rawEntry.endedAt)) {
      return { valid: false, reason: "Session log entry has invalid ISO timestamp" };
    }
    if (Date.parse(rawEntry.endedAt) < Date.parse(rawEntry.startedAt)) {
      return { valid: false, reason: "Session log entry endedAt precedes startedAt" };
    }
    if (
      typeof rawEntry.durationSeconds !== "number" ||
      !Number.isInteger(rawEntry.durationSeconds) ||
      rawEntry.durationSeconds < 1 ||
      rawEntry.durationSeconds > MAX_SESSION_DURATION_SECONDS
    ) {
      return { valid: false, reason: "Session log entry has invalid durationSeconds" };
    }
    if (
      typeof rawEntry.setsCompletedAtLog !== "number" ||
      !Number.isInteger(rawEntry.setsCompletedAtLog) ||
      rawEntry.setsCompletedAtLog < 0 ||
      rawEntry.setsCompletedAtLog > MAX_SETS_VALUE
    ) {
      return { valid: false, reason: "Session log entry has invalid setsCompletedAtLog" };
    }

    let rpe = null;
    if (Object.hasOwn(rawEntry, "rpe") && rawEntry.rpe !== null && rawEntry.rpe !== undefined) {
      if (
        typeof rawEntry.rpe !== "number" ||
        !Number.isFinite(rawEntry.rpe) ||
        rawEntry.rpe < 1 ||
        rawEntry.rpe > 10
      ) {
        return { valid: false, reason: "Session log entry has invalid rpe" };
      }
      rpe = rawEntry.rpe;
    }

    let notes = "";
    if (Object.hasOwn(rawEntry, "notes") && rawEntry.notes !== null && rawEntry.notes !== undefined) {
      if (typeof rawEntry.notes !== "string" || rawEntry.notes.length > MAX_NOTES_LENGTH) {
        return { valid: false, reason: "Session log entry has invalid notes" };
      }
      notes = rawEntry.notes;
    }

    let loggedAt = rawEntry.endedAt;
    if (Object.hasOwn(rawEntry, "loggedAt") && rawEntry.loggedAt !== undefined) {
      if (!isValidIsoTimestamp(rawEntry.loggedAt)) {
        return { valid: false, reason: "Session log entry has invalid loggedAt" };
      }
      loggedAt = rawEntry.loggedAt;
    }

    normalizedLogs.push({
      id: rawEntry.id,
      dayId: rawEntry.dayId,
      activityId: rawEntry.activityId,
      activityTitle:
        typeof rawEntry.activityTitle === "string" && rawEntry.activityTitle.length > 0
          ? rawEntry.activityTitle
          : actPlan.title,
      category:
        typeof rawEntry.category === "string" && rawEntry.category.length > 0
          ? rawEntry.category
          : actPlan.category,
      startedAt: rawEntry.startedAt,
      endedAt: rawEntry.endedAt,
      durationSeconds: rawEntry.durationSeconds,
      setsCompletedAtLog: normalizeZero(rawEntry.setsCompletedAtLog),
      rpe,
      notes,
      loggedAt,
    });
  }

  normalized.sessionLogs = normalizedLogs;
  reconcileRecordedSeconds(normalized);
  normalized.summary = computeWeeklySummary(normalized);

  return { valid: true, state: normalized };
}

async function pathExists(filePath) {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return false;
    }
    return true;
  }
}

async function allocateCorruptBackupPath(filePath) {
  const ts = Date.now();
  let candidate = `${filePath}.corrupt.${ts}`;
  if (!(await pathExists(candidate))) {
    return candidate;
  }
  for (let attempt = 1; attempt <= 64; attempt += 1) {
    candidate = `${filePath}.corrupt.${ts}-${attempt}-${randomBytes(3).toString("hex")}`;
    if (!(await pathExists(candidate))) {
      return candidate;
    }
  }
  return `${filePath}.corrupt.${ts}-${randomBytes(8).toString("hex")}`;
}

/**
 * Crash-safe atomic write: same-directory unique temp file ("wx"), write, fsync, close,
 * rename, best-effort parent directory fsync, and unlink cleanup on error.
 */
async function atomicWriteJson(targetPath, stateObj) {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });

  const base = path.basename(targetPath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`
  );
  const payload = `${JSON.stringify(stateObj, null, 2)}\n`;

  let handle = null;
  try {
    handle = await fs.open(tmpPath, "wx", 0o600);
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;

    await fs.rename(tmpPath, targetPath);

    let dirHandle = null;
    try {
      dirHandle = await fs.open(dir, "r");
      await dirHandle.sync();
    } catch {
      // Ignore filesystems that disallow directory fsync
    } finally {
      if (dirHandle) {
        await dirHandle.close().catch(() => {});
      }
    }
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Creates a serialized, crash-safe JSON store instance for Stride50.
 */
export function createStore({ dataFile, logger = console } = {}) {
  const filePath = path.resolve(
    dataFile ?? process.env.DATA_FILE ?? DEFAULT_DATA_FILE
  );

  let queueTail = Promise.resolve();
  let initialized = false;
  let currentState = null;

  function enqueue(task) {
    const run = queueTail.then(() => task());
    // Never wedge the queue when a validation/mutation task rejects
    queueTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async function loadOrInitializeInternal() {
    if (initialized && currentState !== null) {
      return currentState;
    }

    let rawBuffer = null;
    try {
      rawBuffer = await fs.readFile(filePath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        const fresh = createInitialState();
        await atomicWriteJson(filePath, fresh);
        currentState = fresh;
        initialized = true;
        return currentState;
      }
      throw err;
    }

    let validation;
    try {
      const rawText = STRICT_UTF8_DECODER.decode(rawBuffer);
      validation = validateAndNormalizePersistedState(rawText);
    } catch {
      validation = { valid: false, reason: "Invalid UTF-8 encoding in state file" };
    }
    if (validation.valid) {
      currentState = validation.state;
      initialized = true;
      return currentState;
    }

    // Corrupt file recovery: preserve forensic backup and cleanly reinitialize
    const backupPath = await allocateCorruptBackupPath(filePath);
    await fs.rename(filePath, backupPath);
    logger?.warn?.(
      `[stride50] Recovered corrupt state file (${validation.reason}); moved backup to ${path.basename(backupPath)}`
    );

    const fresh = createInitialState();
    await atomicWriteJson(filePath, fresh);
    currentState = fresh;
    initialized = true;
    return currentState;
  }

  return {
    filePath,

    async init() {
      return enqueue(async () => {
        const state = await loadOrInitializeInternal();
        return structuredClone(state);
      });
    },

    async getState() {
      return enqueue(async () => {
        const state = await loadOrInitializeInternal();
        reconcileRecordedSeconds(state);
        state.summary = computeWeeklySummary(state);
        return structuredClone(state);
      });
    },

    async update(mutatorFn) {
      if (typeof mutatorFn !== "function") {
        throw new TypeError("store.update requires a mutator function.");
      }
      return enqueue(async () => {
        const base = await loadOrInitializeInternal();
        const draft = structuredClone(base);
        const nowIso = new Date().toISOString();

        const result = await mutatorFn(draft, { nowIso });

        if (result && typeof result === "object" && result.skipWrite === true) {
          return {
            state: structuredClone(currentState),
            result,
          };
        }

        reconcileRecordedSeconds(draft);
        draft.summary = computeWeeklySummary(draft);
        if (!isValidIsoTimestamp(draft.updatedAt)) {
          draft.updatedAt = nowIso;
        }

        await atomicWriteJson(filePath, draft);
        // Commit in-memory state ONLY after atomic rename succeeds on disk
        currentState = draft;

        return {
          state: structuredClone(currentState),
          result,
        };
      });
    },

    async flush() {
      let tail;
      do {
        tail = queueTail;
        await tail;
      } while (tail !== queueTail);
    },
  };
}
