import {
  formatDuration,
  getActivityElapsedMs,
  getActivityKey,
  TIMER_STATUS,
} from "../domain/timer.js";
import { REST_STATUS } from "../domain/rest-timer.js";
import {
  evaluateSetWarnings,
  resolveEffectiveTargetSets,
  validateTargetSetsOverride,
  WARNING_CODES,
} from "../domain/set-warnings.js";
import { resolveAssetUrl } from "../services/local-store.js";

const VALID_SPEEDS = [0.5, 0.75, 1];
const ACCEPTED_PLAYBACK_RATES = [0.5, 0.75, 1, 1.25];

const CATEGORY_LABELS = {
  running: "Running",
  strength: "Strength",
  core: "Core",
  balance: "Balance",
  yoga: "Yoga",
  warmup: "Warm-Up",
  cooldown: "Cool-Down",
  rest: "Rest & Recovery",
};

function formatCategoryLabel(category) {
  return CATEGORY_LABELS[category] || category || "Training";
}

function getCardTimerInfo(dayId, activityId, timerState, restState, nowMs) {
  const isActive =
    timerState &&
    timerState.status !== TIMER_STATUS.IDLE &&
    timerState.dayId === dayId &&
    timerState.activityId === activityId;
  const elapsedMs = getActivityElapsedMs(timerState, dayId, activityId, nowMs);
  const key = getActivityKey(dayId, activityId);
  const hasDraft = !isActive && Boolean(timerState?.drafts?.[key]?.accumulatedMs > 0);
  const restActive = Boolean(
    restState &&
      (restState.status === REST_STATUS.RESTING || restState.status === REST_STATUS.PAUSED)
  );

  let statusCode = "IDLE";
  let statusText = "Ready";
  if (isActive && timerState.status === TIMER_STATUS.RUNNING) {
    statusCode = "RUNNING";
    statusText = "Recording";
  } else if (isActive && timerState.status === TIMER_STATUS.PAUSED) {
    statusCode = "PAUSED";
    statusText = timerState.pausedByRest && restActive ? "Paused (Rest)" : "Paused";
  } else if (hasDraft) {
    statusCode = "DRAFT";
    statusText = "Paused (Draft)";
  }

  return { isActive, hasDraft, elapsedMs, statusCode, statusText };
}

function buildWarningBannerElement(warning, activityId) {
  const banner = document.createElement("div");
  let variant = "info";
  let testId = null;
  let role = "note";

  switch (warning.code) {
    case WARNING_CODES.MAX_SAFE_EXCEEDED:
      variant = "danger";
      testId = `banner-max-safe-${activityId}`;
      role = "alert";
      break;
    case WARNING_CODES.OVER_SET_ACTIVE:
      variant = "danger";
      testId = `banner-over-set-${activityId}`;
      role = "alert";
      break;
    case WARNING_CODES.TARGET_ABOVE_SAFE:
      variant = "warning";
      testId = `warning-target-cap-${activityId}`;
      role = "alert";
      break;
    case WARNING_CODES.FINAL_SET:
      variant = "caution";
      testId = `banner-final-set-${activityId}`;
      role = "alert";
      break;
    case WARNING_CODES.TARGET_REACHED:
      variant = "success";
      testId = `banner-target-reached-${activityId}`;
      role = "alert";
      break;
    default:
      variant = "info";
      role = "note";
      break;
  }

  banner.className = `warning-banner warning-banner--${variant}`;
  banner.setAttribute("role", role);
  banner.dataset.warningCode = warning.code;
  if (testId) {
    banner.setAttribute("data-testid", testId);
  }

  const title = document.createElement("strong");
  title.className = "warning-banner__title";
  title.textContent = warning.title;

  const message = document.createElement("p");
  message.textContent = warning.message;

  banner.append(title, message);

  if (warning.rationale) {
    const rationale = document.createElement("p");
    rationale.className = "warning-banner__rationale";
    rationale.textContent = warning.rationale;
    banner.append(rationale);
  }

  return banner;
}

