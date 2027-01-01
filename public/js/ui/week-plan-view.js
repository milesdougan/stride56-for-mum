import { getDayCompletionCounts, isDayComplete } from "./week-strip.js";

/**
 * Full 7-day Masters Runner Weekly Plan view with two-step Swap Days
 * and Masters Spacing Coach Guardrail warning banner.
 */
export function createWeekPlanView({
  days,
  profile,
  serverState,
  swapUiState,
  actions,
}) {
  const { swapMode, selectedDayIdA, pendingUnsafeSwap } = swapUiState;

  const container = document.createElement("div");
  container.className = "screen-stack";

  // View Header + Swap Days Toggle
  const header = document.createElement("div");
  header.className = "view-header";

  const titleWrap = document.createElement("div");
  const h2 = document.createElement("h2");
  h2.className = "view-header__title";
  h2.textContent = "7-Day Training Plan";
  const sub = document.createElement("p");
  sub.className = "view-header__subtitle";
  sub.textContent = `${profile?.name || "Masters Runner Plan"} · ${
    (profile?.goalDistances || ["Half Marathon", "Marathon"]).join(" & ")
  }`;
  titleWrap.append(h2, sub);

  const swapBtn = document.createElement("button");
  swapBtn.type = "button";
  swapBtn.className = swapMode ? "btn btn--primary" : "btn btn--outline";
  swapBtn.setAttribute("data-testid", "btn-swap-days-mode");
  swapBtn.setAttribute("aria-pressed", String(Boolean(swapMode)));
  swapBtn.textContent = swapMode ? "Done Swapping" : "Swap Days";
  swapBtn.addEventListener("click", () => actions.onToggleSwapMode());

  header.append(titleWrap, swapBtn);
  container.append(header);

  if (swapMode) {
    const inst = document.createElement("div");
    inst.className = "swap-instruction";
    if (!selectedDayIdA) {
      inst.textContent =
        "Swap Mode: Tap the first day you want to move, then tap the day to trade slots with.";
    } else {
      const firstDay = days.find((d) => d.id === selectedDayIdA);
      inst.textContent = `Selected ${firstDay?.label || selectedDayIdA} (${
        firstDay?.title || ""
      }). Now tap a second day to swap slots.`;
    }
    container.append(inst);
  }

  // Masters Spacing Coach Guardrail Warning (when server returns requiresConfirmation: true)
  if (swapMode && pendingUnsafeSwap) {
    const warnBox = document.createElement("div");
    warnBox.className = "swap-warning-box";
    warnBox.setAttribute("data-testid", "swap-spacing-warning");
    warnBox.setAttribute("role", "alert");

    const warnHeading = document.createElement("strong");
    warnHeading.textContent = "Masters Recovery Spacing Warning";

    const warnMsg = document.createElement("p");
    warnMsg.textContent = pendingUnsafeSwap.spacingWarning;

    const btnRow = document.createElement("div");
    btnRow.className = "swap-warning-box__actions";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn--teal";
    cancelBtn.setAttribute("data-testid", "btn-swap-cancel");
    cancelBtn.textContent = "Keep Safe Schedule (Cancel)";
    cancelBtn.addEventListener("click", () => actions.onCancelUnsafeSwap());

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "btn btn--outline";
    confirmBtn.setAttribute("data-testid", "btn-swap-confirm");
    confirmBtn.textContent = "Confirm Swap Anyway";
    confirmBtn.addEventListener("click", () =>
      actions.onConfirmUnsafeSwap(pendingUnsafeSwap.dayIdA, pendingUnsafeSwap.dayIdB)
    );

    btnRow.append(cancelBtn, confirmBtn);
    warnBox.append(warnHeading, warnMsg, btnRow);
    container.append(warnBox);
  }

  // 7-Day Cards List
  const list = document.createElement("div");
  list.className = "plan-day-list";

  for (const day of days) {
    const completed = isDayComplete(day, serverState);
    const { done, total } = getDayCompletionCounts(day, serverState);
    const isSelectedForSwap = swapMode && selectedDayIdA === day.id;

    const card = document.createElement("article");
    card.className = "plan-day-card";
    card.setAttribute("data-testid", `plan-day-card-${day.id}`);
    card.dataset.dayId = day.id;
    card.dataset.category = day.primaryCategory;
    if (swapMode) card.classList.add("is-swap-selectable");
    if (isSelectedForSwap) card.classList.add("is-swap-selected");

    const top = document.createElement("div");
    top.className = "plan-day-card__top";

    const slot = document.createElement("span");
    slot.className = "plan-day-card__slot";
    slot.textContent = day.label;

    const pills = document.createElement("div");
    pills.className = "activity-card__badges";

    const catPill = document.createElement("span");
    catPill.className = "pill pill--category";
    catPill.dataset.category = day.primaryCategory;
    catPill.textContent = day.intensityLabel || day.primaryCategory;
    pills.append(catPill);

    if (completed) {
      const donePill = document.createElement("span");
      donePill.className = "pill pill--success";
      donePill.textContent = "Done ✓";
      pills.append(donePill);
    }

    top.append(slot, pills);

    const title = document.createElement("h3");
    title.className = "plan-day-card__title";
    title.textContent = day.title;

    const subtitle = document.createElement("p");
    subtitle.className = "view-header__subtitle";
    subtitle.textContent = day.subtitle;

    const footer = document.createElement("div");
    footer.className = "plan-day-card__footer";

    const meta = document.createElement("span");
    meta.className = "weekly-summary__sub";
    meta.textContent = day.isRestDay
      ? "Full Rest · 5 recovery checks"
      : `~${day.estimatedMinutes} min · ${day.rpeRange} · ${done}/${total} done`;

    const actionBtn = document.createElement("button");
    actionBtn.type = "button";
    if (swapMode) {
      actionBtn.className = isSelectedForSwap ? "btn btn--primary" : "btn btn--soft";
      actionBtn.textContent = isSelectedForSwap
        ? "Selected (Tap to Cancel)"
        : selectedDayIdA
        ? "Swap With This Day"
        : "Select to Swap";
      actionBtn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        actions.onSelectSwapDay(day.id);
      });
      card.addEventListener("click", () => actions.onSelectSwapDay(day.id));
    } else {
      actionBtn.className = "btn btn--outline";
      actionBtn.textContent = "Open Day →";
      actionBtn.addEventListener("click", () => actions.onOpenDay(day.id));
    }

    footer.append(meta, actionBtn);
    card.append(top, title, subtitle, footer);
    list.append(card);
  }

  container.append(list);

  // Coach Notes Summary Card
  if (profile?.coachNotes?.length) {
    const notesCard = document.createElement("section");
    notesCard.className = "card screen-stack";
    const nh = document.createElement("h3");
    nh.className = "activity-card__title";
    nh.textContent = "Masters Runner Coaching Principles";
    const ul = document.createElement("ul");
    ul.className = "form-cues-list";
    for (const note of profile.coachNotes) {
      const li = document.createElement("li");
      li.textContent = note;
      ul.append(li);
    }
    notesCard.append(nh, ul);
    container.append(notesCard);
  }

  return container;
}
