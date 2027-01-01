/**
 * Pure Wall-Clock Live Activity Timer State Machine (Stride50).
 *
 * Zero-dependency ES Module shared by mobile browser PWA, Node server, and node:test.
 * Uses explicit wall-clock timestamps (`nowMs = Date.now()`) for drift-free accuracy
 * across mobile screen sleep, background throttling, and page reloads.
 */

export const TIMER_STATUS = Object.freeze({
  IDLE: "IDLE",
  RUNNING: "RUNNING",
  PAUSED: "PAUSED",
});

export const MIN_SAVE_DURATION_MS = 1_000;
export const MAX_STALE_SNAPSHOT_MS = 86_400_000; // 24 hours
export const MAX_SESSION_DURATION_SECONDS = 43_200; // 12 hours (Contract 3 POST /api/sessions/log upper bound)

const TIMER_SCHEMA_VERSION = 1;
const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;
const ISO_8601_RE =
  /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const EXTRA_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "toJSON"]);
const VALID_TIMER_STATUSES = new Set([
  TIMER_STATUS.IDLE,
  TIMER_STATUS.RUNNING,
  TIMER_STATUS.PAUSED,
]);
const TIMER_STATE_KEYS = [
  "dayId",
  "activityId",
  "status",
  "startedAtMs",
  "accumulatedMs",
  "firstStartedAtIso",
  "pausedByRest",
  "drafts",
];

function isPlainObject(value) {
  if (!value || typeof value !== "object") {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isForbiddenDraftKey(key) {
  return typeof key !== "string" || EXTRA_FORBIDDEN_KEYS.has(key) || key in Object.prototype;
}

function isValidEpochMs(value) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_VALID_EPOCH_MS
  );
}

