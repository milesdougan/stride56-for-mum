import {
  getProgressRatio,
  getRemainingMs,
  REST_KIND,
  REST_STATUS,
} from "../domain/rest-timer.js";
import { formatDuration } from "../domain/timer.js";

const SVG_NS = "http://www.w3.org/2000/svg";
export const REST_RING_RADIUS = 94;
export const REST_RING_CIRCUMFERENCE = 2 * Math.PI * REST_RING_RADIUS;

function formatRestClock(restState, nowMs) {
  const remainingMs = getRemainingMs(restState, nowMs);
  const secs = Math.ceil(remainingMs / 1000);
  return formatDuration(secs);
}

/**
 * Renders (or unmounts) the singleton non-blocking Botanical Sage rest countdown card
 * inside #rest-overlay-root. Returns true if visible, false if unmounted.
 */
export function renderRestOverlay(
  containerEl,
  { restState, soundEnabled, nowMs = Date.now(), actions }
) {
  if (!containerEl) {
    return false;
  }

  const isVisible =
    restState &&
    (restState.status === REST_STATUS.RESTING ||
      restState.status === REST_STATUS.PAUSED ||
      restState.status === REST_STATUS.COMPLETED);

  if (!isVisible) {
    containerEl.replaceChildren();
    return false;
  }

  const ratio = getProgressRatio(restState, nowMs);
  const dashOffset = REST_RING_CIRCUMFERENCE * (1 - ratio);

  const panel = document.createElement("section");
  panel.className = "rest-panel";
  panel.setAttribute("data-testid", "rest-timer-panel");
  panel.setAttribute("role", "region");
  panel.setAttribute("aria-label", "Scheduled Rest Countdown");

  // Top bar: Rest badge + chime mute toggle
  const top = document.createElement("div");
  top.className = "rest-panel__top";

  const badge = document.createElement("span");
  badge.className = "rest-panel__badge";
  if (restState.status === REST_STATUS.COMPLETED) {
    badge.textContent = "Rest Complete";
  } else if (restState.status === REST_STATUS.PAUSED) {
    badge.textContent = "Rest Paused";
  } else if (restState.kind === REST_KIND.INTER_ACTIVITY) {
    badge.textContent = "Transition Rest";
  } else {
    badge.textContent = "Scheduled Rest";
  }

  const muteBtn = document.createElement("button");
  muteBtn.type = "button";
  muteBtn.className = "rest-panel__mute";
  muteBtn.setAttribute("data-testid", "btn-rest-mute-toggle");
  muteBtn.setAttribute("aria-pressed", String(!soundEnabled));
  muteBtn.setAttribute("aria-label", "Mute or unmute rest chime");
  muteBtn.textContent = soundEnabled ? "Chime: On" : "Chime: Muted";
  muteBtn.addEventListener("click", () => actions.onToggleSound());

  top.append(badge, muteBtn);

  // Center SVG progress ring + >=48px tabular-nums readout
  const body = document.createElement("div");
  body.className = "rest-panel__body";

  const ringWrap = document.createElement("div");
  ringWrap.className = "rest-ring-wrap";

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "rest-ring-svg");
  svg.setAttribute("viewBox", "0 0 212 212");
  svg.setAttribute("width", "212");
  svg.setAttribute("height", "212");
  svg.setAttribute("aria-hidden", "true");

  const trackCircle = document.createElementNS(SVG_NS, "circle");
  trackCircle.setAttribute("cx", "106");
  trackCircle.setAttribute("cy", "106");
  trackCircle.setAttribute("r", String(REST_RING_RADIUS));
  trackCircle.setAttribute("fill", "none");
  trackCircle.setAttribute("stroke", "#D7E9DE");
  trackCircle.setAttribute("stroke-width", "10");

  const progressCircle = document.createElementNS(SVG_NS, "circle");
  progressCircle.setAttribute("data-testid", "rest-timer-progress-ring");
  progressCircle.setAttribute("cx", "106");
  progressCircle.setAttribute("cy", "106");
  progressCircle.setAttribute("r", String(REST_RING_RADIUS));
  progressCircle.setAttribute("fill", "none");
  progressCircle.setAttribute(
    "stroke",
    restState.status === REST_STATUS.COMPLETED ? "#15803D" : "#3E7C59"
  );
  progressCircle.setAttribute("stroke-width", "10");
  progressCircle.setAttribute("stroke-linecap", "round");
  progressCircle.setAttribute("transform", "rotate(-90 106 106)");
  progressCircle.setAttribute("stroke-dasharray", REST_RING_CIRCUMFERENCE.toFixed(2));
  progressCircle.setAttribute("stroke-dashoffset", dashOffset.toFixed(2));
  progressCircle.dataset.progress = ratio.toFixed(3);

  svg.append(trackCircle, progressCircle);

  const center = document.createElement("div");
  center.className = "rest-ring-center";

  const display = document.createElement("div");
  display.className = "rest-timer-display";
  display.setAttribute("data-testid", "rest-timer-display");
  display.textContent = formatRestClock(restState, nowMs);

  const caption = document.createElement("span");
  caption.className = "rest-ring-caption";
  caption.textContent =
    restState.status === REST_STATUS.COMPLETED
      ? "READY"
      : restState.status === REST_STATUS.PAUSED
      ? "PAUSED"
      : "REST";

  center.append(display, caption);
  ringWrap.append(svg, center);

  const nextLabel = document.createElement("p");
  nextLabel.className = "rest-next-label";
  nextLabel.setAttribute("data-testid", "rest-timer-next-label");
  nextLabel.textContent = restState.nextLabel || "Recover & breathe smoothly";

  body.append(ringWrap, nextLabel);

  panel.append(top, body);

  if (restState.status === REST_STATUS.COMPLETED) {
    const completeBanner = document.createElement("div");
    completeBanner.className = "rest-complete-banner";
    completeBanner.setAttribute("data-testid", "rest-complete-banner");
    completeBanner.setAttribute("role", "alert");
    completeBanner.textContent = "Rest Complete — Ready for Next Set!";

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "btn btn--sage btn--lg btn--full";
    dismissBtn.setAttribute("data-testid", "btn-rest-dismiss");
    dismissBtn.textContent = "Continue Workout";
    dismissBtn.addEventListener("click", () => actions.onDismiss());

    panel.append(completeBanner, dismissBtn);
  } else {
    const grid = document.createElement("div");
    grid.className = "rest-controls-grid";

    const minusBtn = document.createElement("button");
    minusBtn.type = "button";
    minusBtn.className = "btn btn--outline";
    minusBtn.setAttribute("data-testid", "btn-rest-minus-15");
    minusBtn.setAttribute("aria-label", "Subtract 15 seconds from rest");
    minusBtn.textContent = "-15s";
    minusBtn.addEventListener("click", () => actions.onAdjust(-15_000));

    const midBtn = document.createElement("button");
    midBtn.type = "button";
    midBtn.className = "btn btn--soft";
    if (restState.status === REST_STATUS.RESTING) {
      midBtn.setAttribute("data-testid", "btn-rest-pause");
      midBtn.textContent = "Pause";
      midBtn.addEventListener("click", () => actions.onPause());
    } else {
      midBtn.setAttribute("data-testid", "btn-rest-resume");
      midBtn.textContent = "Resume";
      midBtn.addEventListener("click", () => actions.onResume());
    }

    const plusBtn = document.createElement("button");
    plusBtn.type = "button";
    plusBtn.className = "btn btn--outline";
    plusBtn.setAttribute("data-testid", "btn-rest-plus-15");
    plusBtn.setAttribute("aria-label", "Add 15 seconds to rest");
    plusBtn.textContent = "+15s";
    plusBtn.addEventListener("click", () => actions.onAdjust(15_000));

    grid.append(minusBtn, midBtn, plusBtn);

    const skipBtn = document.createElement("button");
    skipBtn.type = "button";
    skipBtn.className = "btn btn--sage btn--lg btn--full";
    skipBtn.setAttribute("data-testid", "btn-rest-skip");
    skipBtn.textContent = "Skip Rest";
    skipBtn.addEventListener("click", () => actions.onSkip());

    panel.append(grid, skipBtn);
  }

  containerEl.replaceChildren(panel);
  return true;
}

