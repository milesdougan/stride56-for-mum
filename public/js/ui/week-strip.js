/**
 * Runna-inspired Mon–Sun colored-dot week strip, shared Weekly Progress Summary,
 * and Today Hero card.
 */

export function formatRecordedSummary(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  if (safe === 0) {
    return "0 min";
  }
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  if (mins === 0) {
    return `0m ${String(rem).padStart(2, "0")}s`;
  }
  if (rem === 0) {
    return `${mins} min`;
  }
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

export function isDayComplete(day, serverState) {
  if (!day || !serverState) {
    return false;
  }
  if (day.isRestDay) {
    return Boolean(serverState.restDays?.[day.id]?.completed);
  }
  const required = (day.activities || []).filter((act) => !act.optional);
  if (required.length === 0) {
    return false;
  }
  const dayActs = serverState.activities?.[day.id] || {};
  return required.every((act) => Boolean(dayActs[act.id]?.completed));
}

export function getDayCompletionCounts(day, serverState) {
  if (!day || !serverState) {
    return { done: 0, total: 0 };
  }
  if (day.isRestDay) {
    const done = serverState.restDays?.[day.id]?.completed ? 1 : 0;
    return { done, total: 1 };
  }
  const required = (day.activities || []).filter((act) => !act.optional);
  const dayActs = serverState.activities?.[day.id] || {};
  let done = 0;
  for (const act of required) {
    if (dayActs[act.id]?.completed) {
      done += 1;
    }
  }
  return { done, total: required.length };
}

function getDayDots(day) {
  const cats = [day.primaryCategory];
  for (const sec of day.secondaryCategories || []) {
    if (!cats.includes(sec) && cats.length < 3) {
      cats.push(sec);
    }
  }
  return cats;
}

export function createWeeklySummaryElement(summary = {}, { variant = "compact" } = {}) {
  const completionPercent = Math.max(
    0,
    Math.min(100, Math.round(Number(summary.completionPercent) || 0))
  );
  const totalRecordedSeconds = Math.max(
    0,
    Math.floor(Number(summary.totalRecordedSeconds) || 0)
  );
  const totalSetsLogged = Math.max(0, Math.floor(Number(summary.totalSetsLogged) || 0));
  const completedDays = Math.max(0, Math.floor(Number(summary.completedDays) || 0));
  const totalDays = Math.max(1, Math.floor(Number(summary.totalDays) || 7));

  const section = document.createElement("section");
  section.className = `weekly-summary weekly-summary--${variant}`;
  section.setAttribute("data-testid", "weekly-progress-summary");
  section.setAttribute("aria-label", "Weekly Training Summary");

  const header = document.createElement("div");
  header.className = "weekly-summary__header";

  const title = document.createElement("h2");
  title.className = "weekly-summary__title";
  title.textContent = variant === "expanded" ? "This Week's Training" : "Weekly Progress";

  const sub = document.createElement("span");
  sub.className = "weekly-summary__sub";
  sub.setAttribute("data-summary-days", "");
  sub.textContent = `${completedDays}/${totalDays} days complete`;

  header.append(title, sub);

  const grid = document.createElement("div");
  grid.className = "weekly-summary__grid";

  const kpiPct = document.createElement("div");
  kpiPct.className = "summary-kpi";
  const pctVal = document.createElement("span");
  pctVal.className = "summary-kpi__value";
  pctVal.setAttribute("data-testid", "weekly-completion-percent");
  pctVal.textContent = `${completionPercent}%`;
  const pctLabel = document.createElement("span");
  pctLabel.className = "summary-kpi__label";
  pctLabel.textContent = "Complete";
  kpiPct.append(pctVal, pctLabel);

  const kpiTime = document.createElement("div");
  kpiTime.className = "summary-kpi";
  const timeVal = document.createElement("span");
  timeVal.className = "summary-kpi__value";
  timeVal.setAttribute("data-testid", "weekly-recorded-minutes");
  timeVal.dataset.recordedSeconds = String(totalRecordedSeconds);
  timeVal.textContent = formatRecordedSummary(totalRecordedSeconds);
  const timeLabel = document.createElement("span");
  timeLabel.className = "summary-kpi__label";
  timeLabel.textContent = "Recorded";
  kpiTime.append(timeVal, timeLabel);

  const kpiSets = document.createElement("div");
  kpiSets.className = "summary-kpi";
  const setsVal = document.createElement("span");
  setsVal.className = "summary-kpi__value";
  setsVal.setAttribute("data-testid", "weekly-sets-logged");
  setsVal.textContent = String(totalSetsLogged);
  const setsLabel = document.createElement("span");
  setsLabel.className = "summary-kpi__label";
  setsLabel.textContent = "Sets Logged";
  kpiSets.append(setsVal, setsLabel);

  grid.append(kpiPct, kpiTime, kpiSets);

  const track = document.createElement("div");
  track.className = "weekly-summary__track";
  track.setAttribute("aria-hidden", "true");
  const fill = document.createElement("div");
  fill.className = "weekly-summary__fill";
  fill.setAttribute("data-summary-fill", "");
  fill.style.width = `${completionPercent}%`;
  track.append(fill);

  section.append(header, grid, track);
  return section;
}

export function patchWeeklySummaryElement(rootEl, summary = {}) {
  if (!rootEl) {
    return;
  }
  const completionPercent = Math.max(
    0,
    Math.min(100, Math.round(Number(summary.completionPercent) || 0))
  );
  const totalRecordedSeconds = Math.max(
    0,
    Math.floor(Number(summary.totalRecordedSeconds) || 0)
  );
  const totalSetsLogged = Math.max(0, Math.floor(Number(summary.totalSetsLogged) || 0));
  const completedDays = Math.max(0, Math.floor(Number(summary.completedDays) || 0));
  const totalDays = Math.max(1, Math.floor(Number(summary.totalDays) || 7));

  const pctEl = rootEl.querySelector('[data-testid="weekly-completion-percent"]');
  if (pctEl) {
    pctEl.textContent = `${completionPercent}%`;
  }
  const timeEl = rootEl.querySelector('[data-testid="weekly-recorded-minutes"]');
  if (timeEl) {
    timeEl.dataset.recordedSeconds = String(totalRecordedSeconds);
    timeEl.textContent = formatRecordedSummary(totalRecordedSeconds);
  }
  const setsEl = rootEl.querySelector('[data-testid="weekly-sets-logged"]');
  if (setsEl) {
    setsEl.textContent = String(totalSetsLogged);
  }
  const daysEl = rootEl.querySelector("[data-summary-days]");
  if (daysEl) {
    daysEl.textContent = `${completedDays}/${totalDays} days complete`;
  }
  const fillEl = rootEl.querySelector("[data-summary-fill]");
  if (fillEl) {
    fillEl.style.width = `${completionPercent}%`;
  }
}

export function createWeekStripElement({
  days,
  selectedDayId,
  serverState,
  onSelectDay,
}) {
  const strip = document.createElement("div");
  strip.className = "week-strip";
  strip.setAttribute("data-testid", "week-strip");
  strip.setAttribute("role", "tablist");
  strip.setAttribute("aria-label", "Weekly Training Schedule");

  for (const day of days) {
    const isSelected = day.id === selectedDayId;
    const completed = isDayComplete(day, serverState);
    const { done, total } = getDayCompletionCounts(day, serverState);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "day-pill";
    if (isSelected) btn.classList.add("is-selected");
    if (day.isRestDay) btn.classList.add("is-rest-day");
    if (completed) btn.classList.add("is-completed");

    btn.setAttribute("data-testid", `day-tab-${day.id}`);
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(isSelected));
    btn.setAttribute(
      "aria-label",
      `${day.label}: ${day.title}${completed ? " (Completed)" : ""}`
    );
    btn.dataset.dayId = day.id;
    btn.dataset.slotIndex = String(day.dayIndex);

    const label = document.createElement("span");
    label.className = "day-pill__label";
    label.textContent = day.shortLabel;

    const dots = document.createElement("span");
    dots.className = "day-pill__dots";
    dots.setAttribute("aria-hidden", "true");
    for (const cat of getDayDots(day)) {
      const dot = document.createElement("span");
      dot.className = "day-pill__dot";
      dot.dataset.category = cat;
      dots.append(dot);
    }

    const status = document.createElement("span");
    status.className = "day-pill__status";
    status.setAttribute("data-day-status", "");
    if (completed) {
      status.textContent = "✓";
    } else if (day.isRestDay) {
      status.textContent = "Rest";
    } else if (done > 0) {
      status.textContent = `${done}/${total}`;
    } else {
      status.textContent = "·";
    }

    btn.append(label, dots, status);
    btn.addEventListener("click", () => onSelectDay(day.id));
    strip.append(btn);
  }

  return strip;
}

