/**
 * Pure Wall-Clock Scheduled Rest Countdown State Machine & Activity Timer Coordinator (Stride50).
 *
 * Zero-dependency ES Module importing only from `./timer.js`.
 * Guarantees drift-free countdowns, single-fire completion, and strict anti-double-counting
 * invariant: `!(timerState.status === "RUNNING" && restState.status === "RESTING")`.
 */

import {
  TIMER_STATUS,
  normalizeTimerState,
  startTimer,
  pauseTimer,
  resumeTimer,
  stopAndSaveTimer,
  resetTimer,
} from "./timer.js";

export const MIN_REST_MS = 0;
export const MAX_REST_MS = 600_000; // 10 minutes
export const REST_STEP_MS = 15_000; // 15 seconds (-15s / +15s controls)

export const REST_STATUS = Object.freeze({
  IDLE: "IDLE",
  RESTING: "RESTING",
  PAUSED: "PAUSED",
  COMPLETED: "COMPLETED",
  SKIPPED: "SKIPPED",
});

export const REST_KIND = Object.freeze({
  INTER_SET: "inter_set",
  INTER_ACTIVITY: "inter_activity",
});

const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;
const VALID_REST_STATUSES = new Set([
  REST_STATUS.IDLE,
  REST_STATUS.RESTING,
  REST_STATUS.PAUSED,
  REST_STATUS.COMPLETED,
  REST_STATUS.SKIPPED,
]);
const REST_STATE_KEYS = [
  "status",
  "kind",
  "dayId",
  "activityId",
  "nextLabel",
  "totalMs",
  "remainingMs",
  "endAtMs",
  "completionHandled",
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

function isValidEpochMs(value) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_VALID_EPOCH_MS
  );
}

function resolveNowMs(nowMs) {
  return isValidEpochMs(nowMs) ? normalizeZero(nowMs) : Date.now();
}

function isRestActiveStatus(status) {
  return status === REST_STATUS.RESTING || status === REST_STATUS.PAUSED;
}

function normalizeRestKind(kind) {
  return kind === REST_KIND.INTER_ACTIVITY ? REST_KIND.INTER_ACTIVITY : REST_KIND.INTER_SET;
}

function normalizeRestId(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeRestLabel(value) {
  return typeof value === "string" ? value : "";
}

function normalizeRestTotalMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return normalizeZero(Math.min(MAX_REST_MS, value));
}

function hasValidRestingTiming(state) {
  return (
    normalizeRestTotalMs(state.totalMs) > 0 &&
    typeof state.endAtMs === "number" &&
    Number.isFinite(state.endAtMs) &&
    state.endAtMs >= 0
  );
}

function hasValidPausedTiming(state) {
  return (
    normalizeRestTotalMs(state.totalMs) > 0 &&
    typeof state.remainingMs === "number" &&
    Number.isFinite(state.remainingMs) &&
    state.remainingMs >= MIN_REST_MS
  );
}

function isRestStructurallyActive(state) {
  if (!isPlainObject(state)) {
    return false;
  }
  if (state.status === REST_STATUS.RESTING) {
    return hasValidRestingTiming(state);
  }
  if (state.status === REST_STATUS.PAUSED) {
    return hasValidPausedTiming(state);
  }
  return false;
}

