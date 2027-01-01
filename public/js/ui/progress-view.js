import { formatDuration } from "../domain/timer.js";
import { resolveEffectiveTargetSets } from "../domain/set-warnings.js";
import { createWeeklySummaryElement } from "./week-strip.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const PILLAR_RING_R = 36;
const PILLAR_RING_C = 2 * Math.PI * PILLAR_RING_R;

const PILLAR_META = [
  { key: "runs", label: "Runs", color: "#E05A3F", track: "#FDEEEB" },
  { key: "strength", label: "Strength & Core", color: "#1F5E66", track: "#E6F2F3" },
  { key: "balance", label: "Balance", color: "#3B5BDB", track: "#EBF0FE" },
  { key: "yogaRest", label: "Yoga & Rest", color: "#3E7C59", track: "#EAF4EE" },
];

function formatTimestamp(isoString) {
  if (!isoString) return "";
  try {
    const dt = new Date(isoString);
    if (Number.isNaN(dt.getTime())) return "";
    return dt.toLocaleString(undefined, {
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function createPillarRingCard({ label, done, total, color, track }) {
  const safeTotal = Math.max(1, Number(total) || 1);
  const safeDone = Math.max(0, Math.min(safeTotal, Number(done) || 0));
  const ratio = safeDone / safeTotal;
  const dashOffset = PILLAR_RING_C * (1 - ratio);

  const card = document.createElement("div");
  card.className = "pillar-ring-card";

  const wrap = document.createElement("div");
  wrap.className = "pillar-ring-wrap";

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 92 92");
  svg.setAttribute("width", "92");
  svg.setAttribute("height", "92");
  svg.setAttribute("aria-hidden", "true");

  const bgCircle = document.createElementNS(SVG_NS, "circle");
  bgCircle.setAttribute("cx", "46");
  bgCircle.setAttribute("cy", "46");
  bgCircle.setAttribute("r", String(PILLAR_RING_R));
  bgCircle.setAttribute("fill", "none");
  bgCircle.setAttribute("stroke", track);
  bgCircle.setAttribute("stroke-width", "8");

  const fgCircle = document.createElementNS(SVG_NS, "circle");
  fgCircle.setAttribute("cx", "46");
  fgCircle.setAttribute("cy", "46");
  fgCircle.setAttribute("r", String(PILLAR_RING_R));
  fgCircle.setAttribute("fill", "none");
  fgCircle.setAttribute("stroke", color);
  fgCircle.setAttribute("stroke-width", "8");
  fgCircle.setAttribute("stroke-linecap", "round");
  fgCircle.setAttribute("transform", "rotate(-90 46 46)");
  fgCircle.setAttribute("stroke-dasharray", PILLAR_RING_C.toFixed(2));
  fgCircle.setAttribute("stroke-dashoffset", dashOffset.toFixed(2));

  svg.append(bgCircle, fgCircle);

  const valueEl = document.createElement("span");
  valueEl.className = "pillar-ring-value";
  valueEl.textContent = `${safeDone}/${safeTotal}`;

  wrap.append(svg, valueEl);

  const labelEl = document.createElement("span");
  labelEl.className = "pillar-ring-label";
  labelEl.textContent = label;

  card.append(wrap, labelEl);
  return card;
}

export function createProgressView({ serverState, days, isStandalone = false, actions }) {
  const summary = serverState.summary || {};
  const pillars = summary.pillars || {};
  const sessionLogs = serverState.sessionLogs || [];

  const container = document.createElement("div");
  container.className = "screen-stack";

  // Shared Weekly Progress Summary (uniquely mounted here while Progress tab is active)
  container.append(createWeeklySummaryElement(summary, { variant: "expanded" }));

  // 4 Tactile SVG Pillar Progress Rings (denominators read dynamically from serverState.summary.pillars)
  const ringsSection = document.createElement("section");
  ringsSection.className = "screen-stack";
  ringsSection.setAttribute("aria-label", "Weekly Pillar Progress");

  const ringsGrid = document.createElement("div");
  ringsGrid.className = "rings-grid";

  for (const meta of PILLAR_META) {
    const pillarData = pillars[meta.key] || { done: 0, total: 1 };
    ringsGrid.append(
      createPillarRingCard({
        label: meta.label,
        done: pillarData.done,
        total: pillarData.total,
        color: meta.color,
        track: meta.track,
      })
    );
  }
  ringsSection.append(ringsGrid);
  container.append(ringsSection);

  // Set-Safety Compliance Check
  let overSetActivities = 0;
  for (const day of days || []) {
    const dayActs = serverState.activities?.[day.id] || {};
    for (const act of day.activities || []) {
      const st = dayActs[act.id];
      if (!st) continue;
      const effectiveTarget = resolveEffectiveTargetSets(st, act);
      if (st.completedSets > effectiveTarget || st.completedSets > act.maxSafeSets) {
        overSetActivities += 1;
      }
    }
  }

  const safetyCard = document.createElement("section");
  safetyCard.className = "card";
  const safetyTitle = document.createElement("h3");
  safetyTitle.className = "activity-card__title";
  safetyTitle.textContent = "Tendon & Volume Safety Check";
  const safetyBody = document.createElement("p");
  safetyBody.className = "view-header__subtitle";
  safetyBody.style.marginTop = "6px";
  safetyBody.textContent =
    overSetActivities === 0
      ? "All logged sets are within your recovery caps, ideal for marathon durability and tendon remodeling."
      : `${overSetActivities} ${
          overSetActivities === 1 ? "activity has" : "activities have"
        } extra sets beyond target this week. Prioritize sleep, protein, and Friday's full rest day.`;
  safetyCard.append(safetyTitle, safetyBody);
  container.append(safetyCard);

  // Chronological Recorded Session History
  const historyCard = document.createElement("section");
  historyCard.className = "card screen-stack";

  const histTitle = document.createElement("h3");
  histTitle.className = "activity-card__title";
  histTitle.textContent = `Recorded Session History (${sessionLogs.length})`;

  const listEl = document.createElement("ul");
  listEl.className = "history-list";
  listEl.setAttribute("data-testid", "history-log-list");
  listEl.setAttribute("aria-label", "Recorded Session History");

  if (sessionLogs.length === 0) {
    const emptyLi = document.createElement("li");
    emptyLi.className = "history-empty";
    emptyLi.textContent =
      "No timed sessions logged yet. Start any live timer on Today's workout and tap Stop & Save to log it here.";
    listEl.append(emptyLi);
  } else {
    for (const entry of sessionLogs) {
      const li = document.createElement("li");
      li.className = "history-entry";
      li.setAttribute("data-testid", "history-log-entry");
      li.dataset.logId = entry.id;
      li.dataset.category = entry.category || "running";

      const info = document.createElement("div");
      info.className = "history-entry__info";

      const titleEl = document.createElement("span");
      titleEl.className = "history-entry__title";
      titleEl.textContent = entry.activityTitle || entry.activityId;

      const metaEl = document.createElement("span");
      metaEl.className = "history-entry__meta";
      const timeLabel = formatTimestamp(entry.endedAt || entry.loggedAt);
      const setsText = `${entry.setsCompletedAtLog ?? 0} ${
        entry.setsCompletedAtLog === 1 ? "set" : "sets"
      }`;
      metaEl.textContent = `${formatDuration(entry.durationSeconds)} · ${setsText}${
        timeLabel ? ` · ${timeLabel}` : ""
      }`;

      info.append(titleEl, metaEl);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn--danger-outline";
      delBtn.setAttribute("data-testid", `btn-delete-log-${entry.id}`);
      delBtn.setAttribute("aria-label", `Delete logged session for ${entry.activityTitle}`);
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => actions.onDeleteSessionLog(entry.id));

      li.append(info, delBtn);
      listEl.append(li);
    }
  }

  historyCard.append(histTitle, listEl);
  container.append(historyCard);

  // Backup & Transfer Card (supports standalone on-device keepsake portability)
  if (typeof actions.onExportBackup === "function") {
    const backupCard = document.createElement("section");
    backupCard.className = "card reset-card";
    backupCard.setAttribute("data-testid", "backup-transfer-card");

    const backupTitle = document.createElement("h3");
    backupTitle.className = "activity-card__title";
    backupTitle.textContent = "Backup & Transfer Progress";

    const backupDesc = document.createElement("p");
    backupDesc.className = "view-header__subtitle";
    backupDesc.textContent = isStandalone
      ? "Saved privately on this phone (Standalone Mode). Export a backup file anytime to keep or move your history to a new phone."
      : "Export a snapshot of your current week's progress, sets, and recorded sessions as a portable JSON file.";

    const btnRow = document.createElement("div");
    btnRow.style.display = "flex";
    btnRow.style.flexWrap = "wrap";
    btnRow.style.gap = "10px";

    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "btn btn--outline btn--lg";
    exportBtn.style.flex = "1 1 140px";
    exportBtn.setAttribute("data-testid", "btn-export-backup");
    exportBtn.textContent = "Export Backup";
    exportBtn.addEventListener("click", () => actions.onExportBackup());
    btnRow.append(exportBtn);

    if (isStandalone && typeof actions.onImportBackup === "function") {
      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.accept = "application/json,.json";
      fileInput.hidden = true;
      fileInput.setAttribute("data-testid", "input-import-backup");
      fileInput.addEventListener("change", () => {
        const file = fileInput.files && fileInput.files[0];
        fileInput.value = "";
        if (file) {
          actions.onImportBackup(file);
        }
      });

      const importBtn = document.createElement("button");
      importBtn.type = "button";
      importBtn.className = "btn btn--outline btn--lg";
      importBtn.style.flex = "1 1 140px";
      importBtn.setAttribute("data-testid", "btn-import-backup");
      importBtn.textContent = "Import Backup";
      importBtn.addEventListener("click", () => fileInput.click());
      btnRow.append(importBtn, fileInput);
    }

    backupCard.append(backupTitle, backupDesc, btnRow);
    container.append(backupCard);
  }

  // Reset Week Progress Card
  const resetCard = document.createElement("section");
  resetCard.className = "card reset-card";

  const resetTitle = document.createElement("h3");
  resetTitle.className = "activity-card__title";
  resetTitle.textContent = "Start a Fresh Training Week";

  const resetDesc = document.createElement("p");
  resetDesc.className = "view-header__subtitle";
  resetDesc.textContent =
    "Clears completed sets, recorded session logs, rest-day check-ins, and any day swaps while preserving your sound and playback preferences.";

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "btn btn--danger-outline btn--lg btn--full";
  resetBtn.setAttribute("data-testid", "btn-reset-week");
  resetBtn.textContent = "Reset Week Progress";
  resetBtn.addEventListener("click", () => actions.onRequestResetWeek());

  resetCard.append(resetTitle, resetDesc, resetBtn);
  container.append(resetCard);

  return container;
}

export function renderResetWeekDialog(modalRootEl, { onCancel, onConfirm }) {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  const dialog = document.createElement("div");
  dialog.className = "modal-card modal-card--danger";
  dialog.setAttribute("data-testid", "dialog-reset-week");
  dialog.setAttribute("role", "alertdialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "reset-week-dialog-title");

  const header = document.createElement("div");
  header.className = "modal-card__header";

  const title = document.createElement("h2");
  title.id = "reset-week-dialog-title";
  title.className = "modal-card__title";
  title.textContent = "Reset Entire Training Week?";

  header.append(title);

  const msg = document.createElement("p");
  msg.textContent =
    "This clears all completed activities, sets, live timers, rest-day logs, session history, and day swaps back to a clean Monday–Sunday week.";

  const actions = document.createElement("div");
  actions.className = "modal-actions";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn--teal btn--lg btn--full";
  cancelBtn.setAttribute("data-testid", "btn-reset-week-cancel");
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", () => onCancel());

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "btn btn--danger btn--lg btn--full";
  confirmBtn.setAttribute("data-testid", "btn-reset-week-confirm");
  confirmBtn.textContent = "Confirm Reset";
  confirmBtn.addEventListener("click", () => onConfirm());

  actions.append(cancelBtn, confirmBtn);
  dialog.append(header, msg, actions);
  backdrop.append(dialog);
  modalRootEl.replaceChildren(backdrop);
  cancelBtn.focus();
}