function buildVideoBlock({ activity, defaultPlaybackRate, videoUiState, actions }) {
  const block = document.createElement("div");
  block.className = "video-block";
  block.setAttribute("data-slot", "video");

  const initialRate = ACCEPTED_PLAYBACK_RATES.includes(videoUiState?.playbackRate)
    ? videoUiState.playbackRate
    : ACCEPTED_PLAYBACK_RATES.includes(defaultPlaybackRate)
    ? defaultPlaybackRate
    : 1;
  let currentRate = initialRate;
  let loopEnabled = videoUiState?.loop !== false;

  const stage = document.createElement("div");
  stage.className = "video-stage";

  const video = document.createElement("video");
  video.setAttribute("data-testid", `video-player-${activity.id}`);
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "");
  video.setAttribute("controls", "");
  video.setAttribute("preload", "metadata");
  video.setAttribute("muted", "");
  if (loopEnabled) {
    video.setAttribute("loop", "");
  }
  const resolvedPoster = resolveAssetUrl(activity.posterUrl);
  const resolvedVideo = resolveAssetUrl(activity.videoUrl);
  video.poster = resolvedPoster;
  video.src = resolvedVideo;
  video.playsInline = true;
  video.muted = true;
  video.loop = loopEnabled;
  video.defaultPlaybackRate = currentRate;
  video.playbackRate = currentRate;
  video.setAttribute("aria-label", `${activity.title} movement technique video`);

  const fallback = document.createElement("div");
  fallback.className = "video-error-fallback";
  fallback.setAttribute("data-testid", `video-error-fallback-${activity.id}`);
  fallback.setAttribute("role", "alert");
  fallback.hidden = true;

  const fallbackMsg = document.createElement("p");
  fallbackMsg.className = "video-error-fallback__msg";
  fallbackMsg.textContent =
    "Movement video could not be loaded — follow the coaching cues below or retry.";

  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "btn btn--outline";
  retryBtn.setAttribute("data-testid", `btn-video-retry-${activity.id}`);
  retryBtn.textContent = "Retry Video";
  retryBtn.addEventListener("click", () => {
    fallback.hidden = true;
    stage.classList.remove("has-video-error");
    video.removeAttribute("src");
    video.load();
    video.src = resolvedVideo;
    video.load();
  });

  fallback.append(fallbackMsg, retryBtn);

  // WebKitGTK slow-mo loop fallback + rate re-sync + real error handling
  video.addEventListener("ended", () => {
    if (loopEnabled) {
      try {
        video.currentTime = 0;
        const p = video.play();
        if (p && typeof p.catch === "function") {
          p.catch(() => {});
        }
      } catch {
        // Ignore playback errors in restricted autoplay environments
      }
    }
  });

  const applyCurrentRate = () => {
    try {
      video.defaultPlaybackRate = currentRate;
      video.playbackRate = currentRate;
    } catch {
      // Ignore unsupported rate errors
    }
  };
  video.addEventListener("loadedmetadata", applyCurrentRate);
  video.addEventListener("play", applyCurrentRate);

  video.addEventListener("error", () => {
    fallback.hidden = false;
    stage.classList.add("has-video-error");
  });

  const clearError = () => {
    fallback.hidden = true;
    stage.classList.remove("has-video-error");
  };
  video.addEventListener("loadeddata", clearError);
  video.addEventListener("canplay", clearError);

  stage.append(video, fallback);

  // Controls Bar: Loop + 0.5× / 0.75× / 1×
  const controlsBar = document.createElement("div");
  controlsBar.className = "video-controls-bar";

  const loopBtn = document.createElement("button");
  loopBtn.type = "button";
  loopBtn.className = "video-ctrl-btn";
  loopBtn.setAttribute("data-testid", `btn-video-loop-${activity.id}`);
  loopBtn.setAttribute("aria-pressed", String(loopEnabled));
  loopBtn.textContent = loopEnabled ? "Loop: On" : "Loop: Off";
  loopBtn.addEventListener("click", () => {
    loopEnabled = !loopEnabled;
    video.loop = loopEnabled;
    if (loopEnabled) {
      video.setAttribute("loop", "");
    } else {
      video.removeAttribute("loop");
    }
    loopBtn.setAttribute("aria-pressed", String(loopEnabled));
    loopBtn.textContent = loopEnabled ? "Loop: On" : "Loop: Off";
    actions.onVideoUiChange?.(activity.id, { loop: loopEnabled, playbackRate: currentRate });
  });
  controlsBar.append(loopBtn);

  const speedButtons = [];
  for (const speed of VALID_SPEEDS) {
    const sBtn = document.createElement("button");
    sBtn.type = "button";
    sBtn.className = "video-ctrl-btn";
    sBtn.setAttribute("data-testid", `btn-video-speed-${speed}-${activity.id}`);
    sBtn.setAttribute("aria-pressed", String(currentRate === speed));
    sBtn.textContent = `${speed}×`;
    sBtn.addEventListener("click", () => {
      currentRate = speed;
      applyCurrentRate();
      for (const item of speedButtons) {
        item.btn.setAttribute("aria-pressed", String(item.speed === currentRate));
      }
      actions.onVideoUiChange?.(activity.id, { loop: loopEnabled, playbackRate: currentRate });
      actions.onDefaultPlaybackRateChange?.(speed);
    });
    speedButtons.push({ speed, btn: sBtn });
    controlsBar.append(sBtn);
  }

  // Form Cues & Joint-Friendly Mod Drawer (<details open>)
  const details = document.createElement("details");
  details.className = "form-cues-drawer";
  details.open = true;

  const summary = document.createElement("summary");
  summary.textContent = "Form Cues & Joint-Friendly Mod";

  const cuesWrap = document.createElement("div");
  cuesWrap.className = "form-cues-content";
  cuesWrap.setAttribute("data-testid", `video-form-cues-${activity.id}`);

  const ol = document.createElement("ol");
  ol.className = "form-cues-list";
  for (const cue of activity.formCues || []) {
    const li = document.createElement("li");
    li.textContent = cue;
    ol.append(li);
  }

  const meta = document.createElement("div");
  meta.className = "form-cues-meta";

  const modP = document.createElement("p");
  const modStrong = document.createElement("strong");
  modStrong.textContent = "Joint-Friendly Mod: ";
  modP.append(modStrong, document.createTextNode(activity.jointFriendlyMod || ""));

  const progP = document.createElement("p");
  const progStrong = document.createElement("strong");
  progStrong.textContent = "Progression: ";
  progP.append(progStrong, document.createTextNode(activity.progression || ""));

  const equipP = document.createElement("p");
  const equipStrong = document.createElement("strong");
  equipStrong.textContent = "Focus & Gear: ";
  equipP.append(
    equipStrong,
    document.createTextNode(
      `${activity.targetMuscles || ""}${activity.equipment ? ` · ${activity.equipment}` : ""}`
    )
  );

  meta.append(modP, progP, equipP);
  cuesWrap.append(ol, meta);
  details.append(summary, cuesWrap);

  block.append(stage, controlsBar, details);
  return block;
}