function buildRestState(source, overrides) {
  const src = isPlainObject(source) ? source : {};
  const nextStatus = overrides.status;
  if (nextStatus === REST_STATUS.IDLE) {
    return createRestState();
  }
  const kind = normalizeRestKind(
    overrides.kind !== undefined ? overrides.kind : src.kind
  );
  const dayId = normalizeRestId(
    overrides.dayId !== undefined ? overrides.dayId : src.dayId
  );
  const activityId = normalizeRestId(
    overrides.activityId !== undefined ? overrides.activityId : src.activityId
  );
  const nextLabel = normalizeRestLabel(
    overrides.nextLabel !== undefined ? overrides.nextLabel : src.nextLabel
  );
  const totalMs = normalizeRestTotalMs(
    overrides.totalMs !== undefined ? overrides.totalMs : src.totalMs
  );
  const rawRemaining =
    overrides.remainingMs !== undefined ? overrides.remainingMs : src.remainingMs;
  const upperBound = totalMs > 0 ? totalMs : MAX_REST_MS;
  const remainingMs =
    typeof rawRemaining === "number" && Number.isFinite(rawRemaining)
      ? normalizeZero(Math.min(upperBound, Math.max(MIN_REST_MS, rawRemaining)))
      : MIN_REST_MS;
  const endAtMs =
    overrides.endAtMs !== undefined
      ? overrides.endAtMs === null
        ? null
        : normalizeZero(overrides.endAtMs)
      : null;
  const completionHandled = Boolean(overrides.completionHandled);

  return Object.freeze({
    status: nextStatus,
    kind,
    dayId,
    activityId,
    nextLabel,
    totalMs,
    remainingMs,
    endAtMs,
    completionHandled,
  });
}

function isCleanFrozenRestState(state) {
  if (
    !isPlainObject(state) ||
    Object.getPrototypeOf(state) !== Object.prototype ||
    !Object.isFrozen(state) ||
    !VALID_REST_STATUSES.has(state.status)
  ) {
    return false;
  }
  if (
    Object.getOwnPropertySymbols(state).length > 0 ||
    Object.keys(state).length !== REST_STATE_KEYS.length ||
    Object.getOwnPropertyNames(state).length !== REST_STATE_KEYS.length
  ) {
    return false;
  }
  for (const key of REST_STATE_KEYS) {
    if (!Object.hasOwn(state, key)) {
      return false;
    }
  }
  if (
    typeof state.totalMs !== "number" ||
    !Number.isFinite(state.totalMs) ||
    state.totalMs < MIN_REST_MS ||
    state.totalMs > MAX_REST_MS ||
    Object.is(state.totalMs, -0)
  ) {
    return false;
  }
  if (
    typeof state.remainingMs !== "number" ||
    !Number.isFinite(state.remainingMs) ||
    state.remainingMs < MIN_REST_MS ||
    state.remainingMs > state.totalMs ||
    Object.is(state.remainingMs, -0)
  ) {
    return false;
  }
  if (typeof state.completionHandled !== "boolean") {
    return false;
  }
  if (
    (state.dayId !== null && (typeof state.dayId !== "string" || state.dayId.length === 0)) ||
    (state.activityId !== null &&
      (typeof state.activityId !== "string" || state.activityId.length === 0)) ||
    typeof state.nextLabel !== "string"
  ) {
    return false;
  }

  if (state.status === REST_STATUS.IDLE) {
    return (
      state.kind === null &&
      state.dayId === null &&
      state.activityId === null &&
      state.nextLabel === "" &&
      state.totalMs === 0 &&
      state.remainingMs === 0 &&
      state.endAtMs === null &&
      state.completionHandled === false
    );
  }

  const validKind =
    state.kind === REST_KIND.INTER_SET || state.kind === REST_KIND.INTER_ACTIVITY;
  if (!validKind) {
    return false;
  }

  if (state.status === REST_STATUS.RESTING) {
    return (
      state.totalMs > 0 &&
      typeof state.endAtMs === "number" &&
      Number.isFinite(state.endAtMs) &&
      state.endAtMs >= 0 &&
      !Object.is(state.endAtMs, -0) &&
      state.completionHandled === false
    );
  }
  if (state.status === REST_STATUS.PAUSED) {
    return (
      state.totalMs > 0 &&
      state.remainingMs > 0 &&
      state.endAtMs === null &&
      state.completionHandled === false
    );
  }
  if (state.status === REST_STATUS.COMPLETED) {
    return (
      state.remainingMs === 0 &&
      state.endAtMs === null &&
      state.completionHandled === true
    );
  }
  return (
    state.remainingMs === 0 &&
    state.endAtMs === null &&
    state.completionHandled === false
  );
}

