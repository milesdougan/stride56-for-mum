/**
 * Serene Botanical Sage Friday Rest Day view with persisted 5-item recovery checklist,
 * readiness feeling selector, notes, Log Rest Day Complete, and optional fri-1 mobility card.
 */

const FEELING_OPTIONS = [
  { id: "fresh", label: "Fresh" },
  { id: "normal", label: "Normal" },
  { id: "sore", label: "Sore" },
  { id: "fatigued", label: "Fatigued" },
];

export function createRestDayView({
  day,
  restDayState,
  optionalActivityCardEl,
  actions,
}) {
  const state = restDayState || {
    checkedItemIds: [],
    feeling: null,
    notes: "",
    completed: false,
  };
  const checkedSet = new Set(state.checkedItemIds || []);
  const config = day.restDayConfig || {
    recoveryHeadline: day.title,
    rationale: day.whyTodayMatters,
    checklistItems: [],
  };

  const section = document.createElement("section");
  section.className = "rest-day-view";
  section.setAttribute("data-testid", "rest-day-view");
  section.setAttribute("aria-label", "Scheduled Full Rest Day");

  // Hero Card
  const hero = document.createElement("div");
  hero.className = "rest-day-hero";

  const heroTop = document.createElement("div");
  heroTop.className = "rest-day-hero__top";

  const badgeSlot = document.createElement("div");
  badgeSlot.className = "activity-card__badges";
  badgeSlot.setAttribute("data-rest-badges", "");

  const dayPill = document.createElement("span");
  dayPill.className = "pill pill--category";
  dayPill.dataset.category = "rest";
  dayPill.textContent = `${day.label} · Full Rest Day`;
  badgeSlot.append(dayPill);

  if (state.completed) {
    const doneBadge = document.createElement("span");
    doneBadge.className = "pill pill--success";
    doneBadge.setAttribute("data-testid", "rest-day-completed-badge");
    doneBadge.textContent = "Rest Day Logged ✓";
    badgeSlot.append(doneBadge);
  }

  heroTop.append(badgeSlot);

  const headline = document.createElement("h2");
  headline.className = "rest-day-hero__title";
  headline.textContent = config.recoveryHeadline;

  const rationale = document.createElement("p");
  rationale.className = "rest-day-hero__rationale";
  rationale.textContent = config.rationale;

  const tip = document.createElement("p");
  tip.className = "today-hero__why";
  tip.dataset.category = "rest";
  tip.textContent = day.coachTip;

  hero.append(heroTop, headline, rationale, tip);

  // Recovery Checklist Card
  const checklistCard = document.createElement("div");
  checklistCard.className = "card screen-stack";

  const clHeading = document.createElement("h3");
  clHeading.className = "activity-card__title";
  clHeading.textContent = "Recovery & Pre-Long-Run Checklist";

  const clList = document.createElement("div");
  clList.className = "rest-checklist";

  for (const item of config.checklistItems || []) {
    const isChecked = checkedSet.has(item.id);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rest-checklist-item";
    btn.setAttribute("role", "checkbox");
    btn.setAttribute("aria-checked", String(isChecked));
    btn.setAttribute("data-testid", `rest-checklist-item-${item.id}`);
    btn.dataset.itemId = item.id;

    const box = document.createElement("span");
    box.className = "rest-checklist-item__box";
    box.setAttribute("aria-hidden", "true");
    box.textContent = isChecked ? "✓" : "";

    const textWrap = document.createElement("span");
    textWrap.className = "rest-checklist-item__text";

    const label = document.createElement("span");
    label.className = "rest-checklist-item__label";
    label.textContent = item.label;

    const detail = document.createElement("span");
    detail.className = "rest-checklist-item__detail";
    detail.textContent = item.detail;

    textWrap.append(label, detail);
    btn.append(box, textWrap);

    btn.addEventListener("click", () => {
      actions.onToggleChecklistItem(day.id, item.id);
    });

    clList.append(btn);
  }

  checklistCard.append(clHeading, clList);

  // Readiness Feeling + Notes + Complete Button Card
  const checkInCard = document.createElement("div");
  checkInCard.className = "card screen-stack";

  const feelingTitle = document.createElement("h3");
  feelingTitle.className = "activity-card__title";
  feelingTitle.textContent = "How Does Your Body Feel Today?";

  const feelingGroup = document.createElement("div");
  feelingGroup.className = "feeling-grid";
  feelingGroup.setAttribute("role", "radiogroup");
  feelingGroup.setAttribute("aria-label", "How does your body feel today?");

  for (const opt of FEELING_OPTIONS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "feeling-btn";
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", String(state.feeling === opt.id));
    btn.setAttribute("data-testid", `rest-feeling-${opt.id}`);
    btn.textContent = opt.label;
    btn.addEventListener("click", () => {
      actions.onSelectFeeling(day.id, opt.id);
    });
    feelingGroup.append(btn);
  }

  const notesLabel = document.createElement("label");
  notesLabel.className = "target-sets-editor__label";
  notesLabel.setAttribute("for", "rest-day-notes-field");
  notesLabel.textContent = "Recovery Notes (sleep, tendon check, fueling)";

  const notesArea = document.createElement("textarea");
  notesArea.id = "rest-day-notes-field";
  notesArea.className = "rest-notes-input";
  notesArea.setAttribute("data-testid", "rest-day-notes");
  notesArea.setAttribute("aria-label", "Rest day recovery notes");
  notesArea.maxLength = 1000;
  notesArea.rows = 3;
  notesArea.placeholder = "e.g., 8h sleep, Achilles calm, hydration flask ready for tomorrow's long run…";
  notesArea.value = state.notes || "";

  let notesDebounceId = null;
  let lastDispatchedNotes = state.notes || "";
  const flushNotes = () => {
    if (notesDebounceId !== null) {
      clearTimeout(notesDebounceId);
      notesDebounceId = null;
    }
    if (!notesArea.isConnected) {
      return;
    }
    const value = notesArea.value;
    if (notesArea.dataset.notesFlushing === "true" && value === lastDispatchedNotes) {
      return;
    }
    lastDispatchedNotes = value;
    notesArea.dataset.notesFlushing = "true";
    actions.onUpdateNotes(day.id, value);
  };
  notesArea.addEventListener("input", () => {
    notesArea.dataset.notesDirty = "true";
    if (notesDebounceId !== null) clearTimeout(notesDebounceId);
    notesDebounceId = setTimeout(() => {
      notesDebounceId = null;
      if (!notesArea.isConnected) {
        return;
      }
      const value = notesArea.value;
      lastDispatchedNotes = value;
      notesArea.dataset.notesFlushing = "true";
      actions.onUpdateNotes(day.id, value);
    }, 350);
  });
  notesArea.addEventListener("change", flushNotes);
  notesArea.addEventListener("blur", flushNotes);

  const completeBtn = document.createElement("button");
  completeBtn.type = "button";
  completeBtn.className = "btn btn--rest-cta btn--lg btn--full";
  completeBtn.setAttribute("data-testid", "btn-rest-day-complete");
  completeBtn.setAttribute("aria-pressed", String(Boolean(state.completed)));
  completeBtn.textContent = state.completed
    ? "Rest Day Logged ✓ (Undo)"
    : "Log Rest Day Complete";
  completeBtn.addEventListener("click", () => {
    if (notesDebounceId !== null) {
      clearTimeout(notesDebounceId);
      notesDebounceId = null;
    }
    lastDispatchedNotes = notesArea.value;
    notesArea.dataset.notesFlushing = "true";
    actions.onToggleRestDayComplete(day.id, notesArea.value);
  });

  checkInCard.append(feelingTitle, feelingGroup, notesLabel, notesArea, completeBtn);

  // Optional Mobility Section (fri-1)
  const optionalSection = document.createElement("div");
  optionalSection.className = "rest-optional-section";

  const optHeader = document.createElement("div");
  optHeader.className = "rest-optional-header";

  const optHeadingWrap = document.createElement("div");
  const optHeading = document.createElement("h3");
  optHeading.className = "activity-card__title";
  optHeading.textContent = "Optional Gentle Decompression";
  const optSub = document.createElement("p");
  optSub.className = "view-header__subtitle";
  optSub.textContent = "100% optional — skipping never counts against your weekly progress.";
  optHeadingWrap.append(optHeading, optSub);

  const guidedBtn = document.createElement("button");
  guidedBtn.type = "button";
  guidedBtn.className = "btn btn--outline";
  guidedBtn.setAttribute("data-testid", "btn-start-guided");
  guidedBtn.textContent = "Guide Optional Mobility (5 min)";
  guidedBtn.addEventListener("click", () => actions.onStartGuided(day.id));

  optHeader.append(optHeadingWrap, guidedBtn);
  optionalSection.append(optHeader);

  if (optionalActivityCardEl) {
    optionalSection.append(optionalActivityCardEl);
  }

  section.append(hero, checklistCard, checkInCard, optionalSection);
  return section;
}