function renderTimerSlotContent(
  slotEl,
  { day, activity, activityState, timerState, restState = null, timerGuardNotice, nowMs, actions }
) {
  const info = getCardTimerInfo(day.id, activity.id, timerState, restState, nowMs);
  const recordedSec = Math.max(0, Math.floor(Number(activityState.recordedSeconds) || 0));

  slotEl.className = "timer-panel";
  if (info.statusCode === "RUNNING") {
    slotEl.classList.add("is-running");
  } else if (info.statusCode === "PAUSED" || info.statusCode === "DRAFT") {
    slotEl.classList.add("is-paused");
  }

  const header = document.createElement("div");
  header.className = "timer-panel__header";

  const statusPill = document.createElement("span");
  statusPill.className = "timer-status-pill";
  statusPill.setAttribute("data-testid", `timer-status-${activity.id}`);
  statusPill.dataset.status = info.statusCode;
  statusPill.textContent = info.statusText;

  const recordedChip = document.createElement("span");
  recordedChip.className = "timer-recorded-chip";
  recordedChip.setAttribute("data-testid", `activity-recorded-total-${activity.id}`);
  recordedChip.dataset.recordedSeconds = String(recordedSec);
  recordedChip.textContent = `Recorded: ${formatDuration(recordedSec)}`;

  header.append(statusPill, recordedChip);

  const display = document.createElement("div");
  display.className = "timer-display";
  display.setAttribute("data-testid", `timer-display-${activity.id}`);
  display.setAttribute("aria-live", "off");
  display.textContent = formatDuration(info.elapsedMs / 1000);

  const actionsWrap = document.createElement("div");

  if (!info.isActive) {
    actionsWrap.className = "timer-actions";
    const startBtn = document.createElement("button");
    startBtn.type = "button";
    startBtn.className = "btn btn--teal btn--lg btn--full";
    startBtn.setAttribute("data-testid", `btn-timer-start-${activity.id}`);
    startBtn.textContent = info.hasDraft ? "Resume Draft" : "Start Timer";
    startBtn.addEventListener("click", () => actions.onStartTimer(day.id, activity.id));
    actionsWrap.append(startBtn);
  } else {
    actionsWrap.className = "timer-actions timer-actions--active";

    if (timerState.status === TIMER_STATUS.RUNNING) {
      const pauseBtn = document.createElement("button");
      pauseBtn.type = "button";
      pauseBtn.className = "btn btn--soft";
      pauseBtn.setAttribute("data-testid", `btn-timer-pause-${activity.id}`);
      pauseBtn.textContent = "Pause";
      pauseBtn.addEventListener("click", () => actions.onPauseTimer());
      actionsWrap.append(pauseBtn);
    } else {
      const resumeBtn = document.createElement("button");
      resumeBtn.type = "button";
      resumeBtn.className = "btn btn--teal";
      resumeBtn.setAttribute("data-testid", `btn-timer-resume-${activity.id}`);
      resumeBtn.textContent = "Resume";
      resumeBtn.addEventListener("click", () => actions.onResumeTimer());
      actionsWrap.append(resumeBtn);
    }

    const stopSaveBtn = document.createElement("button");
    stopSaveBtn.type = "button";
    stopSaveBtn.className = "btn btn--primary";
    stopSaveBtn.setAttribute("data-testid", `btn-timer-stop-save-${activity.id}`);
    stopSaveBtn.textContent = "Stop & Save";
    stopSaveBtn.addEventListener("click", () => actions.onStopSaveTimer(day.id, activity.id));

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn btn--outline";
    resetBtn.setAttribute("data-testid", `btn-timer-reset-${activity.id}`);
    resetBtn.textContent = "Reset";
    resetBtn.addEventListener("click", () => actions.onResetTimer());

    actionsWrap.append(stopSaveBtn, resetBtn);
  }

  const children = [header, display, actionsWrap];

  if (timerGuardNotice && timerGuardNotice.activityId === activity.id) {
    const notice = document.createElement("div");
    notice.className = "timer-guard-notice";
    notice.setAttribute("data-testid", "timer-guard-notice");
    notice.setAttribute("role", "alert");
    notice.textContent =
      timerGuardNotice.message || "Record at least 1 second before saving, or tap Reset.";
    children.push(notice);
  }

  slotEl.replaceChildren(...children);
}