function normalizeRestNoOp(state) {
  if (!isPlainObject(state) || !VALID_REST_STATUSES.has(state.status)) {
    return createRestState();
  }
  if (isCleanFrozenRestState(state)) {
    return state;
  }
  if (state.status === REST_STATUS.IDLE) {
    return createRestState();
  }
  if (state.status === REST_STATUS.COMPLETED) {
    return buildRestState(state, {
      status: REST_STATUS.COMPLETED,
      remainingMs: 0,
      endAtMs: null,
      completionHandled: true,
    });
  }
  if (state.status === REST_STATUS.SKIPPED) {
    return buildRestState(state, {
      status: REST_STATUS.SKIPPED,
      remainingMs: 0,
      endAtMs: null,
      completionHandled: false,
    });
  }
  if (state.status === REST_STATUS.PAUSED) {
    if (!hasValidPausedTiming(state)) {
      return createRestState();
    }
    const totalMs = normalizeRestTotalMs(state.totalMs);
    const remainingMs = normalizeZero(
      Math.min(totalMs, Math.max(MIN_REST_MS, state.remainingMs))
    );
    if (remainingMs <= MIN_REST_MS) {
      return createRestState();
    }
    return buildRestState(state, {
      status: REST_STATUS.PAUSED,
      totalMs,
      remainingMs,
      endAtMs: null,
      completionHandled: false,
    });
  }
  if (!hasValidRestingTiming(state)) {
    return createRestState();
  }
  const totalMs = normalizeRestTotalMs(state.totalMs);
  const remainingMs =
    typeof state.remainingMs === "number" && Number.isFinite(state.remainingMs)
      ? normalizeZero(Math.min(totalMs, Math.max(MIN_REST_MS, state.remainingMs)))
      : totalMs;
  return buildRestState(state, {
    status: REST_STATUS.RESTING,
    totalMs,
    remainingMs,
    endAtMs: normalizeZero(state.endAtMs),
    completionHandled: false,
  });
}

/**
 * Creates a fresh IDLE Rest Timer state.
 */
export function createRestState() {
  return Object.freeze({
    status: REST_STATUS.IDLE,
    kind: null,
    dayId: null,
    activityId: null,
    nextLabel: "",
    totalMs: 0,
    remainingMs: 0,
    endAtMs: null,
    completionHandled: false,
  });
}

/**
 * Returns true ONCE when a transition moves from active unhandled rest into COMPLETED.
 */
export function didRestJustComplete(prevState, nextState) {
  return Boolean(
    isPlainObject(prevState) &&
      VALID_REST_STATUSES.has(prevState.status) &&
      isRestActiveStatus(prevState.status) &&
      isPlainObject(nextState) &&
      VALID_REST_STATUSES.has(nextState.status) &&
      !prevState.completionHandled &&
      nextState.status === REST_STATUS.COMPLETED &&
      nextState.completionHandled === true
  );
}

/**
 * Computes remaining rest duration in milliseconds clamped to `[0, upperBound]`.
 * Read-only: if caller explicitly passes invalid `nowMs` while RESTING,
 * returns clamped `state.remainingMs` instead of jumping to wall-clock `Date.now()`.
 */
export function getRemainingMs(state, nowMs = Date.now()) {
  if (!isPlainObject(state)) {
    return MIN_REST_MS;
  }
  if (
    state.status === REST_STATUS.IDLE ||
    state.status === REST_STATUS.COMPLETED ||
    state.status === REST_STATUS.SKIPPED
  ) {
    return MIN_REST_MS;
  }

  const hasValidTotal =
    typeof state.totalMs === "number" &&
    Number.isFinite(state.totalMs) &&
    state.totalMs > 0;
  const upperBound = hasValidTotal
    ? Math.min(state.totalMs, MAX_REST_MS)
    : MAX_REST_MS;

  const clampedSnapshot =
    typeof state.remainingMs === "number" && Number.isFinite(state.remainingMs)
      ? normalizeZero(Math.min(upperBound, Math.max(MIN_REST_MS, state.remainingMs)))
      : MIN_REST_MS;

  if (state.status === REST_STATUS.PAUSED) {
    return clampedSnapshot;
  }

  if (state.status === REST_STATUS.RESTING) {
    if (typeof state.endAtMs !== "number" || !Number.isFinite(state.endAtMs)) {
      return MIN_REST_MS;
    }
    if (!isValidEpochMs(nowMs)) {
      return clampedSnapshot;
    }
    const raw = state.endAtMs - normalizeZero(nowMs);
    return normalizeZero(Math.min(upperBound, Math.max(MIN_REST_MS, raw)));
  }

  return MIN_REST_MS;
}

