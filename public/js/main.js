import { applyDayOrder, WEEKLY_PLAN } from "./domain/routine.js";
import {
  createTimerState,
  getActivityKey,
  getElapsedMs,
  normalizeTimerState,
  pauseTimer,
  TIMER_STATUS,
} from "./domain/timer.js";
import {
  coordinateRestAndActivity,
  createRestState,
  getRemainingMs,
  REST_KIND,
  REST_STATUS,
} from "./domain/rest-timer.js";
import {
  checkCompleteSetAction,
  checkMarkCompleteAction,
  resolveEffectiveTargetSets,
} from "./domain/set-warnings.js";
import {
  clearSelectedDay,
  clearTimerSnapshot,
  createApiClient,
  loadSelectedDay,
  loadTimerSnapshot,
  saveSelectedDay,
  saveTimerSnapshot,
} from "./services/api-client.js";
import { createAudioHaptics } from "./services/audio-haptics.js";
import {
  createTodayHeroElement,
  createWeeklySummaryElement,
  createWeekStripElement,
  patchTodayHeroElement,
  patchWeeklySummaryElement,
  patchWeekStripElement,
} from "./ui/week-strip.js";
import {
  createActivityCardElement,
  createGuidedPlayerElement,
  patchActivityCardElement,
  patchActivityCardSetsOnly,
  patchActivityCardTimerOnly,
  patchActivityTimerTick,
  patchMiniActiveTimerTick,
  renderIncompleteSetsDialog,
  renderMiniActiveTimer,
  renderOverSetDialog,
} from "./ui/workout-player.js";
import {
  patchRestOverlaySound,
  patchRestOverlayTick,
  renderRestOverlay,
} from "./ui/rest-overlay.js";
import { createRestDayView, patchRestDayView } from "./ui/rest-day-view.js";
import { createWeekPlanView } from "./ui/week-plan-view.js";
import { createLibraryView } from "./ui/library-view.js";
import { createProgressView, renderResetWeekDialog } from "./ui/progress-view.js";
import { renderPhoneQrModal } from "./ui/qr-modal.js";

const VALID_TABS = new Set(["today", "plan", "library", "history"]);

// Persistent Shell DOM References
const dom = {
  main: document.getElementById("app-main"),
  connectionBanner: document.getElementById("connection-banner-slot"),
  miniTimerSlot: document.getElementById("mini-timer-slot"),
  restOverlayRoot: document.getElementById("rest-overlay-root"),
  modalRoot: document.getElementById("modal-root"),
  toastRoot: document.getElementById("toast-root"),
  srAnnouncer: document.getElementById("sr-announcer"),
  srAlert: document.getElementById("sr-alert"),
  btnSoundToggle: document.querySelector('[data-testid="btn-sound-toggle"]'),
  btnPhoneQr: document.querySelector('[data-testid="btn-phone-qr"]'),
  navButtons: Array.from(document.querySelectorAll("#bottom-nav [data-tab]")),
};

// Centralized Application State
const app = {
  plan: null,
  serverState: null,
  timerState: createTimerState(),
  timerHydrated: false,
  restState: createRestState(),
  activeTab: "today",
  selectedDayId: "mon",
  guidedMode: {
    active: false,
    dayId: null,
    activityIndex: 0,
  },
  swapUi: {
    swapMode: false,
    selectedDayIdA: null,
    pendingUnsafeSwap: null,
  },
  libraryUi: {
    category: "all",
    query: "",
  },
  videoUiByActivity: new Map(),
  libraryVideoUiBySlug: new Map(),
  restNotesPendingByDay: new Map(),
  isGuidedTransitionRest: false,
  timerGuardNotice: null,
  activeModal: null,
  isSubmittingModal: false,
  savingSessionKeys: new Set(),
  isSwapping: false,
  deletingLogIds: new Set(),
  lastCountdownCueSec: null,
  tickIntervalId: null,
  toastTimeoutId: null,
  activityErrorSeq: new Map(),
  confirmedSoundEnabled: true,
  soundToggleSeq: 0,
  qrFetchSeq: 0,
  resetEpoch: 0,
  networkInfoCache: null,
  offlineBannerMessage: null,
  lastModalTriggerEl: null,
};

const audioHaptics = createAudioHaptics();

const apiClient = createApiClient({
  onConnectionChange({ online, error }) {
    if (online) {
      if (app.offlineBannerMessage) {
        app.offlineBannerMessage = null;
        renderConnectionBanner();
      }
    } else if (error) {
      app.offlineBannerMessage = error.message;
      renderConnectionBanner();
    }
  },
});

// ============================================================================
// Helpers & Lookups
// ============================================================================

function getDayFromPlan(dayId) {
  return app.plan?.days?.find((d) => d.id === dayId) || null;
}

function getActivityFromPlan(dayId, activityId) {
  const day = getDayFromPlan(dayId);
  if (!day) return { day: null, activity: null, index: -1, nextActivity: null };
  const index = (day.activities || []).findIndex((a) => a.id === activityId);
  if (index < 0) return { day, activity: null, index: -1, nextActivity: null };
  return {
    day,
    activity: day.activities[index],
    index,
    nextActivity: day.activities[index + 1] || null,
  };
}