function buildSetsPanelElement({ day, activity, activityState, actions }) {
  const panel = document.createElement("div");
  panel.className = "sets-panel";
  panel.setAttribute("data-slot", "sets");

  const header = document.createElement("div");
  header.className = "sets-panel__header";

  const counterGroup = document.createElement("div");
  counterGroup.className = "sets-counter-group";

  const counterSpan = document.createElement("span");
  counterSpan.className = "set-counter-text";
  counterSpan.setAttribute("data-testid", `set-counter-${activity.id}`);

  const dotsWrap = document.createElement("div");
  dotsWrap.className = "set-dots";
  dotsWrap.setAttribute("data-set-dots", "");
  dotsWrap.setAttribute("aria-hidden", "true");

  counterGroup.append(counterSpan, dotsWrap);

  const editor = document.createElement("div");
  editor.className = "target-sets-editor";

  const editorRow = document.createElement("div");
  editorRow.className = "target-sets-editor__row";

  const targetLabel = document.createElement("label");
  targetLabel.className = "target-sets-editor__label";
  targetLabel.setAttribute("for", `input-target-${activity.id}`);
  targetLabel.textContent = "Target";

  const targetInput = document.createElement("input");
  targetInput.id = `input-target-${activity.id}`;
  targetInput.type = "number";
  targetInput.min = "1";
  targetInput.max = "10";
  targetInput.step = "1";
  targetInput.inputMode = "numeric";
  targetInput.className = "target-sets-input";
  targetInput.setAttribute("data-testid", `input-target-sets-${activity.id}`);
  targetInput.setAttribute("aria-label", `Target sets for ${activity.title}`);

  const commitTargetValue = (rawStr, { clampInvalid }) => {
    const trimmed = String(rawStr ?? "").trim();
    if (trimmed === "") {
      if (clampInvalid) {
        targetInput.value = targetInput.dataset.effectiveTarget || String(activity.targetSets);
      }
      return;
    }
    const num = Number(trimmed);
    const v = validateTargetSetsOverride(num, activity.maxSafeSets);
    if (!v.valid && !clampInvalid) {
      return;
    }
    if (clampInvalid) {
      targetInput.value = String(v.clamped);
    }
    actions.onUpdateTargetSets(day.id, activity.id, v.clamped);
  };

  targetInput.addEventListener("input", () => {
    commitTargetValue(targetInput.value, { clampInvalid: false });
  });
  targetInput.addEventListener("change", () => {
    commitTargetValue(targetInput.value, { clampInvalid: true });
  });
  targetInput.addEventListener("blur", () => {
    commitTargetValue(targetInput.value, { clampInvalid: true });
  });

  editorRow.append(targetLabel, targetInput);

  // Exclusive mount slot for warning-target-cap-<activityId>
  const targetCapSlot = document.createElement("div");
  targetCapSlot.setAttribute("data-slot", "target-cap-warning");
  targetCapSlot.style.width = "100%";

  editor.append(editorRow);
  header.append(counterGroup, editor);

  const actionRow = document.createElement("div");
  actionRow.className = "sets-action-row";

  const decBtn = document.createElement("button");
  decBtn.type = "button";
  decBtn.className = "btn btn--outline sets-action-row__dec";
  decBtn.setAttribute("data-testid", `btn-set-decrement-${activity.id}`);
  decBtn.setAttribute("aria-label", "Remove one completed set");
  decBtn.textContent = "−1";
  decBtn.addEventListener("click", () => actions.onDecrementSet(day.id, activity.id));

  const incBtn = document.createElement("button");
  incBtn.type = "button";
  incBtn.className = "btn btn--primary sets-action-row__inc";
  incBtn.setAttribute("data-testid", `btn-set-complete-${activity.id}`);
  incBtn.addEventListener("click", () => actions.onCompleteSet(day.id, activity.id));

  actionRow.append(decBtn, incBtn);

  const warningStack = document.createElement("div");
  warningStack.className = "warning-stack";
  warningStack.setAttribute("data-slot", "warnings");

  panel.append(header, targetCapSlot, actionRow, warningStack);

  // Optional per-activity inter-set rest customization
  if (activity.restSeconds > 0 || activity.targetSets > 1) {
    const restRow = document.createElement("div");
    restRow.className = "rest-pref-row";

    const restLabel = document.createElement("span");
    restLabel.setAttribute("data-rest-pref-label", "");

    const restCtrls = document.createElement("div");
    restCtrls.className = "rest-pref-row__controls";

    const restMinus = document.createElement("button");
    restMinus.type = "button";
    restMinus.className = "rest-pref-btn";
    restMinus.setAttribute("aria-label", `Decrease inter-set rest for ${activity.title} by 15 seconds`);
    restMinus.textContent = "-15s";
    restMinus.addEventListener("click", () => actions.onAdjustActivityRest(day.id, activity.id, -15));

    const restPlus = document.createElement("button");
    restPlus.type = "button";
    restPlus.className = "rest-pref-btn";
    restPlus.setAttribute("aria-label", `Increase inter-set rest for ${activity.title} by 15 seconds`);
    restPlus.textContent = "+15s";
    restPlus.addEventListener("click", () => actions.onAdjustActivityRest(day.id, activity.id, 15));

    restCtrls.append(restMinus, restPlus);
    restRow.append(restLabel, restCtrls);
    panel.append(restRow);
  }

  patchSetsPanelElement(panel, { activity, activityState });
  return panel;
}