/**
 * Computes remaining progress fraction strictly in `[0, 1]` (draining `1 -> 0`).
 */
export function getProgressRatio(state, nowMs = Date.now()) {
  if (
    !isPlainObject(state) ||
    typeof state.totalMs !== "number" ||
    !Number.isFinite(state.totalMs) ||
    state.totalMs <= 0
  ) {
    return 0;
  }
  const remaining = getRemainingMs(state, nowMs);
  const ratio = remaining / state.totalMs;
  if (!Number.isFinite(ratio)) {
    return 0;
  }
  return normalizeZero(Math.min(1, Math.max(0, ratio)));
}

/**
 * Starts a scheduled rest countdown. Implements the zero-rest guard:
 * non-finite, non-number, or `<= 0` seconds returns clean IDLE state.
 */
export function startRest(state, options, nowMs = Date.now()) {
  void state;
  const opts = isPlainObject(options) ? options : {};
  const {
    seconds,
    kind = REST_KIND.INTER_SET,
    dayId = null,
    activityId = null,
    nextLabel = "",
  } = opts;

  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return createRestState();
  }

  const totalMs = normalizeZero(
    Math.min(MAX_REST_MS, Math.max(1, Math.round(seconds * 1000)))
  );
  const normalizedKind =
    kind === REST_KIND.INTER_ACTIVITY ? REST_KIND.INTER_ACTIVITY : REST_KIND.INTER_SET;
  const normalizedDayId = typeof dayId === "string" && dayId.length > 0 ? dayId : null;
  const normalizedActivityId =
    typeof activityId === "string" && activityId.length > 0 ? activityId : null;
  const normalizedNextLabel = typeof nextLabel === "string" ? nextLabel : "";
  const now = resolveNowMs(nowMs);

  return Object.freeze({
    status: REST_STATUS.RESTING,
    kind: normalizedKind,
    dayId: normalizedDayId,
    activityId: normalizedActivityId,
    nextLabel: normalizedNextLabel,
    totalMs,
    remainingMs: totalMs,
    endAtMs: normalizeZero(now + totalMs),
    completionHandled: false,
  });
}

/**
 * Advances a RESTING countdown using wall-clock time; transitions ONCE to COMPLETED
 * when remaining time hits 0.
 */
export function tickRest(state, nowMs = Date.now()) {
  if (!isPlainObject(state) || state.status !== REST_STATUS.RESTING) {
    return normalizeRestNoOp(state);
  }
  if (!hasValidRestingTiming(state)) {
    return createRestState();
  }
  if (!isValidEpochMs(nowMs)) {
    return normalizeRestNoOp(state);
  }

  const remaining = getRemainingMs(state, nowMs);

  if (remaining <= MIN_REST_MS) {
    return buildRestState(state, {
      status: REST_STATUS.COMPLETED,
      remainingMs: 0,
      endAtMs: null,
      completionHandled: true,
    });
  }

  if (remaining === state.remainingMs) {
    return normalizeRestNoOp(state);
  }

  return buildRestState(state, {
    status: REST_STATUS.RESTING,
    remainingMs: normalizeZero(remaining),
    endAtMs: normalizeZero(state.endAtMs),
    completionHandled: false,
  });
}

/**
 * Pauses an active RESTING countdown, capturing remaining ms. If the rest deadline
 * has already passed at `nowMs`, transitions directly to COMPLETED.
 */