function isValidNonNegativeMs(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function resolveNowMs(nowMs) {
  return isValidEpochMs(nowMs) ? normalizeZero(nowMs) : Date.now();
}

function safeToIso(ms) {
  return new Date(isValidEpochMs(ms) ? normalizeZero(ms) : Date.now()).toISOString();
}

function isValidIsoString(value) {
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

  if (day < 1 || day > daysInMonth) {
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

function isValidTimerState(state) {
  if (!isPlainObject(state) || !VALID_TIMER_STATUSES.has(state.status)) {
    return false;
  }
  if (state.status === TIMER_STATUS.IDLE) {
    return true;
  }
  return isNonEmptyString(state.dayId) && isNonEmptyString(state.activityId);
}

function cloneDrafts(drafts, excludeKey = null) {
  const next = {};
  if (!isPlainObject(drafts)) {
    return next;
  }
  for (const key of Object.keys(drafts)) {
    if (key === excludeKey || !isNonEmptyString(key) || isForbiddenDraftKey(key)) {
      continue;
    }
    const entry = drafts[key];
    if (!isPlainObject(entry)) {
      continue;
    }
    if (!isValidNonNegativeMs(entry.accumulatedMs) || !isValidIsoString(entry.firstStartedAtIso)) {
      continue;
    }
    next[key] = Object.freeze({
      accumulatedMs: normalizeZero(entry.accumulatedMs),
      firstStartedAtIso: entry.firstStartedAtIso,
    });
  }
  return next;
}

function needsDraftSanitization(drafts, excludeKey = null) {
  if (
    !isPlainObject(drafts) ||
    Object.getPrototypeOf(drafts) !== Object.prototype ||
    !Object.isFrozen(drafts)
  ) {
    return true;
  }
  if (Object.getOwnPropertySymbols(drafts).length > 0) {
    return true;
  }
  const enumKeys = Object.keys(drafts);
  if (Object.getOwnPropertyNames(drafts).length !== enumKeys.length) {
    return true;
  }
  for (const key of enumKeys) {
    if (key === excludeKey || !isNonEmptyString(key) || isForbiddenDraftKey(key)) {
      return true;
    }
    const entry = drafts[key];
    if (
      !isPlainObject(entry) ||
      Object.getPrototypeOf(entry) !== Object.prototype ||
      !Object.isFrozen(entry)
    ) {
      return true;
    }
    if (
      Object.getOwnPropertySymbols(entry).length > 0 ||
      Object.keys(entry).length !== 2 ||
      Object.getOwnPropertyNames(entry).length !== 2 ||
      !Object.hasOwn(entry, "accumulatedMs") ||
      !Object.hasOwn(entry, "firstStartedAtIso")
    ) {
      return true;
    }
    if (
      !isValidNonNegativeMs(entry.accumulatedMs) ||
      Object.is(entry.accumulatedMs, -0) ||
      !isValidIsoString(entry.firstStartedAtIso)
    ) {
      return true;
    }
  }
  return false;
}

function isCleanFrozenTimerState(state, activeKey) {
  if (
    !isValidTimerState(state) ||
    Object.getPrototypeOf(state) !== Object.prototype ||
    !Object.isFrozen(state)
  ) {
    return false;
  }
  if (
    Object.getOwnPropertySymbols(state).length > 0 ||
    Object.keys(state).length !== TIMER_STATE_KEYS.length ||
    Object.getOwnPropertyNames(state).length !== TIMER_STATE_KEYS.length
  ) {
    return false;
  }
  for (const key of TIMER_STATE_KEYS) {
    if (!Object.hasOwn(state, key)) {
      return false;
    }
  }
  if (needsDraftSanitization(state.drafts, activeKey)) {
    return false;
  }
  if (state.status === TIMER_STATUS.IDLE) {
    return (
      state.dayId === null &&
      state.activityId === null &&
      state.startedAtMs === null &&
      state.accumulatedMs === 0 &&
      !Object.is(state.accumulatedMs, -0) &&
      state.firstStartedAtIso === null &&
      state.pausedByRest === false
    );
  }
  if (state.status === TIMER_STATUS.RUNNING) {
    return (
      isValidEpochMs(state.startedAtMs) &&
      !Object.is(state.startedAtMs, -0) &&
      isValidNonNegativeMs(state.accumulatedMs) &&
      !Object.is(state.accumulatedMs, -0) &&
      isValidIsoString(state.firstStartedAtIso) &&
      state.pausedByRest === false
    );
  }
  return (
    state.startedAtMs === null &&
    isValidNonNegativeMs(state.accumulatedMs) &&
    !Object.is(state.accumulatedMs, -0) &&
    isValidIsoString(state.firstStartedAtIso) &&
    typeof state.pausedByRest === "boolean"
  );
}

function freezeTimerState(state) {
  if (state.drafts && typeof state.drafts === "object" && !Object.isFrozen(state.drafts)) {
    for (const key of Object.keys(state.drafts)) {
      const entry = state.drafts[key];
      if (entry && typeof entry === "object" && !Object.isFrozen(entry)) {
        Object.freeze(entry);
      }
    }
    Object.freeze(state.drafts);
  }
  return Object.freeze(state);
}

/**
 * Validates and normalizes an arbitrary input into a clean, frozen TimerState.
 * Returns already-clean frozen states by exact reference (===) with zero allocations.
 */
export function normalizeTimerState(state, fallbackNowMs = Date.now()) {
  if (!isValidTimerState(state)) {
    return createTimerState();
  }
  const activeKey =
    state.status !== TIMER_STATUS.IDLE
      ? getActivityKey(state.dayId, state.activityId)
      : null;

  if (isCleanFrozenTimerState(state, activeKey)) {
    return state;
  }

  if (state.status === TIMER_STATUS.IDLE) {
    return freezeTimerState({
      dayId: null,
      activityId: null,
      status: TIMER_STATUS.IDLE,
      startedAtMs: null,
      accumulatedMs: 0,
      firstStartedAtIso: null,
      pausedByRest: false,
      drafts: cloneDrafts(state.drafts),
    });
  }

  const acc = isValidNonNegativeMs(state.accumulatedMs)
    ? normalizeZero(state.accumulatedMs)
    : 0;

  if (state.status === TIMER_STATUS.RUNNING) {
    const startedAtMs = isValidEpochMs(state.startedAtMs)
      ? normalizeZero(state.startedAtMs)
      : resolveNowMs(fallbackNowMs);
    return freezeTimerState({
      dayId: state.dayId,
      activityId: state.activityId,
      status: TIMER_STATUS.RUNNING,
      startedAtMs,
      accumulatedMs: acc,
      firstStartedAtIso: isValidIsoString(state.firstStartedAtIso)
        ? state.firstStartedAtIso
        : safeToIso(startedAtMs),
      pausedByRest: false,
      drafts: cloneDrafts(state.drafts, activeKey),
    });
  }

  return freezeTimerState({
    dayId: state.dayId,
    activityId: state.activityId,
    status: TIMER_STATUS.PAUSED,
    startedAtMs: null,
    accumulatedMs: acc,
    firstStartedAtIso: isValidIsoString(state.firstStartedAtIso)
      ? state.firstStartedAtIso
      : safeToIso(resolveNowMs(fallbackNowMs)),
    pausedByRest: Boolean(state.pausedByRest),
    drafts: cloneDrafts(state.drafts, activeKey),
  });
}

/**
 * Deterministic key used to index paused background drafts by (dayId, activityId).
 */
export function getActivityKey(dayId, activityId) {
  return `${dayId}::${activityId}`;
}

/**
 * Creates a fresh IDLE Live Activity Timer state.
 */
export function createTimerState() {
  return freezeTimerState({
    dayId: null,
    activityId: null,
    status: TIMER_STATUS.IDLE,
    startedAtMs: null,
    accumulatedMs: 0,
    firstStartedAtIso: null,
    pausedByRest: false,
    drafts: {},
  });
}

/**
 * Computes current elapsed duration in milliseconds for the active activity.
 * Read-only: if caller explicitly passes non-finite/non-number `nowMs`, returns
 * safe accumulated base instead of jumping to wall-clock `Date.now()`.
 */
export function getElapsedMs(state, nowMs = Date.now()) {
  if (!isValidTimerState(state)) {
    return 0;
  }
  if (state.status === TIMER_STATUS.IDLE) {
    return 0;
  }
  const base = isValidNonNegativeMs(state.accumulatedMs)
    ? normalizeZero(state.accumulatedMs)
    : 0;
  if (state.status === TIMER_STATUS.PAUSED) {
    return base;
  }
  if (state.status === TIMER_STATUS.RUNNING) {
    if (!isValidEpochMs(state.startedAtMs)) {
      return base;
    }
    if (!isValidEpochMs(nowMs)) {
      return base;
    }
    const delta = Math.max(0, normalizeZero(nowMs) - normalizeZero(state.startedAtMs));
    const total = base + delta;
    return Number.isFinite(total) ? normalizeZero(total) : base;
  }
  return 0;
}

/**
 * Selector returning live elapsed ms for the active activity, saved draft ms for a
 * background paused activity, or 0 for an untouched activity.
 */
export function getActivityElapsedMs(state, dayId, activityId, nowMs = Date.now()) {
  if (!isValidTimerState(state) || !isNonEmptyString(dayId) || !isNonEmptyString(activityId)) {
    return 0;
  }
  if (
    state.status !== TIMER_STATUS.IDLE &&
    state.dayId === dayId &&
    state.activityId === activityId
  ) {
    return getElapsedMs(state, nowMs);
  }
  const key = getActivityKey(dayId, activityId);
  if (
    !isForbiddenDraftKey(key) &&
    isPlainObject(state.drafts) &&
    Object.hasOwn(state.drafts, key)
  ) {
    const entry = state.drafts[key];
    const acc = isPlainObject(entry) ? entry.accumulatedMs : undefined;
    return isValidNonNegativeMs(acc) ? normalizeZero(acc) : 0;
  }
  return 0;
}

/**
 * Formats seconds as MM:SS (< 1 hour) or H:MM:SS (>= 1 hour) using strict floor.
 */
export function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "00:00";
  }
  const totalSeconds = Math.floor(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const pad2 = (n) => String(n).padStart(2, "0");

  if (hours >= 1) {
    return `${hours}:${pad2(minutes)}:${pad2(secs)}`;
  }
  return `${pad2(minutes)}:${pad2(secs)}`;
}

/**
 * Starts or switches the live timer for `(dayId, activityId)`, enforcing the
 * single-active-timer invariant by saving any previously active activity into `drafts`.
 */
export function startTimer(state, dayId, activityId, nowMs = Date.now()) {
  const baseState = isValidTimerState(state) ? state : createTimerState();
  if (!isNonEmptyString(dayId) || !isNonEmptyString(activityId)) {
    return normalizeTimerState(baseState, nowMs);
  }

  const t = resolveNowMs(nowMs);
  const targetKey = getActivityKey(dayId, activityId);
  const isSameActivity =
    baseState.status !== TIMER_STATUS.IDLE &&
    baseState.dayId === dayId &&
    baseState.activityId === activityId;

  // Case 1: Same activity already RUNNING -> idempotent no-op (sanitizes corrupt input)
  if (isSameActivity && baseState.status === TIMER_STATUS.RUNNING) {
    return normalizeTimerState(baseState, t);
  }

  // Case 2: Same activity currently PAUSED -> resume cleanly
  if (isSameActivity && baseState.status === TIMER_STATUS.PAUSED) {
    return freezeTimerState({
      dayId: baseState.dayId,
      activityId: baseState.activityId,
      status: TIMER_STATUS.RUNNING,
      startedAtMs: t,
      accumulatedMs: isValidNonNegativeMs(baseState.accumulatedMs)
        ? normalizeZero(baseState.accumulatedMs)
        : 0,
      firstStartedAtIso: isValidIsoString(baseState.firstStartedAtIso)
        ? baseState.firstStartedAtIso
        : safeToIso(t),
      pausedByRest: false,
      drafts: cloneDrafts(baseState.drafts, targetKey),
    });
  }

  // Case 3: Currently IDLE -> restore draft if present or start fresh
  if (baseState.status === TIMER_STATUS.IDLE) {
    const nextDrafts = cloneDrafts(baseState.drafts);
    let accumulatedMs = 0;
    let firstStartedAtIso = safeToIso(t);
    if (!isForbiddenDraftKey(targetKey) && Object.hasOwn(nextDrafts, targetKey)) {
      accumulatedMs = normalizeZero(nextDrafts[targetKey].accumulatedMs);
      firstStartedAtIso = nextDrafts[targetKey].firstStartedAtIso;
      delete nextDrafts[targetKey];
    }

    return freezeTimerState({
      dayId,
      activityId,
      status: TIMER_STATUS.RUNNING,
      startedAtMs: t,
      accumulatedMs,
      firstStartedAtIso,
      pausedByRest: false,
      drafts: nextDrafts,
    });
  }

  // Case 4: Switching from a different active activity (RUNNING or PAUSED)
  const nextDrafts = cloneDrafts(baseState.drafts);
  if (isNonEmptyString(baseState.dayId) && isNonEmptyString(baseState.activityId)) {
    const prevKey = getActivityKey(baseState.dayId, baseState.activityId);
    if (!isForbiddenDraftKey(prevKey)) {
      const prevElapsedMs = getElapsedMs(baseState, nowMs);
      const prevIsoAnchor = isValidEpochMs(nowMs)
        ? normalizeZero(nowMs)
        : isValidEpochMs(baseState.startedAtMs)
          ? normalizeZero(baseState.startedAtMs)
          : t;
      nextDrafts[prevKey] = Object.freeze({
        accumulatedMs: normalizeZero(prevElapsedMs),
        firstStartedAtIso: isValidIsoString(baseState.firstStartedAtIso)
          ? baseState.firstStartedAtIso
          : safeToIso(prevIsoAnchor),
      });
    }
  }

  let accumulatedMs = 0;
  let firstStartedAtIso = safeToIso(t);
  if (!isForbiddenDraftKey(targetKey) && Object.hasOwn(nextDrafts, targetKey)) {
    const targetDraft = nextDrafts[targetKey];
    accumulatedMs = normalizeZero(targetDraft.accumulatedMs);
    firstStartedAtIso = isValidIsoString(targetDraft.firstStartedAtIso)
      ? targetDraft.firstStartedAtIso
      : safeToIso(t);
    delete nextDrafts[targetKey];
  }

  return freezeTimerState({
    dayId,
    activityId,
    status: TIMER_STATUS.RUNNING,
    startedAtMs: t,
    accumulatedMs,
    firstStartedAtIso,
    pausedByRest: false,
    drafts: nextDrafts,
  });
}

/**
 * Pauses the live timer, freezing accumulated wall-clock elapsed milliseconds.
 * When `{ byRest: true }`, marks `pausedByRest: true` ONLY if transitioning from RUNNING
 * (never overrides an existing manual pause). Manual pause (`byRest: false`) clears
 * `pausedByRest` on a rest-paused timer so rest completion will not auto-resume it.
 */
export function pauseTimer(state, nowMs = Date.now(), options = {}) {
  if (!isValidTimerState(state)) {
    return createTimerState();
  }
  const byRest = Boolean(isPlainObject(options) && options.byRest);

  if (state.status === TIMER_STATUS.IDLE) {
    return normalizeTimerState(state, nowMs);
  }

  const activeKey = getActivityKey(state.dayId, state.activityId);

  if (state.status === TIMER_STATUS.PAUSED) {
    if (!byRest && state.pausedByRest === true) {
      return freezeTimerState({
        dayId: state.dayId,
        activityId: state.activityId,
        status: TIMER_STATUS.PAUSED,
        startedAtMs: null,
        accumulatedMs: isValidNonNegativeMs(state.accumulatedMs)
          ? normalizeZero(state.accumulatedMs)
          : 0,
        firstStartedAtIso: isValidIsoString(state.firstStartedAtIso)
          ? state.firstStartedAtIso
          : safeToIso(resolveNowMs(nowMs)),
        pausedByRest: false,
        drafts: cloneDrafts(state.drafts, activeKey),
      });
    }
    return normalizeTimerState(state, nowMs);
  }

  if (state.status === TIMER_STATUS.RUNNING) {
    const elapsedMs = getElapsedMs(state, nowMs);
    const isoAnchor = isValidEpochMs(nowMs)
      ? normalizeZero(nowMs)
      : isValidEpochMs(state.startedAtMs)
        ? normalizeZero(state.startedAtMs)
        : Date.now();
    return freezeTimerState({
      dayId: state.dayId,
      activityId: state.activityId,
      status: TIMER_STATUS.PAUSED,
      startedAtMs: null,
      accumulatedMs: normalizeZero(elapsedMs),
      firstStartedAtIso: isValidIsoString(state.firstStartedAtIso)
        ? state.firstStartedAtIso
        : safeToIso(isoAnchor),
      pausedByRest: byRest,
      drafts: cloneDrafts(state.drafts, activeKey),
    });
  }

  return createTimerState();
}

/**
 * Resumes a PAUSED live timer. When `{ fromRest: true }`, resumes ONLY if
 * `state.pausedByRest === true` (respects manual user pauses).
 */
export function resumeTimer(state, nowMs = Date.now(), options = {}) {
  if (!isValidTimerState(state)) {
    return createTimerState();
  }
  const fromRest = Boolean(isPlainObject(options) && options.fromRest);

  if (state.status === TIMER_STATUS.IDLE || state.status === TIMER_STATUS.RUNNING) {
    return normalizeTimerState(state, nowMs);
  }

  if (state.status === TIMER_STATUS.PAUSED) {
    if (fromRest && state.pausedByRest !== true) {
      return normalizeTimerState(state, nowMs);
    }
    const t = resolveNowMs(nowMs);
    const activeKey = getActivityKey(state.dayId, state.activityId);
    return freezeTimerState({
      dayId: state.dayId,
      activityId: state.activityId,
      status: TIMER_STATUS.RUNNING,
      startedAtMs: t,
      accumulatedMs: isValidNonNegativeMs(state.accumulatedMs)
        ? normalizeZero(state.accumulatedMs)
        : 0,
      firstStartedAtIso: isValidIsoString(state.firstStartedAtIso)
        ? state.firstStartedAtIso
        : safeToIso(t),
      pausedByRest: false,
      drafts: cloneDrafts(state.drafts, activeKey),
    });
  }

  return createTimerState();
}

/**
 * Returns true iff the active timer can be saved (RUNNING or PAUSED with >= 1000ms elapsed).
 */
export function canStopAndSave(state, nowMs = Date.now()) {
  if (!isValidTimerState(state)) {
    return false;
  }
  if (state.status !== TIMER_STATUS.RUNNING && state.status !== TIMER_STATUS.PAUSED) {
    return false;
  }
  return getElapsedMs(state, nowMs) >= MIN_SAVE_DURATION_MS;
}

/**
 * Stops and saves the active session if elapsed >= 1000ms; otherwise returns
 * `{ error: "MIN_DURATION_REQUIRED", message, nextState, savedEntry: null }`
 * leaving state untouched (sanitizing malformed/corrupted inputs).
 */
export function stopAndSaveTimer(state, nowMs = Date.now()) {
  const baseState = isValidTimerState(state) ? state : createTimerState();

  if (!canStopAndSave(baseState, nowMs)) {
    return Object.freeze({
      error: "MIN_DURATION_REQUIRED",
      message: "Record at least 1 second before saving, or tap Reset.",
      nextState: normalizeTimerState(baseState, nowMs),
      savedEntry: null,
    });
  }

  const durationMs = normalizeZero(getElapsedMs(baseState, nowMs));
  const rawDurationSeconds = Math.floor(durationMs / 1000);
  const durationSeconds = Math.min(rawDurationSeconds, MAX_SESSION_DURATION_SECONDS);
  const hasValidNow = isValidEpochMs(nowMs);
  const fallbackAnchorMs = isValidEpochMs(baseState.startedAtMs)
    ? normalizeZero(baseState.startedAtMs)
    : Date.now();
  const startedAt = isValidIsoString(baseState.firstStartedAtIso)
    ? baseState.firstStartedAtIso
    : safeToIso(
        Math.max(0, (hasValidNow ? normalizeZero(nowMs) : fallbackAnchorMs) - durationMs)
      );
  const startedAtEpoch = Date.parse(startedAt);
  const clockAnchor = hasValidNow
    ? normalizeZero(nowMs)
    : isValidEpochMs(baseState.startedAtMs)
      ? normalizeZero(baseState.startedAtMs)
      : Number.isFinite(startedAtEpoch) && startedAtEpoch >= 0
        ? Math.min(startedAtEpoch + durationMs, MAX_VALID_EPOCH_MS)
        : Date.now();
  const endedAtMs = Number.isFinite(startedAtEpoch)
    ? Math.max(clockAnchor, startedAtEpoch + durationSeconds * 1000)
    : clockAnchor;
  const endedAt = safeToIso(Math.min(Math.max(0, endedAtMs), MAX_VALID_EPOCH_MS));

  const activeKey = getActivityKey(baseState.dayId, baseState.activityId);
  const nextState = freezeTimerState({
    dayId: null,
    activityId: null,
    status: TIMER_STATUS.IDLE,
    startedAtMs: null,
    accumulatedMs: 0,
    firstStartedAtIso: null,
    pausedByRest: false,
    drafts: cloneDrafts(baseState.drafts, activeKey),
  });

  const savedEntry = Object.freeze({
    dayId: baseState.dayId,
    activityId: baseState.activityId,
    startedAt,
    endedAt,
    durationSeconds,
    durationMs,
  });

  return Object.freeze({
    nextState,
    savedEntry,
  });
}

/**
 * Resets the active timer to IDLE without touching saved history or other activities' drafts.
 */
export function resetTimer(state) {
  if (!isValidTimerState(state)) {
    return createTimerState();
  }
  const activeKey =
    state.status !== TIMER_STATUS.IDLE
      ? getActivityKey(state.dayId, state.activityId)
      : null;

  return freezeTimerState({
    dayId: null,
    activityId: null,
    status: TIMER_STATUS.IDLE,
    startedAtMs: null,
    accumulatedMs: 0,
    firstStartedAtIso: null,
    pausedByRest: false,
    drafts: cloneDrafts(state.drafts, activeKey),
  });
}

/**
 * Serializes timer state into a versioned JSON snapshot string (never throws).
 */
export function serializeTimer(state) {
  if (!isValidTimerState(state)) {
    return JSON.stringify({
      schemaVersion: TIMER_SCHEMA_VERSION,
      ...createTimerState(),
    });
  }

  const isRunningValid =
    state.status === TIMER_STATUS.RUNNING &&
    isNonEmptyString(state.dayId) &&
    isNonEmptyString(state.activityId) &&
    isValidNonNegativeMs(state.accumulatedMs) &&
    isValidEpochMs(state.startedAtMs);

  const isPausedValid =
    state.status === TIMER_STATUS.PAUSED &&
    isNonEmptyString(state.dayId) &&
    isNonEmptyString(state.activityId) &&
    isValidNonNegativeMs(state.accumulatedMs);

  let activeKey = null;
  let payload;

  if (isRunningValid) {
    activeKey = getActivityKey(state.dayId, state.activityId);
    payload = {
      schemaVersion: TIMER_SCHEMA_VERSION,
      dayId: state.dayId,
      activityId: state.activityId,
      status: TIMER_STATUS.RUNNING,
      startedAtMs: normalizeZero(state.startedAtMs),
      accumulatedMs: normalizeZero(state.accumulatedMs),
      firstStartedAtIso: isValidIsoString(state.firstStartedAtIso)
        ? state.firstStartedAtIso
        : null,
      pausedByRest: false,
      drafts: {},
    };
  } else if (isPausedValid) {
    activeKey = getActivityKey(state.dayId, state.activityId);
    payload = {
      schemaVersion: TIMER_SCHEMA_VERSION,
      dayId: state.dayId,
      activityId: state.activityId,
      status: TIMER_STATUS.PAUSED,
      startedAtMs: null,
      accumulatedMs: normalizeZero(state.accumulatedMs),
      firstStartedAtIso: isValidIsoString(state.firstStartedAtIso)
        ? state.firstStartedAtIso
        : null,
      pausedByRest: Boolean(state.pausedByRest),
      drafts: {},
    };
  } else {
    payload = {
      schemaVersion: TIMER_SCHEMA_VERSION,
      dayId: null,
      activityId: null,
      status: TIMER_STATUS.IDLE,
      startedAtMs: null,
      accumulatedMs: 0,
      firstStartedAtIso: null,
      pausedByRest: false,
      drafts: {},
    };
  }

  const cleanDrafts = {};
  if (isPlainObject(state.drafts)) {
    for (const key of Object.keys(state.drafts)) {
      if (key === activeKey || !isNonEmptyString(key) || isForbiddenDraftKey(key)) {
        continue;
      }
      const d = state.drafts[key];
      if (!isPlainObject(d)) {
        continue;
      }
      if (!isValidNonNegativeMs(d.accumulatedMs) || !isValidIsoString(d.firstStartedAtIso)) {
        continue;
      }
      cleanDrafts[key] = {
        accumulatedMs: normalizeZero(d.accumulatedMs),
        firstStartedAtIso: d.firstStartedAtIso,
      };
    }
  }
  payload.drafts = cleanDrafts;

  return JSON.stringify(payload);
}

/**
 * Hydrates a serialized JSON string or plain object snapshot, safely neutralizing
 * corrupt inputs, prototype pollution, backward clocks, and >24h stale snapshots.
 */
export function hydrateTimer(raw, nowMs = Date.now()) {
  const t = resolveNowMs(nowMs);

  if (raw === null || raw === undefined || raw === "") {
    return createTimerState();
  }

  let parsed;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return createTimerState();
    }
  } else if (isPlainObject(raw)) {
    parsed = raw;
  } else {
    return createTimerState();
  }

  if (!isPlainObject(parsed)) {
    return createTimerState();
  }

  if (
    Object.hasOwn(parsed, "schemaVersion") &&
    parsed.schemaVersion !== TIMER_SCHEMA_VERSION
  ) {
    return createTimerState();
  }

  if (
    parsed.status !== TIMER_STATUS.IDLE &&
    parsed.status !== TIMER_STATUS.RUNNING &&
    parsed.status !== TIMER_STATUS.PAUSED
  ) {
    return createTimerState();
  }

  const cleanDrafts = {};
  if (isPlainObject(parsed.drafts)) {
    for (const key of Object.keys(parsed.drafts)) {
      if (!isNonEmptyString(key) || isForbiddenDraftKey(key)) {
        continue;
      }
      const d = parsed.drafts[key];
      if (!isPlainObject(d)) {
        continue;
      }
      if (!isValidNonNegativeMs(d.accumulatedMs)) {
        continue;
      }
      const cappedAcc = normalizeZero(Math.min(d.accumulatedMs, MAX_STALE_SNAPSHOT_MS));
      const iso = isValidIsoString(d.firstStartedAtIso)
        ? d.firstStartedAtIso
        : safeToIso(Math.max(0, t - cappedAcc));
      cleanDrafts[key] = Object.freeze({
        accumulatedMs: cappedAcc,
        firstStartedAtIso: iso,
      });
    }
  }

  if (parsed.status === TIMER_STATUS.IDLE) {
    return freezeTimerState({
      dayId: null,
      activityId: null,
      status: TIMER_STATUS.IDLE,
      startedAtMs: null,
      accumulatedMs: 0,
      firstStartedAtIso: null,
      pausedByRest: false,
      drafts: cleanDrafts,
    });
  }

  if (
    !isNonEmptyString(parsed.dayId) ||
    !isNonEmptyString(parsed.activityId) ||
    !isValidNonNegativeMs(parsed.accumulatedMs)
  ) {
    return freezeTimerState({
      dayId: null,
      activityId: null,
      status: TIMER_STATUS.IDLE,
      startedAtMs: null,
      accumulatedMs: 0,
      firstStartedAtIso: null,
      pausedByRest: false,
      drafts: cleanDrafts,
    });
  }

  // Enforce Invariant I4: active activity must not also live in drafts
  delete cleanDrafts[getActivityKey(parsed.dayId, parsed.activityId)];

  if (parsed.status === TIMER_STATUS.PAUSED) {
    const cappedAcc = normalizeZero(Math.min(parsed.accumulatedMs, MAX_STALE_SNAPSHOT_MS));
    const firstStartedAtIso = isValidIsoString(parsed.firstStartedAtIso)
      ? parsed.firstStartedAtIso
      : safeToIso(Math.max(0, t - cappedAcc));

    return freezeTimerState({
      dayId: parsed.dayId,
      activityId: parsed.activityId,
      status: TIMER_STATUS.PAUSED,
      startedAtMs: null,
      accumulatedMs: cappedAcc,
      firstStartedAtIso,
      pausedByRest: Boolean(parsed.pausedByRest),
      drafts: cleanDrafts,
    });
  }

  // Case C: RUNNING
  if (!isValidEpochMs(parsed.startedAtMs)) {
    return freezeTimerState({
      dayId: null,
      activityId: null,
      status: TIMER_STATUS.IDLE,
      startedAtMs: null,
      accumulatedMs: 0,
      firstStartedAtIso: null,
      pausedByRest: false,
      drafts: cleanDrafts,
    });
  }

  const rawStartedAtMs = normalizeZero(parsed.startedAtMs);
  const rawAccumulatedMs = normalizeZero(parsed.accumulatedMs);
  const firstStartedAtIso = isValidIsoString(parsed.firstStartedAtIso)
    ? parsed.firstStartedAtIso
    : safeToIso(Math.min(rawStartedAtMs, t));

  // Subcase C1: Backward clock on hydrate (startedAtMs > t)
  if (rawStartedAtMs > t) {
    if (rawAccumulatedMs > MAX_STALE_SNAPSHOT_MS) {
      return freezeTimerState({
        dayId: parsed.dayId,
        activityId: parsed.activityId,
        status: TIMER_STATUS.PAUSED,
        startedAtMs: null,
        accumulatedMs: MAX_STALE_SNAPSHOT_MS,
        firstStartedAtIso,
        pausedByRest: false,
        drafts: cleanDrafts,
      });
    }
    return freezeTimerState({
      dayId: parsed.dayId,
      activityId: parsed.activityId,
      status: TIMER_STATUS.RUNNING,
      startedAtMs: t,
      accumulatedMs: rawAccumulatedMs,
      firstStartedAtIso,
      pausedByRest: false,
      drafts: cleanDrafts,
    });
  }

  // Subcase C2: Normal forward clock (rawStartedAtMs <= t)
  const spanMs = t - rawStartedAtMs;
  const totalElapsedMs = rawAccumulatedMs + spanMs;

  if (spanMs > MAX_STALE_SNAPSHOT_MS || totalElapsedMs > MAX_STALE_SNAPSHOT_MS) {
    return freezeTimerState({
      dayId: parsed.dayId,
      activityId: parsed.activityId,
      status: TIMER_STATUS.PAUSED,
      startedAtMs: null,
      accumulatedMs: MAX_STALE_SNAPSHOT_MS,
      firstStartedAtIso,
      pausedByRest: false,
      drafts: cleanDrafts,
    });
  }

  return freezeTimerState({
    dayId: parsed.dayId,
    activityId: parsed.activityId,
    status: TIMER_STATUS.RUNNING,
    startedAtMs: rawStartedAtMs,
    accumulatedMs: rawAccumulatedMs,
    firstStartedAtIso,
    pausedByRest: false,
    drafts: cleanDrafts,
  });
}
