import {
  createTimerState,
  hydrateTimer,
  normalizeTimerState,
  serializeTimer,
  TIMER_STATUS,
} from "../domain/timer.js";
import { getActivityById } from "../domain/routine.js";
import {
  createLocalApiBackend,
  STATIC_HOST_MARKER_KEY,
} from "./local-store.js";

export const TIMER_STORAGE_KEY = "stride50:active-timer:v1";
export const SESSION_DAY_STORAGE_KEY = "stride50:selected-day:v1";

export class ApiError extends Error {
  constructor({
    status = 0,
    code = "UNKNOWN_ERROR",
    message = "Request failed",
    details = null,
    isNetworkError = false,
  } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.isNetworkError = isNetworkError;
  }
}

export function clearTimerSnapshot() {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(TIMER_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restrictions (e.g. private browsing)
  }
}

export function saveTimerSnapshot(timerState) {
  try {
    if (typeof localStorage === "undefined") {
      return;
    }
    const hasDrafts =
      timerState &&
      timerState.drafts &&
      Object.keys(timerState.drafts).length > 0;
    if (!timerState || (timerState.status === TIMER_STATUS.IDLE && !hasDrafts)) {
      localStorage.removeItem(TIMER_STORAGE_KEY);
      return;
    }
    localStorage.setItem(TIMER_STORAGE_KEY, serializeTimer(timerState));
  } catch {
    // Ignore storage quota or private mode failures
  }
}

export function loadTimerSnapshot(nowMs = Date.now()) {
  try {
    if (typeof localStorage === "undefined") {
      return createTimerState();
    }
    const raw = localStorage.getItem(TIMER_STORAGE_KEY);
    if (raw === null) {
      return createTimerState();
    }
    const hydrated = hydrateTimer(raw, nowMs);

    // Discard unknown dayId/activityId references defensively
    if (
      hydrated.status !== TIMER_STATUS.IDLE &&
      !getActivityById(hydrated.dayId, hydrated.activityId)
    ) {
      clearTimerSnapshot();
      return createTimerState();
    }

    // Validate every key in hydrated.drafts (single "::" separator + valid plan activity)
    const rawDrafts = hydrated.drafts || {};
    const validDrafts = {};
    let removedAnyDraft = false;
    for (const key of Object.keys(rawDrafts)) {
      const sepIdx = key.indexOf("::");
      const hasExtraSep = sepIdx >= 0 && key.indexOf("::", sepIdx + 2) !== -1;
      if (sepIdx <= 0 || hasExtraSep) {
        removedAnyDraft = true;
        continue;
      }
      const dId = key.slice(0, sepIdx);
      const aId = key.slice(sepIdx + 2);
      if (!getActivityById(dId, aId)) {
        removedAnyDraft = true;
        continue;
      }
      validDrafts[key] = rawDrafts[key];
    }

    const cleaned = removedAnyDraft
      ? normalizeTimerState({ ...hydrated, drafts: validDrafts }, nowMs)
      : hydrated;

    // Clean up corrupt/empty snapshots that fell back to empty IDLE, or re-persist scrubbed drafts
    const hasDrafts = Object.keys(cleaned.drafts || {}).length > 0;
    if (cleaned.status === TIMER_STATUS.IDLE && !hasDrafts) {
      clearTimerSnapshot();
    } else if (removedAnyDraft || serializeTimer(cleaned) !== raw) {
      saveTimerSnapshot(cleaned);
    }
    return cleaned;
  } catch {
    clearTimerSnapshot();
    return createTimerState();
  }
}

export function saveSelectedDay(dayId) {
  try {
    if (typeof sessionStorage !== "undefined" && typeof dayId === "string" && dayId) {
      sessionStorage.setItem(SESSION_DAY_STORAGE_KEY, dayId);
    }
  } catch {
    // Ignore storage errors
  }
}