function patchSetsPanelElement(panel, { activity, activityState }) {
  const effectiveTarget = resolveEffectiveTargetSets(activityState, activity);
  const completedSets = Math.max(0, Math.floor(Number(activityState.completedSets) || 0));

  const counterSpan = panel.querySelector(`[data-testid="set-counter-${activity.id}"]`);
  if (counterSpan) {
    counterSpan.textContent = `Set ${completedSets} / ${effectiveTarget}`;
  }

  const dotsWrap = panel.querySelector("[data-set-dots]");
  if (dotsWrap) {
    const dotCount = Math.max(effectiveTarget, completedSets);
    const dotNodes = [];
    for (let i = 1; i <= dotCount; i += 1) {
      const dot = document.createElement("span");
      dot.className = "set-dot";
      if (i <= completedSets) {
        dot.classList.add(i > effectiveTarget ? "is-over" : "is-filled");
      }
      dotNodes.push(dot);
    }
    dotsWrap.replaceChildren(...dotNodes);
  }

  const targetInput = panel.querySelector(`[data-testid="input-target-sets-${activity.id}"]`);
  if (targetInput) {
    targetInput.dataset.effectiveTarget = String(effectiveTarget);
    if (document.activeElement !== targetInput) {
      targetInput.value = String(effectiveTarget);
    }
  }

  const decBtn = panel.querySelector(`[data-testid="btn-set-decrement-${activity.id}"]`);
  if (decBtn) {
    decBtn.disabled = completedSets <= 0;
  }

  const incBtn = panel.querySelector(`[data-testid="btn-set-complete-${activity.id}"]`);
  if (incBtn) {
    const isOverNext = completedSets >= effectiveTarget;
    incBtn.textContent = isOverNext ? "+ Add Extra Set" : "+ Complete Set";
    incBtn.classList.toggle("btn--primary", !isOverNext);
    incBtn.classList.toggle("btn--danger-outline", isOverNext);
  }

  // Partition warnings: TARGET_ABOVE_SAFE goes exclusively to target-cap-warning slot
  const warnings = evaluateSetWarnings(activityState, activity);
  const targetCapWarning = warnings.find((w) => w.code === WARNING_CODES.TARGET_ABOVE_SAFE);
  const stackWarnings = warnings.filter((w) => w.code !== WARNING_CODES.TARGET_ABOVE_SAFE);

  const targetCapSlot = panel.querySelector('[data-slot="target-cap-warning"]');
  if (targetCapSlot) {
    if (targetCapWarning) {
      targetCapSlot.replaceChildren(buildWarningBannerElement(targetCapWarning, activity.id));
    } else {
      targetCapSlot.replaceChildren();
    }
  }

  const warningStack = panel.querySelector('[data-slot="warnings"]');
  if (warningStack) {
    warningStack.replaceChildren(
      ...stackWarnings.map((w) => buildWarningBannerElement(w, activity.id))
    );
  }

  const restLabel = panel.querySelector("[data-rest-pref-label]");
  if (restLabel) {
    const effectiveRest =
      activityState.restSecondsOverride !== null &&
      activityState.restSecondsOverride !== undefined
        ? activityState.restSecondsOverride
        : activity.restSeconds;
    restLabel.textContent =
      effectiveRest > 0
        ? `Scheduled inter-set rest: ${effectiveRest}s`
        : "Scheduled inter-set rest: Off (0s)";
  }
}

function patchFooterSlot(
  footerEl,
  { day, activity, nextActivity, activityState, isGuidedMode, actions }
) {
  const completed = Boolean(activityState.completed);
  const markBtn = document.createElement("button");
  markBtn.type = "button";
  markBtn.className = completed
    ? "btn btn--soft btn--lg btn--full"
    : "btn btn--outline btn--lg btn--full";
  markBtn.setAttribute("data-testid", `btn-mark-complete-${activity.id}`);
  markBtn.setAttribute("aria-pressed", String(completed));
  markBtn.textContent = completed ? "Completed ✓ (Undo)" : "Mark Complete";
  markBtn.addEventListener("click", () => actions.onToggleMarkComplete(day.id, activity.id));

  const children = [markBtn];

  if (
    !isGuidedMode &&
    completed &&
    activity.postActivityRestSeconds > 0 &&
    nextActivity
  ) {
    const restRow = document.createElement("div");
    restRow.className = "post-activity-rest-row";
    const postRestBtn = document.createElement("button");
    postRestBtn.type = "button";
    postRestBtn.className = "btn btn--sage btn--lg btn--full";
    postRestBtn.setAttribute("data-testid", `btn-post-activity-rest-${activity.id}`);
    postRestBtn.textContent = `Start ${activity.postActivityRestSeconds}s Rest → Next: ${nextActivity.title}`;
    postRestBtn.addEventListener("click", () =>
      actions.onStartPostActivityRest(day.id, activity, nextActivity)
    );
    restRow.append(postRestBtn);
    children.push(restRow);
  }

  footerEl.replaceChildren(...children);
}

function patchHeaderBadges(badgeRow, { activity, activityIndex, totalActivities, activityState }) {
  const nodes = [];

  if (totalActivities > 1) {
    const step = document.createElement("span");
    step.className = "activity-card__step";
    step.textContent = `${activityIndex + 1}/${totalActivities}`;
    nodes.push(step);
  }

  const catPill = document.createElement("span");
  catPill.className = "pill pill--category";
  catPill.dataset.category = activity.category;
  catPill.setAttribute("data-testid", `activity-category-${activity.id}`);
  catPill.textContent = formatCategoryLabel(activity.category);
  nodes.push(catPill);

  if (activity.optional) {
    const optPill = document.createElement("span");
    optPill.className = "pill pill--optional";
    optPill.textContent = "Optional";
    nodes.push(optPill);
  }

  if (activityState.completed) {
    const doneBadge = document.createElement("span");
    doneBadge.className = "pill pill--success";
    doneBadge.setAttribute("data-testid", `activity-completed-badge-${activity.id}`);
    doneBadge.setAttribute("aria-label", "Activity completed");
    doneBadge.textContent = activityState.completedEarly
      ? "Completed Early ✓"
      : "Completed ✓";
    nodes.push(doneBadge);
  }

  badgeRow.replaceChildren(...nodes);
}