function getActivityState(dayId, activityId) {
  const existing = app.serverState?.activities?.[dayId]?.[activityId];
  if (existing) return existing;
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

function getRestDayState(dayId) {
  const existing = app.serverState?.restDays?.[dayId];
  if (existing) return existing;
  return {
    checkedItemIds: [],
    feeling: null,
    notes: "",
    completed: false,
    completedAt: null,
    updatedAt: null,
  };
}

function isTimerOrRestRunning() {
  return (
    app.timerState.status === TIMER_STATUS.RUNNING ||
    app.restState.status === REST_STATUS.RESTING
  );
}

function announce(message, assertive = false) {
  const target = assertive ? dom.srAlert : dom.srAnnouncer;
  if (!target) return;
  target.textContent = "";
  setTimeout(() => {
    target.textContent = message;
  }, 20);
}

function showToast(message) {
  if (!dom.toastRoot || !message) return;
  if (app.toastTimeoutId !== null) {
    clearTimeout(app.toastTimeoutId);
    app.toastTimeoutId = null;
  }
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  dom.toastRoot.replaceChildren(el);
  app.toastTimeoutId = setTimeout(() => {
    dom.toastRoot.replaceChildren();
    app.toastTimeoutId = null;
  }, 2600);
}

function renderConnectionBanner() {
  if (!dom.connectionBanner) return;
  if (!app.offlineBannerMessage || !app.plan || !app.serverState) {
    dom.connectionBanner.replaceChildren();
    return;
  }
  const banner = document.createElement("div");
  banner.className = "connection-banner";
  banner.setAttribute("role", "alert");

  const msg = document.createElement("span");
  msg.textContent = app.offlineBannerMessage;

  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "btn btn--outline";
  retryBtn.textContent = "Retry Sync";
  retryBtn.addEventListener("click", async () => {
    if (retryBtn.disabled) return;
    retryBtn.disabled = true;
    if (!app.plan || !app.serverState) {
      await boot();
      return;
    }
    try {
      const { plan, state } = await apiClient.bootstrap();
      app.plan = plan;
      app.serverState = state;
      app.confirmedSoundEnabled = state.preferences?.soundEnabled !== false;
      audioHaptics.setPreferences(state.preferences || {});
      app.offlineBannerMessage = null;
      renderConnectionBanner();
      syncHeaderSoundButton();
      syncRestOverlay();
      syncMiniActiveTimer();
      syncTickInterval();
      mountCurrentView();
      showToast("Reconnected and synced.");
    } catch (err) {
      app.offlineBannerMessage = err.message || "Still unable to reach server.";
      renderConnectionBanner();
    }
  });

  banner.append(msg, retryBtn);
  dom.connectionBanner.replaceChildren(banner);
}

function syncHeaderSoundButton() {
  const enabled = audioHaptics.isSoundEnabled();
  if (dom.btnSoundToggle) {
    dom.btnSoundToggle.setAttribute("aria-pressed", String(enabled));
    dom.btnSoundToggle.setAttribute(
      "aria-label",
      enabled ? "Toggle timer sound cues (currently on)" : "Toggle timer sound cues (currently muted)"
    );
    const lbl = dom.btnSoundToggle.querySelector(".header-btn__label");
    if (lbl) lbl.textContent = enabled ? "Sound" : "Muted";
  }
  patchRestOverlaySound(dom.restOverlayRoot, enabled);
}

function syncNavHighlight() {
  document.body.classList.toggle(
    "is-library-tab",
    !app.guidedMode.active && app.activeTab === "library"
  );
  for (const btn of dom.navButtons) {
    const tab = btn.dataset.tab;
    const isActive = !app.guidedMode.active && tab === app.activeTab;
    btn.classList.toggle("is-active", isActive);
    if (isActive) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  }
}

// ============================================================================
// Singleton Overlays: Mini Active Timer & Rest Overlay
// ============================================================================

function syncMiniActiveTimer(nowMs = Date.now()) {
  const day = getDayFromPlan(app.timerState.dayId);
  const { activity } = getActivityFromPlan(app.timerState.dayId, app.timerState.activityId);
  const currentGuidedAct =
    app.guidedMode.active && app.guidedMode.dayId
      ? getDayFromPlan(app.guidedMode.dayId)?.activities?.[app.guidedMode.activityIndex] || null
      : null;

  const isGuidedOnThisActivity =
    app.guidedMode.active &&
    app.guidedMode.dayId === app.timerState.dayId &&
    currentGuidedAct?.id === app.timerState.activityId;

  const visible = renderMiniActiveTimer(dom.miniTimerSlot, {
    timerState: app.timerState,
    restState: app.restState,
    day,
    activity,
    isGuidedOnThisActivity,
    nowMs,
    actions: {
      onJumpToActiveTimer: handleJumpToActiveTimer,
      onPauseTimer: handlePauseTimer,
      onResumeTimer: handleResumeTimer,
    },
  });
  document.body.classList.toggle("has-mini-timer", visible);
}

function syncRestOverlay(nowMs = Date.now()) {
  const visible = renderRestOverlay(dom.restOverlayRoot, {
    restState: app.restState,
    soundEnabled: audioHaptics.isSoundEnabled(),
    nowMs,
    actions: {
      onToggleSound: handleToggleSound,
      onAdjust: handleAdjustRest,
      onPause: handlePauseRest,
      onResume: handleResumeRest,
      onSkip: handleSkipRest,
      onDismiss: handleDismissRest,
    },
  });
  document.body.classList.toggle("has-rest-overlay", visible);
}

// ============================================================================
// Tier 2 Surgical DOM Patchers (Never replace <video> or focused inputs)
// ============================================================================

function patchActivityCardInDom(dayId, activityId, nowMs = Date.now()) {
  const cardEl = dom.main.querySelector(
    `[data-testid="activity-card-${activityId}"]`
  );
  if (!cardEl) return;
  const { day, activity, index, nextActivity } = getActivityFromPlan(dayId, activityId);
  if (!day || !activity) return;

  patchActivityCardElement(cardEl, {
    day,
    activity,
    activityIndex: index,
    totalActivities: day.activities.length,
    nextActivity,
    activityState: getActivityState(dayId, activityId),
    timerState: app.timerState,
    restState: app.restState,
    timerGuardNotice: app.timerGuardNotice,
    isGuidedMode: app.guidedMode.active,
    nowMs,
    actions: activityCardActions,
  });
}

function patchActivityCardSetsOnlyInDom(dayId, activityId) {
  const cardEl = dom.main.querySelector(
    `[data-testid="activity-card-${activityId}"]`
  );
  if (!cardEl) return;
  const { activity } = getActivityFromPlan(dayId, activityId);
  if (!activity) return;

  patchActivityCardSetsOnly(cardEl, {
    activity,
    activityState: getActivityState(dayId, activityId),
  });
}

function patchActivityCardTimerOnlyInDom(dayId, activityId, nowMs = Date.now()) {
  const cardEl = dom.main.querySelector(
    `[data-testid="activity-card-${activityId}"]`
  );
  if (!cardEl) return;
  const { day, activity } = getActivityFromPlan(dayId, activityId);
  if (!day || !activity) return;

  patchActivityCardTimerOnly(cardEl, {
    day,
    activity,
    activityState: getActivityState(dayId, activityId),
    timerState: app.timerState,
    restState: app.restState,
    timerGuardNotice: app.timerGuardNotice,
    nowMs,
    actions: activityCardActions,
  });
}

function patchTodayChrome() {
  if (app.guidedMode.active) {
    // Update segmented guided progress bar completion dots in place
    const day = getDayFromPlan(app.guidedMode.dayId);
    if (day) {
      const segs = dom.main.querySelectorAll(".guided-progress-bar__seg");
      const dayActs = app.serverState.activities?.[day.id] || {};
      day.activities.forEach((act, idx) => {
        const seg = segs[idx];
        if (seg) {
          seg.classList.toggle("is-done", Boolean(dayActs[act.id]?.completed));
        }
      });
    }
    return;
  }

  if (app.activeTab === "history") {
    mountCurrentView();
    return;
  }

  if (app.activeTab === "plan" && !app.swapUi.swapMode) {
    mountCurrentView();
    return;
  }

  const summaryEl = dom.main.querySelector('[data-testid="weekly-progress-summary"]');
  if (summaryEl) {
    patchWeeklySummaryElement(summaryEl, app.serverState.summary);
  }

  if (app.activeTab === "today") {
    const stripEl = dom.main.querySelector('[data-testid="week-strip"]');
    if (stripEl) {
      patchWeekStripElement(stripEl, {
        days: app.plan.days,
        selectedDayId: app.selectedDayId,
        serverState: app.serverState,
      });
    }
    const day = getDayFromPlan(app.selectedDayId);
    if (day?.isRestDay) {
      const restViewEl = dom.main.querySelector('[data-testid="rest-day-view"]');
      if (restViewEl) {
        patchRestDayView(restViewEl, {
          day,
          restDayState: getRestDayState(day.id),
          hasPendingNotes: (app.restNotesPendingByDay.get(day.id) || 0) > 0,
        });
      }
    } else if (day) {
      const heroEl = dom.main.querySelector(".today-hero");
      if (heroEl) {
        patchTodayHeroElement(heroEl, { day, serverState: app.serverState });
      }
    }
  }
}

// ============================================================================
// Tier 1 Wall-Clock 200ms Tick Loop & Visibility Handling
// ============================================================================

function syncTickInterval() {
  const shouldTick = isTimerOrRestRunning();
  if (shouldTick && app.tickIntervalId === null) {
    app.tickIntervalId = setInterval(() => onTick(Date.now()), 200);
  } else if (!shouldTick && app.tickIntervalId !== null) {
    clearInterval(app.tickIntervalId);
    app.tickIntervalId = null;
  }
  audioHaptics.syncWakeLock(shouldTick);
}

function onTick(nowMs) {
  // 1. Tick scheduled rest countdown if active
  if (app.restState.status === REST_STATUS.RESTING) {
    const coord = coordinateRestAndActivity(
      app.timerState,
      app.restState,
      { type: "TICK_REST" },
      nowMs
    );

    if (coord.justCompleted) {
      const prevTimerAct = app.timerState.activityId;
      const prevTimerDay = app.timerState.dayId;
      app.timerState = coord.timerState;
      app.restState = coord.restState;
      app.lastCountdownCueSec = null;
      saveTimerSnapshot(app.timerState);

      audioHaptics.playRestComplete();
      audioHaptics.vibrateRestComplete();
      announce("Rest complete — ready for your next set.", true);

      syncRestOverlay(nowMs);
      if (coord.autoResumedTimer && prevTimerDay && prevTimerAct) {
        patchActivityCardTimerOnlyInDom(prevTimerDay, prevTimerAct, nowMs);
      }
      syncMiniActiveTimer(nowMs);
      syncTickInterval();
    } else {
      app.restState = coord.restState;
      const remMs = getRemainingMs(app.restState, nowMs);
      const sec = Math.ceil(remMs / 1000);
      if (
        sec >= 1 &&
        sec <= 3 &&
        sec !== app.lastCountdownCueSec &&
        app.restState.totalMs >= sec * 1000
      ) {
        app.lastCountdownCueSec = sec;
        audioHaptics.playCountdownTick(sec);
        audioHaptics.vibrateCountdownTick();
      }
      // Tier 1 surgical rest display + SVG ring update
      patchRestOverlayTick(dom.restOverlayRoot, app.restState, nowMs);
    }
  }

  // 2. Tick active live workout stopwatch (Tier 1 surgical .textContent update)
  if (app.timerState.status === TIMER_STATUS.RUNNING) {
    patchActivityTimerTick(dom.main, app.timerState, nowMs);
    patchMiniActiveTimerTick(dom.miniTimerSlot, app.timerState, nowMs);

    if (
      app.timerGuardNotice &&
      app.timerState.activityId === app.timerGuardNotice.activityId &&
      getElapsedMs(app.timerState, nowMs) >= 1000 &&
      nowMs - (app.timerGuardNotice.shownAtMs || 0) >= 3000
    ) {
      app.timerGuardNotice = null;
      const staleNotice = dom.main.querySelector('[data-testid="timer-guard-notice"]');
      staleNotice?.remove();
    }
  }
}

// ============================================================================
// Coordinated Timer & Rest Actions (Single Coordinator Path)
// ============================================================================

function dispatchTimerRestEvent(event, nowMs = Date.now()) {
  const prevTimerDay = app.timerState.dayId;
  const prevTimerAct = app.timerState.activityId;
  const coord = coordinateRestAndActivity(app.timerState, app.restState, event, nowMs);

  app.timerState = coord.timerState;
  app.restState = coord.restState;
  if (
    app.restState.status === REST_STATUS.IDLE ||
    app.restState.status === REST_STATUS.SKIPPED
  ) {
    app.isGuidedTransitionRest = false;
  }
  saveTimerSnapshot(app.timerState);

  if (coord.justCompleted) {
    app.lastCountdownCueSec = null;
    audioHaptics.playRestComplete();
    audioHaptics.vibrateRestComplete();
    announce("Rest complete — ready for your next set.", true);
  }

  syncTickInterval();
  syncRestOverlay(nowMs);
  syncMiniActiveTimer(nowMs);

  if (prevTimerDay && prevTimerAct) {
    patchActivityCardTimerOnlyInDom(prevTimerDay, prevTimerAct, nowMs);
  }
  if (
    app.timerState.dayId &&
    app.timerState.activityId &&
    (app.timerState.dayId !== prevTimerDay || app.timerState.activityId !== prevTimerAct)
  ) {
    patchActivityCardTimerOnlyInDom(app.timerState.dayId, app.timerState.activityId, nowMs);
  }

  return coord;
}

function handleStartTimer(dayId, activityId) {
  audioHaptics.unlockFromGesture();
  app.timerGuardNotice = null;
  dispatchTimerRestEvent({ type: "START_TIMER", dayId, activityId }, Date.now());
}

function handlePauseTimer() {
  const nowMs = Date.now();
  if (
    app.timerGuardNotice &&
    app.timerState.activityId === app.timerGuardNotice.activityId &&
    getElapsedMs(app.timerState, nowMs) >= 1000
  ) {
    app.timerGuardNotice = null;
  }
  dispatchTimerRestEvent({ type: "PAUSE_TIMER" }, nowMs);
}

function handleResumeTimer() {
  audioHaptics.unlockFromGesture();
  const nowMs = Date.now();
  if (
    app.timerGuardNotice &&
    app.timerState.activityId === app.timerGuardNotice.activityId &&
    getElapsedMs(app.timerState, nowMs) >= 1000
  ) {
    app.timerGuardNotice = null;
  }
  dispatchTimerRestEvent({ type: "RESUME_TIMER" }, nowMs);
}

function handleResetTimer() {
  app.timerGuardNotice = null;
  dispatchTimerRestEvent({ type: "RESET_TIMER" }, Date.now());
}

function dismissActiveInterSetRestForActivity(activityId, nowMs = Date.now()) {
  if (
    app.restState.kind !== REST_KIND.INTER_SET ||
    app.restState.activityId !== activityId
  ) {
    return;
  }
  if (
    app.restState.status === REST_STATUS.RESTING ||
    app.restState.status === REST_STATUS.PAUSED
  ) {
    app.lastCountdownCueSec = null;
    dispatchTimerRestEvent({ type: "SKIP_REST" }, nowMs);
  } else if (app.restState.status === REST_STATUS.COMPLETED) {
    app.lastCountdownCueSec = null;
    dispatchTimerRestEvent({ type: "DISMISS_REST" }, nowMs);
  }
}

function syncActiveInterSetRestLabel(activity, completedSets, effectiveTarget) {
  if (
    app.restState.kind !== REST_KIND.INTER_SET ||
    app.restState.activityId !== activity.id ||
    (app.restState.status !== REST_STATUS.RESTING &&
      app.restState.status !== REST_STATUS.PAUSED &&
      app.restState.status !== REST_STATUS.COMPLETED)
  ) {
    return;
  }
  const nextLabel = `Next: Set ${completedSets + 1} of ${effectiveTarget} · ${activity.title}`;
  if (app.restState.nextLabel !== nextLabel) {
    app.restState = Object.freeze({ ...app.restState, nextLabel });
    syncRestOverlay();
  }
}

async function handleStopSaveTimer(dayId, activityId) {
  const targetKey = getActivityKey(dayId, activityId);
  if (app.savingSessionKeys.has(targetKey)) return;
  if (app.timerState.dayId !== dayId || app.timerState.activityId !== activityId) {
    return;
  }

  const nowMs = Date.now();
  const preview = coordinateRestAndActivity(
    app.timerState,
    app.restState,
    { type: "STOP_SAVE_TIMER" },
    nowMs
  );

  if (preview.error === "MIN_DURATION_REQUIRED") {
    app.timerGuardNotice = {
      activityId,
      message: "Record at least 1 second before saving, or tap Reset.",
      shownAtMs: nowMs,
    };
    audioHaptics.vibrateWarning();
    announce(app.timerGuardNotice.message, true);
    patchActivityCardTimerOnlyInDom(dayId, activityId, nowMs);
    return;
  }

  if (!preview.savedEntry) {
    return;
  }

  const savedEntry = preview.savedEntry;
  const savedKey = getActivityKey(savedEntry.dayId, savedEntry.activityId);

  app.savingSessionKeys.add(targetKey);
  app.timerGuardNotice = null;

  // Freeze displayed stopwatch cleanly while persisting (zero data loss if network fails)
  const pausedSnapshot = pauseTimer(app.timerState, nowMs, { byRest: false });
  app.timerState = pausedSnapshot;
  saveTimerSnapshot(app.timerState);
  syncTickInterval();
  patchActivityCardTimerOnlyInDom(dayId, activityId, nowMs);
  syncMiniActiveTimer(nowMs);

  try {
    await apiClient.enqueueMutation("session-log", async (tx) => {
      const latestActState = getActivityState(savedEntry.dayId, savedEntry.activityId);
      const res = await tx.logSession({
        savedEntry,
        setsCompletedAtLog: latestActState.completedSets,
      });

      const unchangedSincePause = app.timerState === pausedSnapshot;

      if (unchangedSincePause) {
        app.timerState = preview.timerState;
      } else if (
        app.timerState.dayId === savedEntry.dayId &&
        app.timerState.activityId === savedEntry.activityId
      ) {
        // Athlete switched away and back (or resumed) during save:
        // if this run still carries the already-saved session's lineage, deduct savedEntry.durationMs
        // so the already-persisted time is never double-counted, while preserving all drafts.
        if (app.timerState.firstStartedAtIso === savedEntry.startedAt) {
          const remainingAccMs = Math.max(
            0,
            (app.timerState.accumulatedMs || 0) - savedEntry.durationMs
          );
          if (app.timerState.status === TIMER_STATUS.PAUSED && remainingAccMs === 0) {
            app.timerState = normalizeTimerState(
              { ...createTimerState(), drafts: app.timerState.drafts },
              Date.now()
            );
          } else {
            const nextStartIso =
              typeof app.timerState.startedAtMs === "number"
                ? new Date(app.timerState.startedAtMs).toISOString()
                : new Date().toISOString();
            app.timerState = normalizeTimerState(
              {
                ...app.timerState,
                accumulatedMs: remainingAccMs,
                firstStartedAtIso: nextStartIso,
              },
              Date.now()
            );
          }
        }
      } else {
        // Athlete moved on to another activity (or reset) during save:
        // keep current timer & other drafts intact and deduct/remove only the saved lineage draft.
        const savedDraft = app.timerState.drafts?.[savedKey];
        if (savedDraft && savedDraft.firstStartedAtIso === savedEntry.startedAt) {
          const nextDrafts = { ...(app.timerState.drafts || {}) };
          const residualMs = Math.max(
            0,
            (savedDraft.accumulatedMs || 0) - savedEntry.durationMs
          );
          if (residualMs <= 0) {
            delete nextDrafts[savedKey];
          } else {
            nextDrafts[savedKey] = {
              accumulatedMs: residualMs,
              firstStartedAtIso: new Date().toISOString(),
            };
          }
          app.timerState = normalizeTimerState(
            { ...app.timerState, drafts: nextDrafts },
            Date.now()
          );
        }
      }

      // Dismiss active or completed rest countdown tied strictly to the saved activity
      if (
        app.restState.activityId === savedEntry.activityId &&
        (app.restState.status === REST_STATUS.RESTING ||
          app.restState.status === REST_STATUS.PAUSED ||
          app.restState.status === REST_STATUS.COMPLETED)
      ) {
        const dismissed = coordinateRestAndActivity(
          app.timerState,
          app.restState,
          { type: "DISMISS_REST" },
          Date.now()
        );
        app.timerState = dismissed.timerState;
        app.restState = dismissed.restState;
        if (
          app.restState.status === REST_STATUS.IDLE ||
          app.restState.status === REST_STATUS.SKIPPED
        ) {
          app.isGuidedTransitionRest = false;
        }
      }

      saveTimerSnapshot(app.timerState);

      if (!app.serverState.activities[savedEntry.dayId]) {
        app.serverState.activities[savedEntry.dayId] = {};
      }
      app.serverState.activities[savedEntry.dayId][savedEntry.activityId] = res.activityState;
      app.serverState.summary = res.summary;
      app.serverState.sessionLogs = [res.entry, ...(app.serverState.sessionLogs || [])];

      syncTickInterval();
      syncRestOverlay();
      syncMiniActiveTimer();

      const cardsToPatch = new Set([savedKey]);
      if (app.timerState.dayId && app.timerState.activityId) {
        cardsToPatch.add(getActivityKey(app.timerState.dayId, app.timerState.activityId));
      }
      for (const draftKey of Object.keys(app.timerState.drafts || {})) {
        cardsToPatch.add(draftKey);
      }
      for (const combinedKey of cardsToPatch) {
        const sepIdx = combinedKey.indexOf("::");
        if (sepIdx > 0) {
          patchActivityCardTimerOnlyInDom(
            combinedKey.slice(0, sepIdx),
            combinedKey.slice(sepIdx + 2)
          );
        }
      }
      patchTodayChrome();
      showToast("Workout session saved.");
    });
  } catch (err) {
    // Do NOT overwrite app.timerState on failure:
    // - If still on the saved activity, pausedSnapshot is already active and preserved.
    // - If athlete switched to another activity, its running timer stays live while
    //   the failed activity's paused time remains safely preserved in app.timerState.drafts.
    app.offlineBannerMessage =
      err.message || "Could not save session. Your timer is paused safely — retry when online.";
    renderConnectionBanner();
  } finally {
    app.savingSessionKeys.delete(targetKey);
  }
}

function handleStartScheduledRest({
  seconds,
  kind,
  dayId,
  activityId,
  nextLabel,
  isGuidedTransition = false,
}) {
  app.lastCountdownCueSec = null;
  app.isGuidedTransitionRest = Boolean(isGuidedTransition);
  if (app.timerGuardNotice && app.timerGuardNotice.activityId === activityId) {
    app.timerGuardNotice = null;
    const staleNotice = dom.main.querySelector('[data-testid="timer-guard-notice"]');
    staleNotice?.remove();
  }
  dispatchTimerRestEvent(
    {
      type: "START_REST",
      seconds,
      kind,
      dayId,
      activityId,
      nextLabel,
    },
    Date.now()
  );
}

function dismissGuidedTransitionRestIfActive(nowMs = Date.now()) {
  if (
    !app.isGuidedTransitionRest ||
    app.restState.kind !== REST_KIND.INTER_ACTIVITY
  ) {
    return;
  }
  app.isGuidedTransitionRest = false;
  if (
    app.restState.status === REST_STATUS.RESTING ||
    app.restState.status === REST_STATUS.PAUSED
  ) {
    app.lastCountdownCueSec = null;
    dispatchTimerRestEvent({ type: "SKIP_REST" }, nowMs);
  } else if (app.restState.status === REST_STATUS.COMPLETED) {
    app.lastCountdownCueSec = null;
    dispatchTimerRestEvent({ type: "DISMISS_REST" }, nowMs);
  }
}

function handleAdjustRest(deltaMs) {
  dispatchTimerRestEvent({ type: "ADJUST_REST", deltaMs }, Date.now());
}

function handlePauseRest() {
  dispatchTimerRestEvent({ type: "PAUSE_REST" }, Date.now());
}

function handleResumeRest() {
  audioHaptics.unlockFromGesture();
  dispatchTimerRestEvent({ type: "RESUME_REST" }, Date.now());
}

function handleSkipRest() {
  app.lastCountdownCueSec = null;
  dispatchTimerRestEvent({ type: "SKIP_REST" }, Date.now());
}

function handleDismissRest() {
  app.lastCountdownCueSec = null;
  dispatchTimerRestEvent({ type: "DISMISS_REST" }, Date.now());
}

// ============================================================================
// Set Tracking & 4-Level Safety Warnings (Late-Bound Serialized Queue)
// ============================================================================

function closeModal({ restoreFocus = true, preserveSubmitting = false } = {}) {
  app.qrFetchSeq += 1;
  app.activeModal = null;
  if (!preserveSubmitting) {
    app.isSubmittingModal = false;
  }
  dom.modalRoot.replaceChildren();
  if (restoreFocus && app.lastModalTriggerEl && typeof app.lastModalTriggerEl.focus === "function") {
    try {
      app.lastModalTriggerEl.focus();
    } catch {
      // Ignore if detached
    }
  }
  app.lastModalTriggerEl = null;
}

function openOverSetDialog(dayId, activity, warning) {
  app.lastModalTriggerEl = document.activeElement;
  app.activeModal = { type: "over-set", dayId, activityId: activity.id };

  let handled = false;
  renderOverSetDialog(dom.modalRoot, {
    warning,
    activityTitle: activity.title,
    onCancel: () => {
      if (handled || app.isSubmittingModal) return;
      handled = true;
      closeModal();
    },
    onConfirm: async () => {
      if (handled || app.isSubmittingModal) return;
      handled = true;
      app.isSubmittingModal = true;
      closeModal({ restoreFocus: false, preserveSubmitting: true });

      const key = getActivityKey(dayId, activity.id);
      try {
        await apiClient.enqueueMutation(key, async (tx) => {
          const latest = getActivityState(dayId, activity.id);
          const latestEffective = resolveEffectiveTargetSets(latest, activity);
          const nextSets = Math.min(50, (latest.completedSets || 0) + 1);
          const res = await tx.patchActivity(dayId, activity.id, {
            completedSets: nextSets,
            overSetConfirmed: nextSets > latestEffective,
          });
          if (!app.serverState.activities[dayId]) {
            app.serverState.activities[dayId] = {};
          }
          app.serverState.activities[dayId][activity.id] = res.activityState;
          app.serverState.summary = res.summary;
          if (app.timerGuardNotice && app.timerGuardNotice.activityId === activity.id) {
            app.timerGuardNotice = null;
          }
          patchActivityCardInDom(dayId, activity.id);
          patchTodayChrome();

          const effectiveTarget = resolveEffectiveTargetSets(res.activityState, activity);
          if (res.activityState.completedSets >= effectiveTarget) {
            dismissActiveInterSetRestForActivity(activity.id);
          }
        });
      } catch (err) {
        app.offlineBannerMessage = err.message || "Unable to update sets.";
        renderConnectionBanner();
      } finally {
        app.isSubmittingModal = false;
      }
    },
  });
}

function openIncompleteSetsDialog(dayId, activity, nextActivity, warning) {
  app.lastModalTriggerEl = document.activeElement;
  app.activeModal = { type: "incomplete-sets", dayId, activityId: activity.id };

  let handled = false;
  renderIncompleteSetsDialog(dom.modalRoot, {
    warning,
    activityTitle: activity.title,
    onCancel: () => {
      if (handled || app.isSubmittingModal) return;
      handled = true;
      closeModal();
    },
    onConfirm: async () => {
      if (handled || app.isSubmittingModal) return;
      handled = true;
      app.isSubmittingModal = true;
      closeModal({ restoreFocus: false, preserveSubmitting: true });

      const key = getActivityKey(dayId, activity.id);
      try {
        await apiClient.enqueueMutation(key, async (tx) => {
          const res = await tx.patchActivity(dayId, activity.id, {
            completed: true,
            completedEarly: true,
          });
          if (!app.serverState.activities[dayId]) {
            app.serverState.activities[dayId] = {};
          }
          app.serverState.activities[dayId][activity.id] = res.activityState;
          app.serverState.summary = res.summary;
          patchActivityCardInDom(dayId, activity.id);
          patchTodayChrome();
          dismissActiveInterSetRestForActivity(activity.id);
          maybeTriggerGuidedPostActivityRest(dayId, activity, nextActivity);
        });
      } catch (err) {
        app.offlineBannerMessage = err.message || "Unable to mark activity complete.";
        renderConnectionBanner();
      } finally {
        app.isSubmittingModal = false;
      }
    },
  });
}

function maybeTriggerGuidedPostActivityRest(dayId, activity, nextActivity) {
  if (
    app.guidedMode.active &&
    app.serverState?.preferences?.autoStartRest !== false &&
    activity.postActivityRestSeconds > 0 &&
    nextActivity
  ) {
    handleStartScheduledRest({
      seconds: activity.postActivityRestSeconds,
      kind: REST_KIND.INTER_ACTIVITY,
      dayId,
      activityId: activity.id,
      nextLabel: `Next: ${nextActivity.title}`,
      isGuidedTransition: true,
    });
  }
}

function handleCompleteSet(dayId, activityId) {
  audioHaptics.unlockFromGesture();
  if (app.activeModal !== null) return;

  const { activity } = getActivityFromPlan(dayId, activityId);
  if (!activity) return;

  const key = getActivityKey(dayId, activityId);
  const reqSeq = app.activityErrorSeq.get(key) || 0;

  apiClient
    .enqueueMutation(key, async (tx) => {
      // Abort stale queued taps if a dialog opened or a prior request failed
      if (app.activeModal !== null) return;
      if ((app.activityErrorSeq.get(key) || 0) !== reqSeq) return;

      const latestState = getActivityState(dayId, activityId);
      const gate = checkCompleteSetAction(latestState, activity);

      if (gate.requiresConfirm) {
        audioHaptics.vibrateWarning();
        openOverSetDialog(dayId, activity, gate.warning);
        return;
      }

      const nextSets = Math.min(50, (latestState.completedSets || 0) + 1);

      const res = await tx.patchActivity(dayId, activityId, {
        completedSets: nextSets,
      });

      if (!app.serverState.activities[dayId]) {
        app.serverState.activities[dayId] = {};
      }
      app.serverState.activities[dayId][activityId] = res.activityState;
      app.serverState.summary = res.summary;

      if (app.timerGuardNotice && app.timerGuardNotice.activityId === activityId) {
        app.timerGuardNotice = null;
      }

      audioHaptics.playSetCue();
      audioHaptics.vibrateSetComplete();

      patchActivityCardInDom(dayId, activityId);
      patchTodayChrome();

      // Auto-start inter-set rest after sets 1..(effectiveTarget - 1), or dismiss stale
      // inter-set rest once target sets have been reached.
      const effectiveRestSec =
        res.activityState.restSecondsOverride !== null &&
        res.activityState.restSecondsOverride !== undefined
          ? res.activityState.restSecondsOverride
          : activity.restSeconds;
      const latestEffectiveTarget = resolveEffectiveTargetSets(res.activityState, activity);

      if (
        app.serverState.preferences?.autoStartRest !== false &&
        effectiveRestSec > 0 &&
        res.activityState.completedSets < latestEffectiveTarget
      ) {
        handleStartScheduledRest({
          seconds: effectiveRestSec,
          kind: REST_KIND.INTER_SET,
          dayId,
          activityId: activity.id,
          nextLabel: `Next: Set ${res.activityState.completedSets + 1} of ${latestEffectiveTarget} · ${activity.title}`,
        });
      } else if (res.activityState.completedSets >= latestEffectiveTarget) {
        dismissActiveInterSetRestForActivity(activity.id);
      }
    })
    .catch((err) => {
      app.activityErrorSeq.set(key, (app.activityErrorSeq.get(key) || 0) + 1);
      app.offlineBannerMessage = err.message || "Unable to log set.";
      renderConnectionBanner();
    });
}

function handleDecrementSet(dayId, activityId) {
  if (app.activeModal !== null) return;
  const { activity } = getActivityFromPlan(dayId, activityId);
  if (!activity) return;

  const key = getActivityKey(dayId, activityId);
  apiClient
    .enqueueMutation(key, async (tx) => {
      if (app.activeModal !== null) return;
      const latestState = getActivityState(dayId, activityId);
      if ((latestState.completedSets || 0) <= 0) return;

      const nextSets = Math.max(0, latestState.completedSets - 1);
      const effectiveTarget = resolveEffectiveTargetSets(latestState, activity);
      const patch = { completedSets: nextSets };
      if (nextSets <= effectiveTarget) {
        patch.overSetConfirmed = false;
      }

      const res = await tx.patchActivity(dayId, activityId, patch);
      if (!app.serverState.activities[dayId]) {
        app.serverState.activities[dayId] = {};
      }
      app.serverState.activities[dayId][activityId] = res.activityState;
      app.serverState.summary = res.summary;
      patchActivityCardInDom(dayId, activityId);
      patchTodayChrome();
      const nextEffective = resolveEffectiveTargetSets(res.activityState, activity);
      if (res.activityState.completedSets === 0) {
        dismissActiveInterSetRestForActivity(activity.id);
      } else if (res.activityState.completedSets < nextEffective) {
        syncActiveInterSetRestLabel(activity, res.activityState.completedSets, nextEffective);
      }
    })
    .catch((err) => {
      app.offlineBannerMessage = err.message || "Unable to decrement set.";
      renderConnectionBanner();
    });
}

function handleUpdateTargetSets(dayId, activityId, clampedTarget) {
  const { activity } = getActivityFromPlan(dayId, activityId);
  if (!activity) return;

  const key = getActivityKey(dayId, activityId);

  apiClient
    .enqueueMutation(key, async (tx) => {
      const latest = getActivityState(dayId, activityId);
      const latestEffective = resolveEffectiveTargetSets(latest, activity);
      if (clampedTarget === latestEffective) {
        const targetInput = dom.main.querySelector(
          `[data-testid="input-target-sets-${activityId}"]`
        );
        if (
          targetInput &&
          document.activeElement !== targetInput &&
          targetInput.value !== String(latestEffective)
        ) {
          targetInput.value = String(latestEffective);
        }
        return;
      }

      const overrideVal = clampedTarget === activity.targetSets ? null : clampedTarget;
      const patch = { targetSetsOverride: overrideVal };
      if ((latest.completedSets || 0) <= clampedTarget && latest.overSetConfirmed) {
        patch.overSetConfirmed = false;
      }
      const res = await tx.patchActivity(dayId, activityId, patch);
      if (!app.serverState.activities[dayId]) {
        app.serverState.activities[dayId] = {};
      }
      app.serverState.activities[dayId][activityId] = res.activityState;
      app.serverState.summary = res.summary;
      patchActivityCardSetsOnlyInDom(dayId, activityId);
      patchTodayChrome();

      const nextEffective = resolveEffectiveTargetSets(res.activityState, activity);
      if (res.activityState.completedSets >= nextEffective) {
        dismissActiveInterSetRestForActivity(activity.id);
      } else if (res.activityState.completedSets > 0) {
        syncActiveInterSetRestLabel(activity, res.activityState.completedSets, nextEffective);
      }
    })
    .catch((err) => {
      app.offlineBannerMessage = err.message || "Unable to update target sets.";
      renderConnectionBanner();
      patchActivityCardSetsOnlyInDom(dayId, activityId);
      const targetInput = dom.main.querySelector(
        `[data-testid="input-target-sets-${activityId}"]`
      );
      if (targetInput && document.activeElement !== targetInput) {
        const authoritativeTarget = resolveEffectiveTargetSets(
          getActivityState(dayId, activityId),
          activity
        );
        targetInput.value = String(authoritativeTarget);
      }
    });
}

function handleAdjustActivityRest(dayId, activityId, deltaSeconds) {
  const { activity } = getActivityFromPlan(dayId, activityId);
  if (!activity) return;

  const key = getActivityKey(dayId, activityId);
  apiClient
    .enqueueMutation(key, async (tx) => {
      const latest = getActivityState(dayId, activityId);
      const base =
        latest.restSecondsOverride !== null && latest.restSecondsOverride !== undefined
          ? latest.restSecondsOverride
          : activity.restSeconds;
      const nextRest = Math.max(0, Math.min(600, base + deltaSeconds));
      const overrideVal = nextRest === activity.restSeconds ? null : nextRest;

      const res = await tx.patchActivity(dayId, activityId, {
        restSecondsOverride: overrideVal,
      });
      if (!app.serverState.activities[dayId]) {
        app.serverState.activities[dayId] = {};
      }
      app.serverState.activities[dayId][activityId] = res.activityState;
      app.serverState.summary = res.summary;
      patchActivityCardSetsOnlyInDom(dayId, activityId);
    })
    .catch((err) => {
      app.offlineBannerMessage = err.message || "Unable to update rest preference.";
      renderConnectionBanner();
    });
}

function handleToggleMarkComplete(dayId, activityId) {
  if (app.activeModal !== null) return;
  const { activity, nextActivity } = getActivityFromPlan(dayId, activityId);
  if (!activity) return;

  const key = getActivityKey(dayId, activityId);

  apiClient
    .enqueueMutation(key, async (tx) => {
      if (app.activeModal !== null) return;

      const latest = getActivityState(dayId, activityId);

      if (latest.completed) {
        const res = await tx.patchActivity(dayId, activityId, { completed: false });
        if (!app.serverState.activities[dayId]) {
          app.serverState.activities[dayId] = {};
        }
        app.serverState.activities[dayId][activityId] = res.activityState;
        app.serverState.summary = res.summary;
        patchActivityCardInDom(dayId, activityId);
        patchTodayChrome();
        return;
      }

      const gate = checkMarkCompleteAction(latest, activity);
      if (gate.requiresConfirm) {
        audioHaptics.vibrateWarning();
        openIncompleteSetsDialog(dayId, activity, nextActivity, gate.warning);
        return;
      }

      const res = await tx.patchActivity(dayId, activityId, {
        completed: true,
        completedEarly: false,
      });
      if (!app.serverState.activities[dayId]) {
        app.serverState.activities[dayId] = {};
      }
      app.serverState.activities[dayId][activityId] = res.activityState;
      app.serverState.summary = res.summary;
      patchActivityCardInDom(dayId, activityId);
      patchTodayChrome();
      dismissActiveInterSetRestForActivity(activity.id);
      maybeTriggerGuidedPostActivityRest(dayId, activity, nextActivity);
    })
    .catch((err) => {
      app.offlineBannerMessage = err.message || "Unable to update activity completion.";
      renderConnectionBanner();
    });
}

// ============================================================================
// Friday Rest Day Handlers
// ============================================================================

function handleToggleChecklistItem(dayId, itemId) {
  const capturedResetEpoch = app.resetEpoch;
  apiClient
    .enqueueMutation(`rest-day::${dayId}`, async (tx) => {
      if (capturedResetEpoch !== app.resetEpoch) {
        return;
      }
      const latest = getRestDayState(dayId);
      const set = new Set(latest.checkedItemIds || []);
      if (set.has(itemId)) {
        set.delete(itemId);
      } else {
        set.add(itemId);
      }
      const res = await tx.updateRestDay(dayId, {
        checkedItemIds: Array.from(set),
      });
      if (capturedResetEpoch !== app.resetEpoch) {
        return;
      }
      app.serverState.restDays[dayId] = res.restDayState;
      app.serverState.summary = res.summary;
      patchTodayChrome();
    })
    .catch((err) => {
      if (capturedResetEpoch !== app.resetEpoch) {
        return;
      }
      app.offlineBannerMessage = err.message || "Unable to save rest checklist.";
      renderConnectionBanner();
    });
}

function handleSelectFeeling(dayId, feeling) {
  const capturedResetEpoch = app.resetEpoch;
  apiClient
    .enqueueMutation(`rest-day::${dayId}`, async (tx) => {
      if (capturedResetEpoch !== app.resetEpoch) {
        return;
      }
      const res = await tx.updateRestDay(dayId, { feeling });
      if (capturedResetEpoch !== app.resetEpoch) {
        return;
      }
      app.serverState.restDays[dayId] = res.restDayState;
      app.serverState.summary = res.summary;
      patchTodayChrome();
    })
    .catch((err) => {
      if (capturedResetEpoch !== app.resetEpoch) {
        return;
      }
      app.offlineBannerMessage = err.message || "Unable to save readiness feeling.";
      renderConnectionBanner();
    });
}

function getMountedRestNotesEl(dayId) {
  if (app.activeTab !== "today" || app.selectedDayId !== dayId) {
    return null;
  }
  return dom.main.querySelector('[data-testid="rest-day-notes"]');
}

function handleUpdateRestNotes(dayId, notes) {
  const capturedResetEpoch = app.resetEpoch;
  app.restNotesPendingByDay.set(dayId, (app.restNotesPendingByDay.get(dayId) || 0) + 1);
  apiClient
    .enqueueMutation(`rest-day::${dayId}`, async (tx) => {
      try {
        if (capturedResetEpoch !== app.resetEpoch) {
          return;
        }
        const latest = getRestDayState(dayId);
        if ((latest.notes || "") !== notes) {
          const res = await tx.updateRestDay(dayId, { notes });
          if (capturedResetEpoch !== app.resetEpoch) {
            return;
          }
          app.serverState.restDays[dayId] = res.restDayState;
          app.serverState.summary = res.summary;
        }
      } finally {
        if (capturedResetEpoch === app.resetEpoch) {
          const remaining = Math.max(0, (app.restNotesPendingByDay.get(dayId) || 1) - 1);
          if (remaining === 0) {
            app.restNotesPendingByDay.delete(dayId);
          } else {
            app.restNotesPendingByDay.set(dayId, remaining);
          }
        }
      }
      if (capturedResetEpoch !== app.resetEpoch) {
        return;
      }
      if ((app.restNotesPendingByDay.get(dayId) || 0) === 0) {
        const notesEl = getMountedRestNotesEl(dayId);
        if (notesEl) {
          delete notesEl.dataset.notesFlushing;
          if (notesEl.value === (app.serverState.restDays[dayId]?.notes || "")) {
            delete notesEl.dataset.notesDirty;
          }
        }
        patchTodayChrome();
      }
    })
    .catch((err) => {
      if (capturedResetEpoch !== app.resetEpoch) {
        return;
      }
      const notesEl = getMountedRestNotesEl(dayId);
      if (notesEl) {
        if ((app.restNotesPendingByDay.get(dayId) || 0) === 0) {
          delete notesEl.dataset.notesFlushing;
        }
        notesEl.dataset.notesDirty = "true";
      }
      app.offlineBannerMessage = err.message || "Unable to save rest notes.";
      renderConnectionBanner();
    });
}

function handleToggleRestDayComplete(dayId, currentNotesValue) {
  const capturedResetEpoch = app.resetEpoch;
  app.restNotesPendingByDay.set(dayId, (app.restNotesPendingByDay.get(dayId) || 0) + 1);
  apiClient
    .enqueueMutation(`rest-day::${dayId}`, async (tx) => {
      let nextCompleted = false;
      try {
        if (capturedResetEpoch !== app.resetEpoch) {
          return;
        }
        const latest = getRestDayState(dayId);
        nextCompleted = !latest.completed;
        const res = await tx.updateRestDay(dayId, {
          checkedItemIds: latest.checkedItemIds || [],
          feeling: latest.feeling ?? null,
          notes: typeof currentNotesValue === "string" ? currentNotesValue : latest.notes || "",
          completed: nextCompleted,
        });
        if (capturedResetEpoch !== app.resetEpoch) {
          return;
        }
        app.serverState.restDays[dayId] = res.restDayState;
        app.serverState.summary = res.summary;
      } finally {
        if (capturedResetEpoch === app.resetEpoch) {
          const remaining = Math.max(0, (app.restNotesPendingByDay.get(dayId) || 1) - 1);
          if (remaining === 0) {
            app.restNotesPendingByDay.delete(dayId);
          } else {
            app.restNotesPendingByDay.set(dayId, remaining);
          }
        }
      }
      if (capturedResetEpoch !== app.resetEpoch) {
        return;
      }
      if ((app.restNotesPendingByDay.get(dayId) || 0) === 0) {
        const notesEl = getMountedRestNotesEl(dayId);
        if (notesEl) {
          delete notesEl.dataset.notesFlushing;
          if (notesEl.value === (app.serverState.restDays[dayId]?.notes || "")) {
            delete notesEl.dataset.notesDirty;
          }
        }
      }
      patchTodayChrome();
      if (nextCompleted) {
        showToast("Rest Day logged — great tendon & glycogen recovery!");
      }
    })
    .catch((err) => {
      if (capturedResetEpoch !== app.resetEpoch) {
        return;
      }
      const notesEl = getMountedRestNotesEl(dayId);
      if (notesEl) {
        if ((app.restNotesPendingByDay.get(dayId) || 0) === 0) {
          delete notesEl.dataset.notesFlushing;
        }
        notesEl.dataset.notesDirty = "true";
      }
      app.offlineBannerMessage = err.message || "Unable to log rest day.";
      renderConnectionBanner();
    });
}

// ============================================================================
// Week Plan Swap, Progress History, Preferences & QR Modal Handlers
// ============================================================================

async function handleSelectSwapDay(dayId) {
  if (!app.swapUi.swapMode || app.isSwapping) return;

  if (!app.swapUi.selectedDayIdA) {
    app.swapUi.selectedDayIdA = dayId;
    app.swapUi.pendingUnsafeSwap = null;
    mountCurrentView();
    return;
  }

  if (app.swapUi.selectedDayIdA === dayId) {
    app.swapUi.selectedDayIdA = null;
    app.swapUi.pendingUnsafeSwap = null;
    mountCurrentView();
    return;
  }

  const dayIdA = app.swapUi.selectedDayIdA;
  const dayIdB = dayId;

  app.isSwapping = true;
  try {
    const res = await apiClient.swapSchedule({ dayIdA, dayIdB, confirmed: false });
    if (res.requiresConfirmation && !res.swapped) {
      if (app.guidedMode.active || app.activeTab !== "plan" || !app.swapUi.swapMode) {
        return;
      }
      app.swapUi.pendingUnsafeSwap = {
        dayIdA,
        dayIdB,
        spacingWarning: res.spacingWarning,
      };
      audioHaptics.vibrateWarning();
      mountCurrentView();
      const warnEl = dom.main.querySelector('[data-testid="swap-spacing-warning"]');
      warnEl?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      return;
    }

    if (res.swapped) {
      app.plan.days = res.days;
      app.serverState.dayOrder = res.dayOrder;
      app.swapUi = { swapMode: false, selectedDayIdA: null, pendingUnsafeSwap: null };
      mountCurrentView();
      showToast("Weekly training days swapped.");
    }
  } catch (err) {
    app.offlineBannerMessage = err.message || "Unable to swap training days.";
    renderConnectionBanner();
  } finally {
    app.isSwapping = false;
  }
}

async function handleConfirmUnsafeSwap(dayIdA, dayIdB) {
  if (app.isSwapping) return;
  app.isSwapping = true;
  try {
    const res = await apiClient.swapSchedule({ dayIdA, dayIdB, confirmed: true });
    if (res.swapped) {
      app.plan.days = res.days;
      app.serverState.dayOrder = res.dayOrder;
      app.swapUi = { swapMode: false, selectedDayIdA: null, pendingUnsafeSwap: null };
      mountCurrentView();
      showToast("Days swapped — remember to monitor leg freshness.");
    }
  } catch (err) {
    app.offlineBannerMessage = err.message || "Unable to confirm day swap.";
    renderConnectionBanner();
  } finally {
    app.isSwapping = false;
  }
}

async function handleDeleteSessionLog(logId) {
  if (!logId || app.deletingLogIds.has(logId)) return;
  app.deletingLogIds.add(logId);

  try {
    await apiClient.enqueueMutation("session-log", async (tx) => {
      const stillExists = (app.serverState?.sessionLogs || []).some(
        (entry) => entry.id === logId
      );
      if (!stillExists) {
        return;
      }
      const res = await tx.deleteSessionLog(logId);
      if (!res) return;

      const logs = app.serverState.sessionLogs || [];
      const removed = logs.find((entry) => entry.id === logId) || null;
      app.serverState.sessionLogs = logs.filter((entry) => entry.id !== logId);

      // Reconcile affected activity's recordedSeconds locally after DELETE 200
      if (removed && app.serverState.activities?.[removed.dayId]?.[removed.activityId]) {
        const recomputed = app.serverState.sessionLogs
          .filter(
            (entry) =>
              entry.dayId === removed.dayId && entry.activityId === removed.activityId
          )
          .reduce((acc, entry) => acc + (Number(entry.durationSeconds) || 0), 0);
        app.serverState.activities[removed.dayId][removed.activityId].recordedSeconds =
          recomputed;
      }

      app.serverState.summary = res.summary;
      mountCurrentView();
      showToast("Session log removed.");
    });
  } catch (err) {
    app.offlineBannerMessage = err.message || "Unable to delete session log.";
    renderConnectionBanner();
  } finally {
    app.deletingLogIds.delete(logId);
  }
}

function handleRequestResetWeek() {
  if (app.activeModal !== null || app.isSubmittingModal) return;
  app.lastModalTriggerEl = document.activeElement;
  app.activeModal = { type: "reset-week" };

  let handled = false;
  renderResetWeekDialog(dom.modalRoot, {
    onCancel: () => {
      if (handled || app.isSubmittingModal) return;
      handled = true;
      closeModal();
    },
    onConfirm: async () => {
      if (handled || app.isSubmittingModal) return;
      handled = true;
      app.isSubmittingModal = true;
      closeModal({ restoreFocus: false, preserveSubmitting: true });

      try {
        const res = await apiClient.resetProgress({ scope: "all" });
        app.resetEpoch += 1;
        app.serverState = res.state;
        app.confirmedSoundEnabled = res.state.preferences?.soundEnabled !== false;
        audioHaptics.setPreferences(res.state.preferences || {});
        app.plan.days = applyDayOrder(WEEKLY_PLAN, res.state.dayOrder);
        app.timerState = createTimerState();
        app.restState = createRestState();
        app.isGuidedTransitionRest = false;
        app.timerGuardNotice = null;
        app.lastCountdownCueSec = null;
        app.videoUiByActivity.clear();
        app.libraryVideoUiBySlug.clear();
        app.restNotesPendingByDay.clear();
        app.swapUi = { swapMode: false, selectedDayIdA: null, pendingUnsafeSwap: null };
        clearTimerSnapshot();
        clearSelectedDay();

        syncHeaderSoundButton();
        syncTickInterval();
        syncRestOverlay();
        syncMiniActiveTimer();
        mountCurrentView();
        showToast("Training week reset.");
      } catch (err) {
        app.offlineBannerMessage = err.message || "Unable to reset week progress.";
        renderConnectionBanner();
      } finally {
        app.isSubmittingModal = false;
      }
    },
  });
}

async function handleToggleSound() {
  if (!app.serverState) return;
  const seq = ++app.soundToggleSeq;
  const nextEnabled = !audioHaptics.isSoundEnabled();
  if (nextEnabled) {
    audioHaptics.unlockFromGesture();
  }
  audioHaptics.setPreferences({ soundEnabled: nextEnabled });
  if (app.serverState?.preferences) {
    app.serverState.preferences.soundEnabled = nextEnabled;
  }
  syncHeaderSoundButton();

  try {
    const res = await apiClient.patchPreferences({ soundEnabled: nextEnabled });
    const serverEnabled = res.preferences?.soundEnabled !== false;
    app.confirmedSoundEnabled = serverEnabled;
    if (app.serverState) {
      app.serverState.preferences = {
        ...(res.preferences || {}),
        soundEnabled:
          seq === app.soundToggleSeq ? serverEnabled : audioHaptics.isSoundEnabled(),
      };
    }
    if (seq === app.soundToggleSeq) {
      audioHaptics.setPreferences({ ...(res.preferences || {}), soundEnabled: serverEnabled });
      syncHeaderSoundButton();
      syncRestOverlay();
    }
  } catch {
    if (seq === app.soundToggleSeq) {
      audioHaptics.setPreferences({ soundEnabled: app.confirmedSoundEnabled });
      if (app.serverState?.preferences) {
        app.serverState.preferences.soundEnabled = app.confirmedSoundEnabled;
      }
      syncHeaderSoundButton();
      syncRestOverlay();
    }
  }
}

function handleDefaultPlaybackRateChange(rate) {
  if (![0.5, 0.75, 1, 1.25].includes(rate)) return;
  if (app.serverState?.preferences) {
    app.serverState.preferences.defaultPlaybackRate = rate;
  }
  apiClient.patchPreferences({ defaultPlaybackRate: rate }).catch(() => {});
}

async function handleOpenPhoneQrModal() {
  if (app.activeModal !== null || app.isSubmittingModal) return;
  app.lastModalTriggerEl = dom.btnPhoneQr;
  app.activeModal = { type: "phone-qr" };

  if (app.networkInfoCache) {
    renderPhoneQrModal(dom.modalRoot, {
      networkInfo: app.networkInfoCache,
      onRetry: fetchAndRenderNetworkInfo,
      onClose: () => closeModal(),
    });
    return;
  }

  await fetchAndRenderNetworkInfo();
}

async function fetchAndRenderNetworkInfo() {
  const seq = ++app.qrFetchSeq;
  renderPhoneQrModal(dom.modalRoot, {
    loading: true,
    onRetry: fetchAndRenderNetworkInfo,
    onClose: () => closeModal(),
  });

  try {
    const info = await apiClient.getNetworkInfo();
    app.networkInfoCache = info;
    if (seq === app.qrFetchSeq && app.activeModal?.type === "phone-qr") {
      renderPhoneQrModal(dom.modalRoot, {
        networkInfo: info,
        onRetry: fetchAndRenderNetworkInfo,
        onClose: () => closeModal(),
      });
    }
  } catch (err) {
    if (seq === app.qrFetchSeq && app.activeModal?.type === "phone-qr") {
      renderPhoneQrModal(dom.modalRoot, {
        error: err.message || "Could not load local Wi-Fi network info.",
        onRetry: fetchAndRenderNetworkInfo,
        onClose: () => closeModal(),
      });
    }
  }
}

// ============================================================================
// Navigation & Exclusive #app-main Mounting (Tier 3 Structural Mount)
// ============================================================================

function handleSelectDay(dayId) {
  if (!getDayFromPlan(dayId)) return;
  const wasGuided = app.guidedMode.active;
  app.selectedDayId = dayId;
  saveSelectedDay(dayId);
  app.guidedMode.active = false;
  if (wasGuided) {
    dismissGuidedTransitionRestIfActive();
  }
  app.activeTab = "today";
  mountCurrentView();
}

function handleStartGuided(dayId) {
  audioHaptics.unlockFromGesture();
  const day = getDayFromPlan(dayId);
  if (!day || !day.activities?.length) return;

  // Start on first incomplete activity (or 0 if all done)
  const dayActs = app.serverState.activities?.[day.id] || {};
  const firstPendingIdx = day.activities.findIndex((a) => !dayActs[a.id]?.completed);

  app.selectedDayId = day.id;
  saveSelectedDay(day.id);
  app.guidedMode = {
    active: true,
    dayId: day.id,
    activityIndex: firstPendingIdx >= 0 ? firstPendingIdx : 0,
  };
  mountCurrentView();
  window.scrollTo({ top: 0, behavior: "auto" });
}

function handleExitGuided() {
  const wasGuided = app.guidedMode.active;
  app.guidedMode.active = false;
  if (wasGuided) {
    dismissGuidedTransitionRestIfActive();
  }
  mountCurrentView();
}

function handleGuidedStep(nextIndex) {
  const day = getDayFromPlan(app.guidedMode.dayId);
  if (!day) return;
  const bounded = Math.max(0, Math.min(day.activities.length - 1, nextIndex));
  app.guidedMode.activityIndex = bounded;
  mountCurrentView();
  window.scrollTo({ top: 0, behavior: "auto" });
}

function handleSwitchTab(tabId) {
  if (!app.plan || !app.serverState) return;
  if (!VALID_TABS.has(tabId)) return;
  const wasGuided = app.guidedMode.active;
  app.guidedMode.active = false;
  if (wasGuided) {
    dismissGuidedTransitionRestIfActive();
  }
  app.activeTab = tabId;
  if (tabId !== "plan") {
    app.swapUi = { swapMode: false, selectedDayIdA: null, pendingUnsafeSwap: null };
  }
  mountCurrentView();
  window.scrollTo({ top: 0, behavior: "auto" });
}

function handleJumpToActiveTimer() {
  if (app.timerState.status === TIMER_STATUS.IDLE) return;
  const { dayId, activityId } = app.timerState;
  const wasGuided = app.guidedMode.active;
  app.selectedDayId = dayId;
  saveSelectedDay(dayId);
  app.guidedMode.active = false;
  if (wasGuided) {
    dismissGuidedTransitionRestIfActive();
  }
  app.activeTab = "today";
  mountCurrentView();

  const cardEl = dom.main.querySelector(`[data-testid="activity-card-${activityId}"]`);
  cardEl?.scrollIntoView?.({ behavior: "smooth", block: "center" });
}

function handleJumpToScheduledActivity(dayId, activityId) {
  const wasGuided = app.guidedMode.active;
  app.selectedDayId = dayId;
  saveSelectedDay(dayId);
  app.guidedMode.active = false;
  if (wasGuided) {
    dismissGuidedTransitionRestIfActive();
  }
  app.activeTab = "today";
  mountCurrentView();

  const cardEl = dom.main.querySelector(`[data-testid="activity-card-${activityId}"]`);
  cardEl?.scrollIntoView?.({ behavior: "smooth", block: "center" });
}

const activityCardActions = {
  onStartTimer: handleStartTimer,
  onPauseTimer: handlePauseTimer,
  onResumeTimer: handleResumeTimer,
  onStopSaveTimer: handleStopSaveTimer,
  onResetTimer: handleResetTimer,
  onCompleteSet: handleCompleteSet,
  onDecrementSet: handleDecrementSet,
  onUpdateTargetSets: handleUpdateTargetSets,
  onAdjustActivityRest: handleAdjustActivityRest,
  onToggleMarkComplete: handleToggleMarkComplete,
  onStartPostActivityRest(dayId, activity, nextActivity) {
    audioHaptics.unlockFromGesture();
    handleStartScheduledRest({
      seconds: activity.postActivityRestSeconds,
      kind: REST_KIND.INTER_ACTIVITY,
      dayId,
      activityId: activity.id,
      nextLabel: `Next: ${nextActivity.title}`,
    });
  },
  onVideoUiChange(activityId, state) {
    app.videoUiByActivity.set(activityId, state);
  },
  onDefaultPlaybackRateChange: handleDefaultPlaybackRateChange,
};

function mountCurrentView() {
  if (!app.plan || !app.serverState) return;
  syncNavHighlight();
  const nowMs = Date.now();
  const defaultRate = app.serverState.preferences?.defaultPlaybackRate ?? 1;

  // 1. Exclusive Guided Focus Mode (UNMOUNTS Today view, week-strip & weekly-progress-summary!)
  if (app.guidedMode.active) {
    const day = getDayFromPlan(app.guidedMode.dayId) || app.plan.days[0];
    const safeIdx = Math.max(
      0,
      Math.min(day.activities.length - 1, app.guidedMode.activityIndex)
    );
    app.guidedMode.activityIndex = safeIdx;
    const activity = day.activities[safeIdx];
    const nextActivity = day.activities[safeIdx + 1] || null;

    const cardEl = createActivityCardElement({
      day,
      activity,
      activityIndex: safeIdx,
      totalActivities: day.activities.length,
      nextActivity,
      activityState: getActivityState(day.id, activity.id),
      timerState: app.timerState,
      restState: app.restState,
      timerGuardNotice: app.timerGuardNotice,
      defaultPlaybackRate: defaultRate,
      videoUiState: app.videoUiByActivity.get(activity.id) || null,
      isGuidedMode: true,
      nowMs,
      actions: activityCardActions,
    });

    const guidedEl = createGuidedPlayerElement({
      day,
      activityIndex: safeIdx,
      activityCardEl: cardEl,
      serverState: app.serverState,
      actions: {
        onExitGuided: handleExitGuided,
        onGuidedStep: handleGuidedStep,
      },
    });

    dom.main.replaceChildren(guidedEl);
    syncMiniActiveTimer(nowMs);
    return;
  }

  // 2. Today View
  if (app.activeTab === "today") {
    const day = getDayFromPlan(app.selectedDayId) || app.plan.days[0];
    app.selectedDayId = day.id;

    const stack = document.createElement("div");
    stack.className = "screen-stack";

    const stripEl = createWeekStripElement({
      days: app.plan.days,
      selectedDayId: day.id,
      serverState: app.serverState,
      onSelectDay: handleSelectDay,
    });

    const summaryEl = createWeeklySummaryElement(app.serverState.summary, {
      variant: "compact",
    });

    stack.append(stripEl, summaryEl);

    if (day.isRestDay) {
      const optActivity = day.activities?.[0] || null;
      const optCardEl = optActivity
        ? createActivityCardElement({
            day,
            activity: optActivity,
            activityIndex: 0,
            totalActivities: 1,
            nextActivity: null,
            activityState: getActivityState(day.id, optActivity.id),
            timerState: app.timerState,
            restState: app.restState,
            timerGuardNotice: app.timerGuardNotice,
            defaultPlaybackRate: defaultRate,
            videoUiState: app.videoUiByActivity.get(optActivity.id) || null,
            isGuidedMode: false,
            nowMs,
            actions: activityCardActions,
          })
        : null;

      const restDayEl = createRestDayView({
        day,
        restDayState: getRestDayState(day.id),
        optionalActivityCardEl: optCardEl,
        actions: {
          onToggleChecklistItem: handleToggleChecklistItem,
          onSelectFeeling: handleSelectFeeling,
          onUpdateNotes: handleUpdateRestNotes,
          onToggleRestDayComplete: handleToggleRestDayComplete,
          onStartGuided: handleStartGuided,
        },
      });
      stack.append(restDayEl);
    } else {
      const heroEl = createTodayHeroElement({
        day,
        serverState: app.serverState,
        onStartGuided: handleStartGuided,
      });

      const listEl = document.createElement("div");
      listEl.className = "activity-list";

      day.activities.forEach((activity, idx) => {
        const cardEl = createActivityCardElement({
          day,
          activity,
          activityIndex: idx,
          totalActivities: day.activities.length,
          nextActivity: day.activities[idx + 1] || null,
          activityState: getActivityState(day.id, activity.id),
          timerState: app.timerState,
          restState: app.restState,
          timerGuardNotice: app.timerGuardNotice,
          defaultPlaybackRate: defaultRate,
          videoUiState: app.videoUiByActivity.get(activity.id) || null,
          isGuidedMode: false,
          nowMs,
          actions: activityCardActions,
        });
        listEl.append(cardEl);
      });

      stack.append(heroEl, listEl);
    }

    dom.main.replaceChildren(stack);
    syncMiniActiveTimer(nowMs);
    return;
  }

  // 3. Week Plan View
  if (app.activeTab === "plan") {
    const planEl = createWeekPlanView({
      days: app.plan.days,
      profile: app.plan.profile,
      serverState: app.serverState,
      swapUiState: app.swapUi,
      actions: {
        onToggleSwapMode() {
          if (app.isSwapping) return;
          app.swapUi = {
            swapMode: !app.swapUi.swapMode,
            selectedDayIdA: null,
            pendingUnsafeSwap: null,
          };
          mountCurrentView();
        },
        onSelectSwapDay: handleSelectSwapDay,
        onCancelUnsafeSwap() {
          if (app.isSwapping) return;
          app.swapUi.pendingUnsafeSwap = null;
          app.swapUi.selectedDayIdA = null;
          mountCurrentView();
        },
        onConfirmUnsafeSwap: handleConfirmUnsafeSwap,
        onOpenDay(dayId) {
          handleSelectDay(dayId);
        },
      },
    });
    dom.main.replaceChildren(planEl);
    syncMiniActiveTimer(nowMs);
    return;
  }

  // 4. Exercise Library View
  if (app.activeTab === "library") {
    const libraryEl = createLibraryView({
      exerciseLibrary: app.plan.exerciseLibrary,
      days: app.plan.days,
      libraryUiState: app.libraryUi,
      defaultPlaybackRate: defaultRate,
      libraryVideoUiBySlug: app.libraryVideoUiBySlug,
      actions: {
        onUpdateLibraryState(nextState) {
          app.libraryUi = nextState;
        },
        onLibraryVideoUiChange(slug, state) {
          app.libraryVideoUiBySlug.set(slug, state);
        },
        onJumpToActivity: handleJumpToScheduledActivity,
      },
    });
    dom.main.replaceChildren(libraryEl);
    syncMiniActiveTimer(nowMs);
    return;
  }

  // 5. Progress & Session History View
  if (app.activeTab === "history") {
    const progressEl = createProgressView({
      serverState: app.serverState,
      days: app.plan.days,
      isStandalone: apiClient.isStandaloneMode(),
      actions: {
        onDeleteSessionLog: handleDeleteSessionLog,
        onRequestResetWeek: handleRequestResetWeek,
        onExportBackup: handleExportBackup,
        onImportBackup: handleImportBackup,
      },
    });
    dom.main.replaceChildren(progressEl);
    syncMiniActiveTimer(nowMs);
  }
}

function handleExportBackup() {
  try {
    const jsonText = apiClient.exportBackup(app.serverState);
    const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 10);
    const a = document.createElement("a");
    a.href = url;
    a.download = `stride56-backup-${stamp}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Workout progress backup downloaded.");
  } catch {
    showToast("Could not export backup file.");
  }
}

async function handleImportBackup(file) {
  if (!file) return;
  try {
    const rawText = await file.text();
    const { plan, state } = await apiClient.importBackup(rawText);
    app.plan = plan;
    app.serverState = state;
    app.confirmedSoundEnabled = state.preferences?.soundEnabled !== false;
    audioHaptics.setPreferences(state.preferences || {});
    syncHeaderSoundButton();
    mountCurrentView();
    showToast("Workout progress restored from backup.");
  } catch (err) {
    showToast(err?.message || "Invalid Stride56 backup file.");
  }
}

// ============================================================================
// Shell Wiring, Guarded Service Worker & Bootstrap
// ============================================================================

let shellInitialized = false;
let isBooting = false;

function registerServiceWorkerSafely() {
  try {
    if ("serviceWorker" in navigator && window.isSecureContext) {
      if (document.readyState === "complete") {
        navigator.serviceWorker.register("./sw.js").catch(() => {});
      } else {
        window.addEventListener(
          "load",
          () => {
            navigator.serviceWorker.register("./sw.js").catch(() => {});
          },
          { once: true }
        );
      }
    }
  } catch {
    // Plain-HTTP LAN or restricted environment — intentionally skip SW registration
  }
}

function resolveInitialDayId(planDays, timerState) {
  const savedDay = loadSelectedDay();
  if (savedDay && planDays.some((d) => d.id === savedDay)) {
    return savedDay;
  }
  if (
    timerState &&
    timerState.status !== TIMER_STATUS.IDLE &&
    planDays.some((d) => d.id === timerState.dayId)
  ) {
    return timerState.dayId;
  }
  const monZeroIdx = (new Date().getDay() + 6) % 7;
  return planDays[monZeroIdx]?.id || planDays[0]?.id || "mon";
}

function wireGlobalListeners() {
  dom.btnSoundToggle?.addEventListener("click", () => handleToggleSound());
  dom.btnPhoneQr?.addEventListener("click", () => handleOpenPhoneQrModal());

  for (const btn of dom.navButtons) {
    btn.addEventListener("click", () => handleSwitchTab(btn.dataset.tab));
  }

  document.addEventListener("keydown", (evt) => {
    if (app.activeModal === null) return;

    if (evt.key === "Escape") {
      if (app.isSubmittingModal) return;
      evt.preventDefault();
      closeModal();
      return;
    }

    if (evt.key === "Tab") {
      const focusable = Array.from(
        dom.modalRoot.querySelectorAll(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => {
        if (el.hidden || el.closest("[hidden]")) return false;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return false;
        return el.offsetParent !== null || style.position === "fixed";
      });

      evt.preventDefault();
      if (focusable.length === 0) return;

      const currentIdx = focusable.indexOf(document.activeElement);
      let nextIdx;
      if (currentIdx === -1) {
        nextIdx = evt.shiftKey ? focusable.length - 1 : 0;
      } else if (evt.shiftKey) {
        nextIdx = (currentIdx - 1 + focusable.length) % focusable.length;
      } else {
        nextIdx = (currentIdx + 1) % focusable.length;
      }
      focusable[nextIdx].focus();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (!app.timerHydrated) return;
    if (document.visibilityState === "visible") {
      onTick(Date.now());
      syncTickInterval();
    } else {
      audioHaptics.syncWakeLock(false);
    }
  });
}

function initShellOnce() {
  if (shellInitialized) return;
  shellInitialized = true;
  registerServiceWorkerSafely();
  wireGlobalListeners();
}

async function boot() {
  initShellOnce();
  if (isBooting) return;
  isBooting = true;

  try {
    const { plan, state } = await apiClient.bootstrap();
    app.plan = plan;
    app.serverState = state;
    app.confirmedSoundEnabled = state.preferences?.soundEnabled !== false;
    app.offlineBannerMessage = null;
    renderConnectionBanner();
    const bootNowMs = Date.now();
    app.timerState = loadTimerSnapshot(bootNowMs);
    if (
      app.restState.status === REST_STATUS.IDLE &&
      app.timerState.status === TIMER_STATUS.PAUSED &&
      app.timerState.pausedByRest === true
    ) {
      app.timerState = pauseTimer(app.timerState, bootNowMs, { byRest: false });
      saveTimerSnapshot(app.timerState);
    }
    app.timerHydrated = true;
    app.selectedDayId = resolveInitialDayId(plan.days, app.timerState);

    audioHaptics.setPreferences(state.preferences || {});
    syncHeaderSoundButton();
    syncRestOverlay();
    syncMiniActiveTimer();
    syncTickInterval();
    mountCurrentView();
  } catch (err) {
    const errCard = document.createElement("section");
    errCard.className = "card screen-stack";
    errCard.setAttribute("role", "alert");
    const h2 = document.createElement("h2");
    h2.className = "activity-card__title";
    h2.textContent = "Unable to Connect to Stride56 Server";
    const p = document.createElement("p");
    p.textContent =
      err.message || "Ensure your phone is on the same Wi-Fi network as the Stride56 server.";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn btn--primary btn--lg btn--full";
    retry.textContent = "Retry Loading Dashboard";
    retry.addEventListener("click", () => {
      retry.disabled = true;
      boot();
    });
    errCard.append(h2, p, retry);
    dom.main.replaceChildren(errCard);
  } finally {
    isBooting = false;
  }
}

boot();