export function loadSelectedDay() {
  try {
    if (typeof sessionStorage === "undefined") {
      return null;
    }
    return sessionStorage.getItem(SESSION_DAY_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearSelectedDay() {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem(SESSION_DAY_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function createApiClient({
  baseUrl = "",
  timeoutMs = 15_000,
  onConnectionChange = null,
  mode = "auto",
} = {}) {
  let globalQueueTail = Promise.resolve();
  let storageMode = mode === "standalone" || mode === "server" ? mode : "auto";
  const localBackend = createLocalApiBackend({ ApiErrorCtor: ApiError });

  function readExplicitMode() {
    if (mode === "standalone" || mode === "server") {
      return mode;
    }
    try {
      if (typeof window !== "undefined" && window.location) {
        if (window.location.protocol === "file:") {
          return "standalone";
        }
        const queryMode = new URLSearchParams(window.location.search || "").get("mode");
        if (queryMode === "static" || queryMode === "standalone") {
          return "standalone";
        }
        if (queryMode === "server") {
          return "server";
        }
      }
    } catch {
      // Ignore URL parsing errors
    }
    return null;
  }

  function hasStaticHostMarker() {
    try {
      return typeof localStorage !== "undefined" && localStorage.getItem(STATIC_HOST_MARKER_KEY) === "1";
    } catch {
      return false;
    }
  }

  function setStaticHostMarker(enabled) {
    try {
      if (typeof localStorage === "undefined") {
        return;
      }
      if (enabled) {
        localStorage.setItem(STATIC_HOST_MARKER_KEY, "1");
      } else {
        localStorage.removeItem(STATIC_HOST_MARKER_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  function isValidServerBootstrap(plan, state) {
    return Boolean(
      plan &&
        typeof plan === "object" &&
        Array.isArray(plan.days) &&
        state &&
        typeof state === "object" &&
        typeof state.schemaVersion === "number" &&
        state.activities &&
        typeof state.activities === "object"
    );
  }

  async function requestJson(path, { method = "GET", body = undefined } = {}) {
    const hasBody = body !== undefined;
    const headers = {
      Accept: "application/json",
    };
    if (hasBody) {
      headers["Content-Type"] = "application/json; charset=utf-8";
    }

    let controller = null;
    let timeoutId = null;
    if (typeof AbortController === "function" && timeoutMs > 0) {
      controller = new AbortController();
      timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    }

    try {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        cache: "no-store",
        body: hasBody ? JSON.stringify(body) : undefined,
        signal: controller ? controller.signal : undefined,
      });

      let parsed = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }

      if (!response.ok) {
        const apiErr = new ApiError({
          status: response.status,
          code: parsed?.error ?? "HTTP_ERROR",
          message:
            parsed?.message ??
            response.statusText ??
            `Request failed (${response.status})`,
          details: parsed?.details ?? null,
          isNetworkError: response.status === 503 && parsed?.error === "OFFLINE",
        });
        if (response.status >= 500) {
          onConnectionChange?.({ online: false, error: apiErr });
        } else {
          onConnectionChange?.({ online: true, error: null });
        }
        throw apiErr;
      }

      onConnectionChange?.({ online: true, error: null });
      return parsed;
    } catch (err) {
      if (err instanceof ApiError) {
        throw err;
      }
      const apiErr = new ApiError({
        status: 0,
        code: "NETWORK_ERROR",
        message: "Server unreachable. Check Wi-Fi connection and retry.",
        isNetworkError: true,
      });
      onConnectionChange?.({ online: false, error: apiErr });
      throw apiErr;
    } finally {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
    }
  }

  // Direct transactional write helpers (safe to invoke inside enqueueMutation)
  const tx = {
    async patchActivity(dayId, activityId, patch) {
      if (storageMode === "standalone") {
        return localBackend.patchActivity(dayId, activityId, patch);
      }
      return requestJson(
        `/api/activities/${encodeURIComponent(dayId)}/${encodeURIComponent(activityId)}`,
        { method: "PATCH", body: patch }
      );
    },

    async logSession({ savedEntry, setsCompletedAtLog, rpe, notes }) {
      if (storageMode === "standalone") {
        return localBackend.logSession({ savedEntry, setsCompletedAtLog, rpe, notes });
      }
      const safeSets = Math.max(
        0,
        Math.min(50, Math.floor(Number(setsCompletedAtLog) || 0))
      );
      const payload = {
        dayId: savedEntry.dayId,
        activityId: savedEntry.activityId,
        startedAt: savedEntry.startedAt,
        endedAt: savedEntry.endedAt,
        durationSeconds: savedEntry.durationSeconds,
        durationMs: savedEntry.durationMs,
        setsCompletedAtLog: safeSets,
      };
      if (rpe !== undefined && rpe !== null) {
        payload.rpe = rpe;
      }
      if (notes !== undefined && notes !== null) {
        payload.notes = notes;
      }
      return requestJson("/api/sessions/log", {
        method: "POST",
        body: payload,
      });
    },

    async deleteSessionLog(logId) {
      if (storageMode === "standalone") {
        return localBackend.deleteSessionLog(logId);
      }
      return requestJson(`/api/sessions/log/${encodeURIComponent(logId)}`, {
        method: "DELETE",
      });
    },

    async updateRestDay(dayId, payload) {
      if (storageMode === "standalone") {
        return localBackend.updateRestDay(dayId, payload);
      }
      return requestJson(`/api/rest-day/${encodeURIComponent(dayId)}`, {
        method: "POST",
        body: payload,
      });
    },

    async patchPreferences(patch) {
      if (storageMode === "standalone") {
        return localBackend.patchPreferences(patch);
      }
      return requestJson("/api/preferences", {
        method: "PATCH",
        body: patch,
      });
    },

    async swapSchedule({ dayIdA, dayIdB, confirmed }) {
      if (storageMode === "standalone") {
        return localBackend.swapSchedule({ dayIdA, dayIdB, confirmed });
      }
      const payload = { dayIdA, dayIdB };
      if (typeof confirmed === "boolean") {
        payload.confirmed = confirmed;
      }
      return requestJson("/api/schedule/swap", {
        method: "POST",
        body: payload,
      });
    },

    async resetProgress({ scope = "all", dayId = undefined } = {}) {
      if (storageMode === "standalone") {
        return localBackend.resetProgress({ scope, dayId });
      }
      const payload = scope === "day" ? { scope: "day", dayId } : { scope: "all" };
      return requestJson("/api/reset", {
        method: "POST",
        body: payload,
      });
    },
  };

  // Global FIFO mutation queue (never wedges when an individual task throws)
  function enqueueMutation(_key, taskFn) {
    const run = globalQueueTail.then(() => taskFn(tx));
    globalQueueTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  return {
    getMode() {
      return storageMode;
    },
    isStandaloneMode() {
      return storageMode === "standalone";
    },
    async getHealth() {
      if (storageMode === "standalone") {
        return localBackend.getHealth();
      }
      return requestJson("/api/health");
    },
    async getNetworkInfo() {
      if (storageMode === "standalone") {
        return localBackend.getNetworkInfo();
      }
      return requestJson("/api/network-info");
    },
    async getPlan() {
      if (storageMode === "standalone") {
        return localBackend.getPlan();
      }
      return requestJson("/api/plan");
    },
    async getState() {
      if (storageMode === "standalone") {
        return localBackend.getState();
      }
      return requestJson("/api/state");
    },
    async bootstrap() {
      const explicitMode = readExplicitMode();
      if (explicitMode === "standalone") {
        storageMode = "standalone";
        onConnectionChange?.({ online: true, error: null });
        return { plan: localBackend.getPlan(), state: localBackend.getState() };
      }
      if (explicitMode === "server") {
        setStaticHostMarker(false);
        storageMode = "server";
      } else if (storageMode === "standalone" || (storageMode === "auto" && hasStaticHostMarker())) {
        storageMode = "standalone";
        onConnectionChange?.({ online: true, error: null });
        return { plan: localBackend.getPlan(), state: localBackend.getState() };
      }

      try {
        const [plan, state] = await Promise.all([
          requestJson("/api/plan"),
          requestJson("/api/state"),
        ]);
        if (isValidServerBootstrap(plan, state)) {
          storageMode = "server";
          setStaticHostMarker(false);
          return { plan, state };
        }
        // Static hosts with SPA HTML fallback return 200 non-JSON for /api/*
        if (explicitMode !== "server") {
          storageMode = "standalone";
          setStaticHostMarker(true);
          onConnectionChange?.({ online: true, error: null });
          return { plan: localBackend.getPlan(), state: localBackend.getState() };
        }
        throw new ApiError({
          status: 500,
          code: "INVALID_RESPONSE",
          message: "Unexpected response from Stride50 server.",
        });
      } catch (err) {
        if (
          explicitMode !== "server" &&
          err instanceof ApiError &&
          (err.status === 404 || err.status === 405)
        ) {
          storageMode = "standalone";
          setStaticHostMarker(true);
          onConnectionChange?.({ online: true, error: null });
          return { plan: localBackend.getPlan(), state: localBackend.getState() };
        }
        throw err;
      }
    },

    exportBackup(overrideState = null) {
      return localBackend.exportBackupJson(overrideState);
    },

    importBackup(rawText) {
      return enqueueMutation("backup-import", async () => {
        if (storageMode !== "standalone") {
          throw new ApiError({
            status: 400,
            code: "SERVER_MODE_ONLY",
            message: "Backup import is available in standalone browser mode.",
          });
        }
        return localBackend.importBackupJson(rawText);
      });
    },

    enqueueMutation,

    patchActivity(dayId, activityId, patch) {
      return enqueueMutation(`${dayId}::${activityId}`, (t) =>
        t.patchActivity(dayId, activityId, patch)
      );
    },
    logSession(args) {
      return enqueueMutation("session-log", (t) => t.logSession(args));
    },
    deleteSessionLog(logId) {
      return enqueueMutation("session-log", (t) => t.deleteSessionLog(logId));
    },
    updateRestDay(dayId, payload) {
      return enqueueMutation(`rest-day::${dayId}`, (t) =>
        t.updateRestDay(dayId, payload)
      );
    },
    patchPreferences(patch) {
      return enqueueMutation("preferences", (t) => t.patchPreferences(patch));
    },
    swapSchedule(args) {
      return enqueueMutation("schedule-swap", (t) => t.swapSchedule(args));
    },
    resetProgress(args) {
      return enqueueMutation("reset", (t) => t.resetProgress(args));
    },
    flushQueue() {
      return globalQueueTail;
    },
  };
}