export function createActivityCardElement({
  day,
  activity,
  activityIndex,
  totalActivities,
  nextActivity = null,
  activityState,
  timerState,
  restState = null,
  timerGuardNotice = null,
  defaultPlaybackRate = 1,
  videoUiState = null,
  isGuidedMode = false,
  nowMs = Date.now(),
  actions,
}) {
  const card = document.createElement("article");
  card.className = "activity-card";
  card.setAttribute("data-testid", `activity-card-${activity.id}`);
  card.setAttribute("aria-labelledby", `activity-title-${activity.id}`);
  card.dataset.dayId = day.id;
  card.dataset.activityId = activity.id;
  card.dataset.category = activity.category;

  const isRunning =
    timerState?.status === TIMER_STATUS.RUNNING &&
    timerState.dayId === day.id &&
    timerState.activityId === activity.id;
  card.classList.toggle("is-completed", Boolean(activityState.completed));
  card.classList.toggle("is-timer-running", isRunning);

  // Header
  const top = document.createElement("div");
  top.className = "activity-card__top";

  const badgeRow = document.createElement("div");
  badgeRow.className = "activity-card__badges";
  badgeRow.setAttribute("data-slot", "badges");
  patchHeaderBadges(badgeRow, { activity, activityIndex, totalActivities, activityState });

  const title = document.createElement("h3");
  title.id = `activity-title-${activity.id}`;
  title.className = "activity-card__title";
  title.textContent = activity.title;

  const presc = document.createElement("div");
  presc.className = "activity-card__prescription";
  const prescParts = [activity.repsOrDuration, activity.rpeTarget];
  if (activity.restSeconds > 0) {
    prescParts.push(`${activity.restSeconds}s rest`);
  }
  presc.textContent = prescParts.filter(Boolean).join(" · ");

  const rationale = document.createElement("p");
  rationale.className = "activity-card__rationale";
  rationale.setAttribute("data-testid", `activity-rationale-${activity.id}`);
  rationale.textContent = activity.runnerRationale;

  top.append(badgeRow, title, presc, rationale);

  // Persistent Video Block (NEVER replaced during Tier 1 / Tier 2 patches)
  const videoBlock = buildVideoBlock({
    activity,
    defaultPlaybackRate,
    videoUiState,
    actions,
  });

  // Live Timer Slot
  const timerSlot = document.createElement("div");
  timerSlot.setAttribute("data-slot", "timer");
  renderTimerSlotContent(timerSlot, {
    day,
    activity,
    activityState,
    timerState,
    restState,
    timerGuardNotice,
    nowMs,
    actions,
  });

  // Set Tracker & Warnings Slot
  const setsPanel = buildSetsPanelElement({
    day,
    activity,
    activityState,
    actions,
  });

  // Footer Mark Complete + Optional Post-Activity Rest
  const footerSlot = document.createElement("div");
  footerSlot.className = "activity-card__footer";
  footerSlot.setAttribute("data-slot", "footer");
  patchFooterSlot(footerSlot, {
    day,
    activity,
    nextActivity,
    activityState,
    isGuidedMode,
    actions,
  });

  card.append(top, videoBlock, timerSlot, setsPanel, footerSlot);
  return card;
}

/**
 * Tier 2 surgical in-place card patcher.
 * NEVER touches [data-slot="video"] or destroys the focused target-sets <input>.
 */
export function patchActivityCardElement(
  cardEl,
  {
    day,
    activity,
    activityIndex,
    totalActivities,
    nextActivity = null,
    activityState,
    timerState,
    restState = null,
    timerGuardNotice = null,
    isGuidedMode = false,
    nowMs = Date.now(),
    actions,
  }
) {
  if (!cardEl) return;

  const isRunning =
    timerState?.status === TIMER_STATUS.RUNNING &&
    timerState.dayId === day.id &&
    timerState.activityId === activity.id;
  cardEl.classList.toggle("is-completed", Boolean(activityState.completed));
  cardEl.classList.toggle("is-timer-running", isRunning);

  const badgeRow = cardEl.querySelector('[data-slot="badges"]');
  if (badgeRow) {
    patchHeaderBadges(badgeRow, { activity, activityIndex, totalActivities, activityState });
  }

  const timerSlot = cardEl.querySelector('[data-slot="timer"]');
  if (timerSlot) {
    renderTimerSlotContent(timerSlot, {
      day,
      activity,
      activityState,
      timerState,
      restState,
      timerGuardNotice,
      nowMs,
      actions,
    });
  }

  const setsPanel = cardEl.querySelector('[data-slot="sets"]');
  if (setsPanel) {
    patchSetsPanelElement(setsPanel, { activity, activityState });
  }

  const footerSlot = cardEl.querySelector('[data-slot="footer"]');
  if (footerSlot) {
    patchFooterSlot(footerSlot, {
      day,
      activity,
      nextActivity,
      activityState,
      isGuidedMode,
      actions,
    });
  }
}

/**
 * Tier 2 surgical sets-panel-only card patcher.
 * Updates ONLY [data-slot="sets"] without replacing timer or footer <button> nodes,
 * preventing swallowed clicks when blurring input-target-sets-<id> onto card controls.
 */
export function patchActivityCardSetsOnly(cardEl, { activity, activityState }) {
  if (!cardEl || !activity || !activityState) return;
  const setsPanel = cardEl.querySelector('[data-slot="sets"]');
  if (setsPanel) {
    patchSetsPanelElement(setsPanel, { activity, activityState });
  }
}

/**
 * Tier 2 surgical timer-slot-only card patcher.
 * Updates ONLY `.is-timer-running` and `[data-slot="timer"]`, avoiding redundant
 * badge, sets, warning, and footer DOM rebuilds on pure timer transitions.
 */