/**
 * Tier 2 surgical in-place patch for Friday Rest Day (preserves textarea focus & video!).
 */
export function patchRestDayView(viewEl, { day, restDayState, hasPendingNotes = false }) {
  if (!viewEl || !day) return;
  const state = restDayState || {
    checkedItemIds: [],
    feeling: null,
    notes: "",
    completed: false,
  };
  const checkedSet = new Set(state.checkedItemIds || []);

  // Completed badge
  const badgeSlot = viewEl.querySelector("[data-rest-badges]");
  if (badgeSlot) {
    const existingBadge = badgeSlot.querySelector('[data-testid="rest-day-completed-badge"]');
    if (state.completed && !existingBadge) {
      const doneBadge = document.createElement("span");
      doneBadge.className = "pill pill--success";
      doneBadge.setAttribute("data-testid", "rest-day-completed-badge");
      doneBadge.textContent = "Rest Day Logged ✓";
      badgeSlot.append(doneBadge);
    } else if (!state.completed && existingBadge) {
      existingBadge.remove();
    }
  }

  // Checklist items
  for (const item of day.restDayConfig?.checklistItems || []) {
    const btn = viewEl.querySelector(`[data-testid="rest-checklist-item-${item.id}"]`);
    if (!btn) continue;
    const isChecked = checkedSet.has(item.id);
    btn.setAttribute("aria-checked", String(isChecked));
    const box = btn.querySelector(".rest-checklist-item__box");
    if (box) {
      box.textContent = isChecked ? "✓" : "";
    }
  }

  // Feeling buttons
  for (const opt of FEELING_OPTIONS) {
    const btn = viewEl.querySelector(`[data-testid="rest-feeling-${opt.id}"]`);
    if (btn) {
      btn.setAttribute("aria-checked", String(state.feeling === opt.id));
    }
  }

  // Notes (never clobber active typing, dirty edits, or queued note saves!)
  const notesArea = viewEl.querySelector('[data-testid="rest-day-notes"]');
  if (
    notesArea &&
    !hasPendingNotes &&
    notesArea.dataset.notesDirty !== "true" &&
    document.activeElement !== notesArea
  ) {
    notesArea.value = state.notes || "";
  }

  // Complete button
  const completeBtn = viewEl.querySelector('[data-testid="btn-rest-day-complete"]');
  if (completeBtn) {
    completeBtn.setAttribute("aria-pressed", String(Boolean(state.completed)));
    completeBtn.textContent = state.completed
      ? "Rest Day Logged ✓ (Undo)"
      : "Log Rest Day Complete";
  }
}