export function patchWeekStripElement(stripEl, { days, selectedDayId, serverState }) {
  if (!stripEl) {
    return;
  }
  for (const day of days) {
    const btn = stripEl.querySelector(`[data-testid="day-tab-${day.id}"]`);
    if (!btn) continue;
    const isSelected = day.id === selectedDayId;
    const completed = isDayComplete(day, serverState);
    const { done, total } = getDayCompletionCounts(day, serverState);

    btn.classList.toggle("is-selected", isSelected);
    btn.classList.toggle("is-completed", completed);
    btn.setAttribute("aria-selected", String(isSelected));
    btn.setAttribute(
      "aria-label",
      `${day.label}: ${day.title}${completed ? " (Completed)" : ""}`
    );

    const status = btn.querySelector("[data-day-status]");
    if (status) {
      if (completed) {
        status.textContent = "✓";
      } else if (day.isRestDay) {
        status.textContent = "Rest";
      } else if (done > 0) {
        status.textContent = `${done}/${total}`;
      } else {
        status.textContent = "·";
      }
    }
  }
}

export function createTodayHeroElement({ day, serverState, onStartGuided }) {
  const { done, total } = getDayCompletionCounts(day, serverState);
  const completed = isDayComplete(day, serverState);

  const hero = document.createElement("section");
  hero.className = "card today-hero";
  hero.dataset.category = day.primaryCategory;
  hero.setAttribute("aria-label", `${day.label} Workout Overview`);

  const eyebrow = document.createElement("div");
  eyebrow.className = "today-hero__eyebrow";

  const dayLabel = document.createElement("span");
  dayLabel.className = "today-hero__day";
  dayLabel.textContent = day.label;

  const catPill = document.createElement("span");
  catPill.className = "pill pill--category";
  catPill.dataset.category = day.primaryCategory;
  catPill.textContent = day.intensityLabel || day.primaryCategory;

  eyebrow.append(dayLabel, catPill);

  if (completed) {
    const donePill = document.createElement("span");
    donePill.className = "pill pill--success";
    donePill.setAttribute("data-hero-complete-pill", "");
    donePill.textContent = "Session Complete ✓";
    eyebrow.append(donePill);
  }

  const title = document.createElement("h2");
  title.className = "today-hero__title";
  title.textContent = day.title;

  const subtitle = document.createElement("p");
  subtitle.className = "today-hero__subtitle";
  subtitle.textContent = day.subtitle;

  const why = document.createElement("p");
  why.className = "today-hero__why";
  why.textContent = day.whyTodayMatters;

  const meta = document.createElement("div");
  meta.className = "today-hero__meta";

  const estPill = document.createElement("span");
  estPill.className = "pill pill--neutral";
  estPill.textContent = `~${day.estimatedMinutes} min`;

  const rpePill = document.createElement("span");
  rpePill.className = "pill pill--neutral";
  rpePill.textContent = day.rpeRange;

  const progressPill = document.createElement("span");
  progressPill.className = "pill pill--neutral";
  progressPill.setAttribute("data-hero-progress", "");
  progressPill.textContent = `${done}/${total} activities done`;

  meta.append(estPill, rpePill, progressPill);

  const cta = document.createElement("button");
  cta.type = "button";
  cta.className = "btn btn--primary btn--lg btn--full today-hero__cta";
  cta.setAttribute("data-testid", "btn-start-guided");
  cta.textContent =
    done > 0 && done < total ? "Resume Guided Session" : "Start Guided Session";
  cta.addEventListener("click", () => onStartGuided(day.id));

  hero.append(eyebrow, title, subtitle, why, meta, cta);
  return hero;
}

export function patchTodayHeroElement(heroEl, { day, serverState }) {
  if (!heroEl || !day || day.isRestDay) {
    return;
  }
  const { done, total } = getDayCompletionCounts(day, serverState);
  const completed = isDayComplete(day, serverState);

  const eyebrow = heroEl.querySelector(".today-hero__eyebrow");
  if (eyebrow) {
    const existingPill = eyebrow.querySelector("[data-hero-complete-pill]");
    if (completed && !existingPill) {
      const donePill = document.createElement("span");
      donePill.className = "pill pill--success";
      donePill.setAttribute("data-hero-complete-pill", "");
      donePill.textContent = "Session Complete ✓";
      eyebrow.append(donePill);
    } else if (!completed && existingPill) {
      existingPill.remove();
    }
  }

  const progressPill = heroEl.querySelector("[data-hero-progress]");
  if (progressPill) {
    progressPill.textContent = `${done}/${total} activities done`;
  }
  const cta = heroEl.querySelector('[data-testid="btn-start-guided"]');
  if (cta) {
    cta.textContent =
      done > 0 && done < total ? "Resume Guided Session" : "Start Guided Session";
  }
}