export function pauseRest(state, nowMs = Date.now()) {
  if (!isPlainObject(state) || state.status !== REST_STATUS.RESTING) {
    return normalizeRestNoOp(state);
  }
  if (!hasValidRestingTiming(state)) {
    return createRestState();
  }

  const remaining = getRemainingMs(state, nowMs);

  if (remaining <= MIN_REST_MS) {
    return buildRestState(state, {
      status: REST_STATUS.COMPLETED,
      remainingMs: 0,
      endAtMs: null,
      completionHandled: true,
    });
  }

  return buildRestState(state, {
    status: REST_STATUS.PAUSED,
    remainingMs: normalizeZero(remaining),
    endAtMs: null,
    completionHandled: false,
  });
}

/**
 * Resumes a PAUSED countdown by projecting `endAtMs = now + remainingMs`.
 * Transitions directly to COMPLETED if frozen remaining ms is `<= 0`.
 */
export function resumeRest(state, nowMs = Date.now()) {
  if (!isPlainObject(state) || state.status !== REST_STATUS.PAUSED) {
    return normalizeRestNoOp(state);
  }
  if (!hasValidPausedTiming(state)) {
    return createRestState();
  }

  const now = resolveNowMs(nowMs);
  const remaining = getRemainingMs(state, now);

  if (remaining <= MIN_REST_MS) {
    return buildRestState(state, {
      status: REST_STATUS.COMPLETED,
      remainingMs: 0,
      endAtMs: null,
      completionHandled: true,
    });
  }

  return buildRestState(state, {
    status: REST_STATUS.RESTING,
    remainingMs: normalizeZero(remaining),
    endAtMs: normalizeZero(now + remaining),
    completionHandled: false,
  });
}

/**
 * Adjusts remaining rest time by `deltaMs` (e.g., `+15_000` or `-15_000`) while
 * RESTING or PAUSED. Caps at `MAX_REST_MS` (expanding `totalMs` when needed) and
 * clamps `<= 0` directly to COMPLETED.
 */
export function adjustRest(state, deltaMs, nowMs = Date.now()) {
  if (!isPlainObject(state) || !isRestActiveStatus(state.status)) {
    return normalizeRestNoOp(state);
  }
  if (
    (state.status === REST_STATUS.RESTING && !hasValidRestingTiming(state)) ||
    (state.status === REST_STATUS.PAUSED && !hasValidPausedTiming(state))
  ) {
    return createRestState();
  }
  if (typeof deltaMs !== "number" || !Number.isFinite(deltaMs) || deltaMs === 0) {
    return normalizeRestNoOp(state);
  }
  if (state.status === REST_STATUS.RESTING && !isValidEpochMs(nowMs)) {
    return normalizeRestNoOp(state);
  }

  const now = state.status === REST_STATUS.RESTING ? normalizeZero(nowMs) : 0;
  const currentRemaining = getRemainingMs(state, now);
  const rawNext = currentRemaining + deltaMs;

  if (rawNext <= MIN_REST_MS) {
    return buildRestState(state, {
      status: REST_STATUS.COMPLETED,
      remainingMs: 0,
      endAtMs: null,
      completionHandled: true,
    });
  }

  const nextRemaining = normalizeZero(Math.min(MAX_REST_MS, rawNext));
  const baseTotal = normalizeRestTotalMs(state.totalMs);
  const nextTotal = normalizeZero(
    Math.min(MAX_REST_MS, Math.max(baseTotal, nextRemaining))
  );

  if (state.status === REST_STATUS.RESTING) {
    return buildRestState(state, {
      status: REST_STATUS.RESTING,
      totalMs: nextTotal,
      remainingMs: nextRemaining,
      endAtMs: normalizeZero(now + nextRemaining),
      completionHandled: false,
    });
  }

  return buildRestState(state, {
    status: REST_STATUS.PAUSED,
    totalMs: nextTotal,
    remainingMs: nextRemaining,
    endAtMs: null,
    completionHandled: false,
  });
}

/**
 * Skips an active (RESTING or PAUSED) rest without marking completionHandled.
 */