export function patchActivityCardTimerOnly(
  cardEl,
  {
    day,
    activity,
    activityState,
    timerState,
    restState = null,
    timerGuardNotice = null,
    nowMs = Date.now(),
    actions,
  }
) {
  if (!cardEl || !day || !activity || !activityState) return;
  const isRunning =
    timerState?.status === TIMER_STATUS.RUNNING &&
    timerState.dayId === day.id &&
    timerState.activityId === activity.id;
  cardEl.classList.toggle("is-timer-running", isRunning);

  const timerSlot = cardEl.querySelector('[data-slot="timer"]');
  if (timerSlot) {
    renderTimerSlotContent(timerSlot, {
      day,
      activity,
      activityState,
      timerState,
      restState,
      timerGuardNotice,
      nowMs,
      actions,
    });
  }
}

/**
 * Tier 1 surgical 200ms live timer readout update (touches ONLY .textContent when changed).
 */
export function patchActivityTimerTick(rootEl, timerState, nowMs = Date.now()) {
  if (!rootEl || !timerState || timerState.status === TIMER_STATUS.IDLE) {
    return;
  }
  const displayEl = rootEl.querySelector(
    `[data-testid="timer-display-${timerState.activityId}"]`
  );
  if (displayEl) {
    const elapsedMs = getActivityElapsedMs(
      timerState,
      timerState.dayId,
      timerState.activityId,
      nowMs
    );
    const nextText = formatDuration(elapsedMs / 1000);
    if (displayEl.textContent !== nextText) {
      displayEl.textContent = nextText;
    }
  }
}

export function createGuidedPlayerElement({
  day,
  activityIndex,
  activityCardEl,
  serverState,
  actions,
}) {
  const total = day.activities.length;
  const section = document.createElement("section");
  section.className = "guided-player";
  section.setAttribute("data-testid", "guided-player");
  section.setAttribute("aria-label", "Guided Focus Workout Player");

  const header = document.createElement("div");
  header.className = "guided-player__header";

  const exitBtn = document.createElement("button");
  exitBtn.type = "button";
  exitBtn.className = "btn btn--outline";
  exitBtn.setAttribute("data-testid", "btn-exit-guided");
  exitBtn.setAttribute("aria-label", "Exit Guided Workout Mode");
  exitBtn.textContent = "← Exit Guided";
  exitBtn.addEventListener("click", () => actions.onExitGuided());

  const stepInfo = document.createElement("div");
  stepInfo.className = "guided-player__step-info";

  const stepCount = document.createElement("div");
  stepCount.className = "guided-player__step-count";
  stepCount.textContent = `Step ${activityIndex + 1} of ${total}`;

  const dayTitle = document.createElement("div");
  dayTitle.className = "guided-player__day-title";
  dayTitle.textContent = `${day.label} · ${day.title}`;

  stepInfo.append(stepCount, dayTitle);
  header.append(exitBtn, stepInfo);

  // Progress bar across day steps
  const bar = document.createElement("div");
  bar.className = "guided-progress-bar";
  bar.setAttribute("aria-hidden", "true");
  const dayActs = serverState.activities?.[day.id] || {};
  day.activities.forEach((act, idx) => {
    const seg = document.createElement("span");
    seg.className = "guided-progress-bar__seg";
    if (dayActs[act.id]?.completed) seg.classList.add("is-done");
    if (idx === activityIndex) seg.classList.add("is-current");
    bar.append(seg);
  });

  // Step Prev / Next Navigation
  const nav = document.createElement("div");
  nav.className = "guided-player__nav";

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "btn btn--outline btn--lg";
  prevBtn.setAttribute("data-testid", "btn-guided-prev");
  prevBtn.textContent = "← Previous";
  prevBtn.disabled = activityIndex <= 0;
  prevBtn.addEventListener("click", () => actions.onGuidedStep(activityIndex - 1));

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "btn btn--teal btn--lg";
  nextBtn.setAttribute("data-testid", "btn-guided-next");
  nextBtn.textContent = activityIndex >= total - 1 ? "Finish Session ✓" : "Next Activity →";
  nextBtn.addEventListener("click", () => {
    if (activityIndex >= total - 1) {
      actions.onExitGuided();
    } else {
      actions.onGuidedStep(activityIndex + 1);
    }
  });

  nav.append(prevBtn, nextBtn);

  section.append(header, bar, activityCardEl, nav);
  return section;
}

/**
 * Singleton Floating Mini Active Timer mounted in #mini-timer-slot.
 * Returns true if mounted/visible, false otherwise.
 */