/**
 * Tier 1 surgical 200ms tick update — updates ONLY clock text and SVG stroke-dashoffset.
 */
export function patchRestOverlayTick(containerEl, restState, nowMs = Date.now()) {
  if (!containerEl || !restState) {
    return;
  }
  const displayEl = containerEl.querySelector('[data-testid="rest-timer-display"]');
  if (displayEl) {
    const nextText = formatRestClock(restState, nowMs);
    if (displayEl.textContent !== nextText) {
      displayEl.textContent = nextText;
    }
  }
  const ringEl = containerEl.querySelector('[data-testid="rest-timer-progress-ring"]');
  if (ringEl) {
    const ratio = getProgressRatio(restState, nowMs);
    const dashOffset = REST_RING_CIRCUMFERENCE * (1 - ratio);
    const nextOffset = dashOffset.toFixed(2);
    if (ringEl.getAttribute("stroke-dashoffset") !== nextOffset) {
      ringEl.setAttribute("stroke-dashoffset", nextOffset);
    }
    const nextProgress = ratio.toFixed(3);
    if (ringEl.dataset.progress !== nextProgress) {
      ringEl.dataset.progress = nextProgress;
    }
  }
}

export function patchRestOverlaySound(containerEl, soundEnabled) {
  if (!containerEl) return;
  const muteBtn = containerEl.querySelector('[data-testid="btn-rest-mute-toggle"]');
  if (muteBtn) {
    muteBtn.setAttribute("aria-pressed", String(!soundEnabled));
    muteBtn.textContent = soundEnabled ? "Chime: On" : "Chime: Muted";
  }
}