export function skipRest(state) {
  if (!isPlainObject(state) || !isRestActiveStatus(state.status)) {
    return normalizeRestNoOp(state);
  }
  if (
    (state.status === REST_STATUS.RESTING && !hasValidRestingTiming(state)) ||
    (state.status === REST_STATUS.PAUSED && !hasValidPausedTiming(state))
  ) {
    return createRestState();
  }
  return buildRestState(state, {
    status: REST_STATUS.SKIPPED,
    remainingMs: 0,
    endAtMs: null,
    completionHandled: false,
  });
}

/**
 * Dismisses any rest state cleanly back to IDLE.
 */
export function dismissRest(state) {
  void state;
  return createRestState();
}

/**
 * Coordinates Activity Timer and Scheduled Rest Timer across all 12 canonical events,
 * strictly preserving `!(timerState.status === "RUNNING" && restState.status === "RESTING")`
 * and preventing rest-time double-counting or hijacking of manual timer pauses.
 */
export function coordinateRestAndActivity(
  timerState,
  restState,
  event,
  nowMs = Date.now()
) {
  const timer = normalizeTimerState(timerState, nowMs);
  const rawRest =
    isPlainObject(restState) && VALID_REST_STATUSES.has(restState.status)
      ? restState
      : createRestState();
  const rest = normalizeRestNoOp(rawRest);
  const effectiveNow = nowMs === 0 ? 0 : nowMs;
  const evt = isPlainObject(event) ? event : null;
  const type = evt && typeof evt.type === "string" ? evt.type : null;
  const data = evt && isPlainObject(evt.payload) ? evt.payload : evt || {};

  let nextTimer = timer;
  let nextRest = rest;
  let autoPausedTimer = false;
  let autoResumedTimer = false;
  let autoSkippedRest = false;
  let savedEntry = null;
  let error = null;

  const wasRestActive = isRestStructurallyActive(rawRest);

  switch (type) {
    case "START_REST": {
      nextRest = startRest(rawRest, data, effectiveNow);
      if (nextRest.status === REST_STATUS.RESTING) {
        if (timer.status === TIMER_STATUS.RUNNING) {
          nextTimer = pauseTimer(timer, effectiveNow, { byRest: true });
          autoPausedTimer =
            nextTimer.status === TIMER_STATUS.PAUSED &&
            nextTimer.pausedByRest === true;
        }
      } else if (
        nextRest.status === REST_STATUS.IDLE &&
        wasRestActive &&
        timer.status === TIMER_STATUS.PAUSED &&
        timer.pausedByRest === true
      ) {
        nextTimer = resumeTimer(timer, effectiveNow, { fromRest: true });
        autoResumedTimer = nextTimer.status === TIMER_STATUS.RUNNING;
      }
      break;
    }

    case "TICK_REST": {
      nextRest = tickRest(rawRest, effectiveNow);
      if (
        didRestJustComplete(rawRest, nextRest) &&
        timer.status === TIMER_STATUS.PAUSED &&
        timer.pausedByRest === true
      ) {
        nextTimer = resumeTimer(timer, effectiveNow, { fromRest: true });
        autoResumedTimer = nextTimer.status === TIMER_STATUS.RUNNING;
      }
      break;
    }

    case "PAUSE_REST": {
      nextRest = pauseRest(rawRest, effectiveNow);
      if (
        didRestJustComplete(rawRest, nextRest) &&
        timer.status === TIMER_STATUS.PAUSED &&
        timer.pausedByRest === true
      ) {
        nextTimer = resumeTimer(timer, effectiveNow, { fromRest: true });
        autoResumedTimer = nextTimer.status === TIMER_STATUS.RUNNING;
      }
      break;
    }

    case "RESUME_REST": {
      nextRest = resumeRest(rawRest, effectiveNow);
      if (
        nextRest.status === REST_STATUS.RESTING &&
        timer.status === TIMER_STATUS.RUNNING
      ) {
        nextTimer = pauseTimer(timer, effectiveNow, { byRest: true });
        autoPausedTimer =
          nextTimer.status === TIMER_STATUS.PAUSED &&
          nextTimer.pausedByRest === true;
      } else if (
        didRestJustComplete(rawRest, nextRest) &&
        timer.status === TIMER_STATUS.PAUSED &&
        timer.pausedByRest === true
      ) {
        nextTimer = resumeTimer(timer, effectiveNow, { fromRest: true });
        autoResumedTimer = nextTimer.status === TIMER_STATUS.RUNNING;
      }
      break;
    }

    case "ADJUST_REST": {
      nextRest = adjustRest(rawRest, data.deltaMs, effectiveNow);
      if (
        didRestJustComplete(rawRest, nextRest) &&
        timer.status === TIMER_STATUS.PAUSED &&
        timer.pausedByRest === true
      ) {
        nextTimer = resumeTimer(timer, effectiveNow, { fromRest: true });
        autoResumedTimer = nextTimer.status === TIMER_STATUS.RUNNING;
      }
      break;
    }

    case "SKIP_REST": {
      nextRest = skipRest(rawRest);
      if (
        wasRestActive &&
        nextRest.status === REST_STATUS.SKIPPED &&
        timer.status === TIMER_STATUS.PAUSED &&
        timer.pausedByRest === true
      ) {
        nextTimer = resumeTimer(timer, effectiveNow, { fromRest: true });
        autoResumedTimer = nextTimer.status === TIMER_STATUS.RUNNING;
      }
      break;
    }

    case "DISMISS_REST": {
      nextRest = dismissRest(rawRest);
      if (
        wasRestActive &&
        timer.status === TIMER_STATUS.PAUSED &&
        timer.pausedByRest === true
      ) {
        nextTimer = resumeTimer(timer, effectiveNow, { fromRest: true });
        autoResumedTimer = nextTimer.status === TIMER_STATUS.RUNNING;
      }
      break;
    }

    case "START_TIMER": {
      const hasValidIds =
        typeof data.dayId === "string" &&
        data.dayId.trim().length > 0 &&
        typeof data.activityId === "string" &&
        data.activityId.trim().length > 0;
      nextTimer = startTimer(timer, data.dayId, data.activityId, effectiveNow);
      if (hasValidIds && nextTimer.status === TIMER_STATUS.RUNNING && wasRestActive) {
        nextRest = skipRest(rawRest);
        autoSkippedRest = nextRest.status === REST_STATUS.SKIPPED;
      }
      break;
    }

    case "PAUSE_TIMER": {
      nextTimer = pauseTimer(timer, effectiveNow, { byRest: false });
      break;
    }

    case "RESUME_TIMER": {
      nextTimer = resumeTimer(timer, effectiveNow, { fromRest: false });
      if (nextTimer.status === TIMER_STATUS.RUNNING && wasRestActive) {
        nextRest = skipRest(rawRest);
        autoSkippedRest = nextRest.status === REST_STATUS.SKIPPED;
      }
      break;
    }

    case "STOP_SAVE_TIMER": {
      const res = stopAndSaveTimer(timer, effectiveNow);
      if (res.error) {
        error = res.error;
        nextTimer = res.nextState ?? timer;
        savedEntry = null;
      } else {
        nextTimer = res.nextState;
        savedEntry = res.savedEntry;
      }
      break;
    }

    case "RESET_TIMER": {
      nextTimer = resetTimer(timer);
      break;
    }

    default:
      break;
  }

  // Defensive post-condition guard: NEVER allow RUNNING timer + RESTING countdown simultaneously
  if (
    nextTimer.status === TIMER_STATUS.RUNNING &&
    nextRest.status === REST_STATUS.RESTING
  ) {
    nextTimer = pauseTimer(nextTimer, effectiveNow, { byRest: true });
    autoPausedTimer =
      nextTimer.status === TIMER_STATUS.PAUSED &&
      nextTimer.pausedByRest === true;
  }

  const justCompleted = didRestJustComplete(rawRest, nextRest);

  return Object.freeze({
    timerState: nextTimer,
    restState: nextRest,
    justCompleted,
    autoPausedTimer,
    autoResumedTimer,
    autoSkippedRest,
    savedEntry,
    error,
  });
}