export function renderMiniActiveTimer(
  slotEl,
  {
    timerState,
    restState,
    day,
    activity,
    isGuidedOnThisActivity = false,
    nowMs = Date.now(),
    actions,
  }
) {
  if (!slotEl) return false;
  const shouldShow =
    timerState &&
    timerState.status !== TIMER_STATUS.IDLE &&
    Boolean(day) &&
    Boolean(activity) &&
    !isGuidedOnThisActivity;

  if (!shouldShow) {
    slotEl.replaceChildren();
    return false;
  }

  const bar = document.createElement("div");
  bar.className = "mini-timer-bar";
  bar.setAttribute("data-testid", "mini-active-timer");
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "Active workout timer");

  const jumpBtn = document.createElement("button");
  jumpBtn.type = "button";
  jumpBtn.className = "mini-timer-bar__jump";
  jumpBtn.setAttribute("aria-label", `Jump to active timer for ${activity.title}`);
  jumpBtn.addEventListener("click", () => actions.onJumpToActiveTimer());

  const dot = document.createElement("span");
  dot.className = "mini-timer-bar__dot";
  if (timerState.status !== TIMER_STATUS.RUNNING) {
    dot.classList.add("is-paused");
  }
  dot.setAttribute("aria-hidden", "true");

  const info = document.createElement("span");
  info.className = "mini-timer-bar__info";

  const titleEl = document.createElement("span");
  titleEl.className = "mini-timer-bar__title";
  titleEl.textContent = activity.title;

  const metaEl = document.createElement("span");
  metaEl.className = "mini-timer-bar__meta";
  const restActive =
    restState &&
    (restState.status === REST_STATUS.RESTING || restState.status === REST_STATUS.PAUSED);
  const statusWord =
    timerState.status === TIMER_STATUS.RUNNING
      ? "Recording"
      : timerState.pausedByRest && restActive
      ? "Resting"
      : "Paused";
  metaEl.textContent = `${day.shortLabel} · ${statusWord} · Tap to open`;

  info.append(titleEl, metaEl);

  const clock = document.createElement("span");
  clock.className = "mini-timer-clock";
  const elapsedMs = getActivityElapsedMs(
    timerState,
    timerState.dayId,
    timerState.activityId,
    nowMs
  );
  clock.textContent = formatDuration(elapsedMs / 1000);

  jumpBtn.append(dot, info, clock);

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "mini-timer-bar__action";
  if (timerState.status === TIMER_STATUS.RUNNING) {
    toggleBtn.textContent = "Pause";
    toggleBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      actions.onPauseTimer();
    });
  } else {
    toggleBtn.textContent = "Resume";
    toggleBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      actions.onResumeTimer();
    });
  }

  bar.append(jumpBtn, toggleBtn);
  slotEl.replaceChildren(bar);
  return true;
}

export function patchMiniActiveTimerTick(slotEl, timerState, nowMs = Date.now()) {
  if (!slotEl || !timerState || timerState.status === TIMER_STATUS.IDLE) {
    return;
  }
  const clock = slotEl.querySelector(".mini-timer-clock");
  if (clock) {
    const elapsedMs = getActivityElapsedMs(
      timerState,
      timerState.dayId,
      timerState.activityId,
      nowMs
    );
    const nextText = formatDuration(elapsedMs / 1000);
    if (clock.textContent !== nextText) {
      clock.textContent = nextText;
    }
  }
}

export function renderOverSetDialog(
  modalRootEl,
  { warning, activityTitle, onCancel, onConfirm }
) {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  const dialog = document.createElement("div");
  dialog.className = "modal-card modal-card--danger";
  dialog.setAttribute("data-testid", "warning-dialog-over-set");
  dialog.setAttribute("role", "alertdialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "over-set-dialog-title");

  const header = document.createElement("div");
  header.className = "modal-card__header";

  const title = document.createElement("h2");
  title.id = "over-set-dialog-title";
  title.className = "modal-card__title";
  title.textContent = warning?.title || "Over-Set Safety Warning";

  header.append(title);

  const sub = document.createElement("p");
  sub.textContent = `${activityTitle}: ${warning?.message || "You have already reached your target sets."}`;

  const rationale = document.createElement("div");
  rationale.className = "modal-rationale";
  rationale.textContent =
    warning?.rationale ||
    "Respecting set caps protects tendons and preserves freshness for long runs.";

  const actions = document.createElement("div");
  actions.className = "modal-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn--teal btn--lg btn--full";
  cancelBtn.setAttribute("data-testid", "btn-over-set-cancel");
  cancelBtn.textContent = "Keep Safe Target (Cancel)";
  cancelBtn.addEventListener("click", () => onCancel());

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "btn btn--danger btn--lg btn--full";
  confirmBtn.setAttribute("data-testid", "btn-over-set-confirm");
  confirmBtn.textContent = "Add Extra Set Anyway";
  confirmBtn.addEventListener("click", () => onConfirm());

  actions.append(cancelBtn, confirmBtn);
  dialog.append(header, sub, rationale, actions);
  backdrop.append(dialog);
  modalRootEl.replaceChildren(backdrop);
  cancelBtn.focus();
}

export function renderIncompleteSetsDialog(
  modalRootEl,
  { warning, activityTitle, onCancel, onConfirm }
) {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  const dialog = document.createElement("div");
  dialog.className = "modal-card modal-card--warn";
  dialog.setAttribute("data-testid", "warning-dialog-incomplete-sets");
  dialog.setAttribute("role", "alertdialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "incomplete-dialog-title");

  const header = document.createElement("div");
  header.className = "modal-card__header";

  const title = document.createElement("h2");
  title.id = "incomplete-dialog-title";
  title.className = "modal-card__title";
  title.textContent = warning?.title || "Finish Activity Early?";

  header.append(title);

  const sub = document.createElement("p");
  sub.textContent = `${activityTitle}: ${warning?.message || "You have not logged all target sets yet."}`;

  const rationale = document.createElement("div");
  rationale.className = "modal-rationale";
  rationale.textContent =
    warning?.rationale ||
    "Listening to your body is always smart — you can finish early or keep going.";

  const actions = document.createElement("div");
  actions.className = "modal-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn--teal btn--lg btn--full";
  cancelBtn.setAttribute("data-testid", "btn-incomplete-cancel");
  cancelBtn.textContent = "Keep Going (Cancel)";
  cancelBtn.addEventListener("click", () => onCancel());

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "btn btn--outline btn--lg btn--full";
  confirmBtn.setAttribute("data-testid", "btn-incomplete-confirm");
  confirmBtn.textContent = "Complete Anyway";
  confirmBtn.addEventListener("click", () => onConfirm());

  actions.append(cancelBtn, confirmBtn);
  dialog.append(header, sub, rationale, actions);
  backdrop.append(dialog);
  modalRootEl.replaceChildren(backdrop);
  cancelBtn.focus();
}
