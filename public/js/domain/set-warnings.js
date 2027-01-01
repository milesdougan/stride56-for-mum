/**
 * Pure 4-Level Set Warning Engine, Confirmation Gates, Override Validator,
 * and Masters Day-Swap Spacing Guardrail (Stride50).
 *
 * Zero-dependency ES Module shared identically by the mobile PWA client and Node server.
 * Tailored for a female half-marathon & marathon runner.
 */

export const MIN_TARGET_SETS = 1;
export const MAX_TARGET_SETS = 10;

export const WARNING_CODES = Object.freeze({
  MAX_SAFE_EXCEEDED: "MAX_SAFE_EXCEEDED",
  OVER_SET_ACTIVE: "OVER_SET_ACTIVE",
  TARGET_ABOVE_SAFE: "TARGET_ABOVE_SAFE",
  FINAL_SET: "FINAL_SET",
  SINGLE_SET: "SINGLE_SET",
  TARGET_REACHED: "TARGET_REACHED",
  INCOMPLETE_SETS: "INCOMPLETE_SETS",
});

function clampInt(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function normalizePlanTargetSets(activityPlan) {
  const raw = activityPlan?.targetSets;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= MIN_TARGET_SETS) {
    return clampInt(raw, MIN_TARGET_SETS, MAX_TARGET_SETS);
  }
  return MIN_TARGET_SETS;
}

/**
 * Resolves the effective target sets for an activity, accounting for any valid
 * integer override (clamped to `[1..10]`) while safely ignoring corrupt overrides.
 */
export function resolveEffectiveTargetSets(activityState, activityPlan) {
  const planTarget = normalizePlanTargetSets(activityPlan);
  const override = activityState?.targetSetsOverride;

  if (override === null || override === undefined) {
    return planTarget;
  }
  if (typeof override === "number" && Number.isInteger(override)) {
    return clampInt(override, MIN_TARGET_SETS, MAX_TARGET_SETS);
  }
  return planTarget;
}

function normalizeMaxSafeSets(activityPlan, planTargetSets) {
  const raw = activityPlan?.maxSafeSets;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= MIN_TARGET_SETS) {
    return raw;
  }
  // Fall back to immutable planTargetSets (NEVER effectiveTargetSets) so raising an override
  // never silently raises the physiological safety ceiling.
  return planTargetSets;
}

function normalizeCompletedSets(activityState) {
  const raw = activityState?.completedSets;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.floor(raw);
}

function normalizeContext(activityState, activityPlan) {
  const planTargetSets = normalizePlanTargetSets(activityPlan);
  const effectiveTargetSets = resolveEffectiveTargetSets(activityState, activityPlan);
  const maxSafeSets = normalizeMaxSafeSets(activityPlan, planTargetSets);
  const completedSets = normalizeCompletedSets(activityState);
  const completed = activityState?.completed === true;
  const optional = activityPlan?.optional === true;
  const safetyNotes =
    typeof activityPlan?.safetyNotes === "string"
      ? activityPlan.safetyNotes.trim()
      : "";

  return {
    planTargetSets,
    effectiveTargetSets,
    maxSafeSets,
    completedSets,
    completed,
    optional,
    safetyNotes,
  };
}

function withSafetyNotes(safetyNotes, baseRationale) {
  return safetyNotes ? `${safetyNotes} ${baseRationale}` : baseRationale;
}

function createWarningItem(code, severity, title, message, rationale) {
  return Object.freeze({
    code,
    severity,
    title,
    message,
    rationale,
  });
}

function createTargetAboveSafeWarning(targetValue, safeCeiling, safetyNotes = "") {
  return createWarningItem(
    WARNING_CODES.TARGET_ABOVE_SAFE,
    "warning",
    "Target Exceeds Safe Ceiling",
    `Target (${targetValue} sets) exceeds recommended safe ceiling (${safeCeiling}) for marathon recovery.`,
    withSafetyNotes(
      safetyNotes,
      `Staying at or below ${safeCeiling} sets preserves clean form, tendon resilience, and fresh legs for half-marathon/marathon mileage.`
    )
  );
}

/**
 * Evaluates all applicable set-count warnings in strict priority order (1 -> 6):
 * 1. MAX_SAFE_EXCEEDED (danger)
 * 2. OVER_SET_ACTIVE (danger)
 * 3. TARGET_ABOVE_SAFE (warning)
 * 4. FINAL_SET (caution)
 * 5. SINGLE_SET (info)
 * 6. TARGET_REACHED (success)
 */
export function evaluateSetWarnings(activityState, activityPlan) {
  const {
    effectiveTargetSets,
    maxSafeSets,
    completedSets,
    completed,
    safetyNotes,
  } = normalizeContext(activityState, activityPlan);

  const warnings = [];

  // 1. MAX_SAFE_EXCEEDED (danger)
  if (completedSets > maxSafeSets) {
    warnings.push(
      createWarningItem(
        WARNING_CODES.MAX_SAFE_EXCEEDED,
        "danger",
        "Max Safe Set Cap Exceeded",
        `Safety Alert: ${completedSets} sets exceeds safe cap (${maxSafeSets}) for marathon recovery. Stop now to protect tendons and joints.`,
        withSafetyNotes(
          safetyNotes,
          "As tendon collagen remodeling takes longer; exceeding the safe set ceiling sharply elevates Achilles, knee, and hip overload risk across half-marathon and marathon training weeks."
        )
      )
    );
  }

  // 2. OVER_SET_ACTIVE (danger) — mutually exclusive with MAX_SAFE_EXCEEDED
  if (completedSets > effectiveTargetSets && completedSets <= maxSafeSets) {
    warnings.push(
      createWarningItem(
        WARNING_CODES.OVER_SET_ACTIVE,
        "danger",
        "Over Prescribed Sets",
        `Over Prescribed Sets (${completedSets}/${effectiveTargetSets}) — extra volume may elevate joint and tendon fatigue before your next run.`,
        withSafetyNotes(
          safetyNotes,
          "For a distance runner, adding extra sets beyond your target adds junk volume that increases DOMS and tendon strain without extra strength or bone-density gains."
        )
      )
    );
  }

  // 3. TARGET_ABOVE_SAFE (warning)
  if (effectiveTargetSets > maxSafeSets) {
    warnings.push(
      createTargetAboveSafeWarning(effectiveTargetSets, maxSafeSets, safetyNotes)
    );
  }

  // 4. FINAL_SET (caution)
  if (
    !completed &&
    effectiveTargetSets >= 2 &&
    completedSets === effectiveTargetSets - 1
  ) {
    warnings.push(
      createWarningItem(
        WARNING_CODES.FINAL_SET,
        "caution",
        "Final Prescribed Set",
        `Final Set (Set ${effectiveTargetSets} of ${effectiveTargetSets}) — focus on controlled form, breathing, and posture.`,
        withSafetyNotes(
          safetyNotes,
          "Prioritize controlled technique on your final set and stop early if fatigue breaks alignment—quality beats extra volume for joint and tendon health."
        )
      )
    );
  }

  // 5. SINGLE_SET (info)
  if (!completed && effectiveTargetSets === 1 && completedSets === 0) {
    warnings.push(
      createWarningItem(
        WARNING_CODES.SINGLE_SET,
        "info",
        "Single Prescribed Set",
        "1 Prescribed Set — focus on steady, quality execution.",
        withSafetyNotes(
          safetyNotes,
          "Calibrated as a single focused effort to build aerobic endurance, mobility, or tendon resilience without unnecessary recovery load."
        )
      )
    );
  }

  // 6. TARGET_REACHED (success)
  if (!completed && completedSets === effectiveTargetSets) {
    warnings.push(
      createWarningItem(
        WARNING_CODES.TARGET_REACHED,
        "success",
        "Target Sets Reached",
        `All ${effectiveTargetSets} of ${effectiveTargetSets} sets completed — mark activity complete or stop timer to protect recovery.`,
        withSafetyNotes(
          safetyNotes,
          "Optimal training stimulus achieved for a distance runner; finishing at target protects bone and tendon adaptation for upcoming runs."
        )
      )
    );
  }

  return warnings;
}

/**
 * Confirmation gate invoked before incrementing completed sets (`+ Complete Set`).
 * Intercepts whenever `completedSets >= effectiveTargetSets`.
 */
export function checkCompleteSetAction(activityState, activityPlan) {
  const { effectiveTargetSets, maxSafeSets, completedSets, safetyNotes } =
    normalizeContext(activityState, activityPlan);

  if (completedSets < effectiveTargetSets) {
    return Object.freeze({
      requiresConfirm: false,
      gateType: null,
      warning: null,
    });
  }

  const nextCompletedSets = completedSets + 1;
  let warning;

  if (nextCompletedSets > maxSafeSets) {
    warning = createWarningItem(
      WARNING_CODES.MAX_SAFE_EXCEEDED,
      "danger",
      "Safety Alert — Exceeding Safe Set Limit",
      `Warning: Completing Set ${nextCompletedSets} exceeds your target (${effectiveTargetSets}) and safe ceiling (${maxSafeSets}) for marathon recovery. Extra sets increase tendon and joint overload risk.`,
      withSafetyNotes(
        safetyNotes,
        "As collagen repair slows, pushing past the safe set ceiling raises Achilles, knee, and hip strain that can derail half-marathon or marathon mileage."
      )
    );
  } else {
    warning = createWarningItem(
      WARNING_CODES.OVER_SET_ACTIVE,
      "danger",
      "Set Limit Warning — Protect Recovery",
      `Warning: Recommended ${effectiveTargetSets} ${
        effectiveTargetSets === 1 ? "set" : "sets"
      } already reached (${completedSets}/${effectiveTargetSets}). Adding Set ${nextCompletedSets} may elevate joint and tendon fatigue before your next run.`,
      withSafetyNotes(
        safetyNotes,
        "Stopping at your prescribed target delivers full strength and bone-density benefits while keeping legs fresh for distance running."
      )
    );
  }

  return Object.freeze({
    requiresConfirm: true,
    gateType: "OVER_SET",
    warning,
  });
}

/**
 * Confirmation gate invoked before marking an activity complete early.
 * Intercepts whenever `!optional && !completed && completedSets < effectiveTargetSets`.
 */
export function checkMarkCompleteAction(activityState, activityPlan) {
  const { effectiveTargetSets, completedSets, completed, optional, safetyNotes } =
    normalizeContext(activityState, activityPlan);

  if (optional || completed || completedSets >= effectiveTargetSets) {
    return Object.freeze({
      requiresConfirm: false,
      gateType: null,
      warning: null,
    });
  }

  const remaining = effectiveTargetSets - completedSets;

  return Object.freeze({
    requiresConfirm: true,
    gateType: "INCOMPLETE_SETS",
    warning: createWarningItem(
      WARNING_CODES.INCOMPLETE_SETS,
      "warning",
      "Incomplete Sets Warning",
      `Warning: Only ${completedSets} of ${effectiveTargetSets} prescribed ${
        effectiveTargetSets === 1 ? "set" : "sets"
      } completed (${remaining} remaining). Complete anyway?`,
      withSafetyNotes(
        safetyNotes,
        "Completing all prescribed sets builds consistent bone-density, tendon, and marathon durability—though stopping early is always appropriate if you feel sharp joint or tendon pain."
      )
    ),
  });
}

/**
 * Validates and clamps a user-provided target sets override (`[1..10]`) against
 * `maxSafeSets`, emitting `TARGET_ABOVE_SAFE` whenever the clamped value exceeds `maxSafeSets`.
 */
export function validateTargetSetsOverride(value, maxSafeSets) {
  const safeCeiling =
    typeof maxSafeSets === "number" &&
    Number.isInteger(maxSafeSets) &&
    maxSafeSets >= MIN_TARGET_SETS
      ? maxSafeSets
      : MAX_TARGET_SETS;

  let valid = false;
  let clamped = MIN_TARGET_SETS;

  if (typeof value === "number" && !Number.isNaN(value)) {
    if (value === Infinity) {
      valid = false;
      clamped = MAX_TARGET_SETS;
    } else if (value === -Infinity) {
      valid = false;
      clamped = MIN_TARGET_SETS;
    } else if (Number.isInteger(value)) {
      valid = value >= MIN_TARGET_SETS && value <= MAX_TARGET_SETS;
      clamped = clampInt(value, MIN_TARGET_SETS, MAX_TARGET_SETS);
    } else {
      valid = false;
      clamped = clampInt(Math.round(value), MIN_TARGET_SETS, MAX_TARGET_SETS);
    }
  }

  const warning =
    clamped > safeCeiling
      ? createTargetAboveSafeWarning(clamped, safeCeiling)
      : null;

  return Object.freeze({
    valid,
    clamped,
    warning,
  });
}

function isStrengthDay(day) {
  return Boolean(day && day.isRestDay !== true && day.primaryCategory === "strength");
}

function isLongRunDay(day) {
  if (!day || day.isRestDay === true) {
    return false;
  }
  if (
    Array.isArray(day.activities) &&
    day.activities.some((a) => a?.slug === "long-run-endurance")
  ) {
    return true;
  }
  if (day.isLongRun === true) {
    return true;
  }
  if (
    (!day.primaryCategory || day.primaryCategory === "running") &&
    typeof day.title === "string" &&
    /\blong\s+run\b/i.test(day.title)
  ) {
    return true;
  }
  if ((day.id === "sat" || day.id === "day-sat") && day.primaryCategory === "running") {
    return true;
  }
  return false;
}

/**
 * Masters Day-Swap Spacing Guardrail (circular 7-day topology):
 * Simulates swapping `dayIdA` and `dayIdB` without mutating `days` and warns if:
 *  (a) two strength days land <48 hours apart (adjacent slots, including Sun -> Mon wrap), or
 *  (b) a strength day lands immediately before the Long Run day (wherever it sits).
 */
export function checkDaySwapSpacing(days, dayIdA, dayIdB) {
  if (
    !Array.isArray(days) ||
    days.length < 2 ||
    typeof dayIdA !== "string" ||
    typeof dayIdB !== "string" ||
    dayIdA.length === 0 ||
    dayIdB.length === 0 ||
    dayIdA === dayIdB
  ) {
    return Object.freeze({ safe: true, warning: null });
  }

  const idxA = days.findIndex((d) => d?.id === dayIdA);
  const idxB = days.findIndex((d) => d?.id === dayIdB);
  if (idxA === -1 || idxB === -1) {
    return Object.freeze({ safe: true, warning: null });
  }

  const simulated = days.slice();
  const tmp = simulated[idxA];
  simulated[idxA] = simulated[idxB];
  simulated[idxB] = tmp;

  const n = simulated.length;
  const strengthIndices = [];
  for (let i = 0; i < n; i += 1) {
    if (isStrengthDay(simulated[i])) {
      strengthIndices.push(i);
    }
  }

  let hasAdjacentStrength = false;
  for (let a = 0; a < strengthIndices.length && !hasAdjacentStrength; a += 1) {
    for (let b = a + 1; b < strengthIndices.length; b += 1) {
      const linearDiff = strengthIndices[b] - strengthIndices[a];
      const circularDiff = Math.min(linearDiff, n - linearDiff);
      if (circularDiff === 1) {
        hasAdjacentStrength = true;
        break;
      }
    }
  }

  let hasStrengthBeforeLongRun = false;
  for (let i = 0; i < n; i += 1) {
    if (isLongRunDay(simulated[i])) {
      const prevIdx = (i - 1 + n) % n;
      if (isStrengthDay(simulated[prevIdx])) {
        hasStrengthBeforeLongRun = true;
        break;
      }
    }
  }

  if (hasAdjacentStrength && hasStrengthBeforeLongRun) {
    return Object.freeze({
      safe: false,
      warning:
        "Masters Spacing Guardrail: Placing two strength sessions less than 48 hours apart limits bone and tendon remodeling, and scheduling strength the day before your Long Run can fatigue your legs on long mileage.",
    });
  }

  if (hasAdjacentStrength) {
    return Object.freeze({
      safe: false,
      warning:
        "Masters Spacing Guardrail: Placing two strength sessions less than 48 hours apart limits bone and tendon remodeling. Keep at least 48 hours between strength days.",
    });
  }

  if (hasStrengthBeforeLongRun) {
    return Object.freeze({
      safe: false,
      warning:
        "Masters Spacing Guardrail: Scheduling a strength session the day before your Long Run can fatigue your legs and increase Achilles and joint strain on long mileage.",
    });
  }

  return Object.freeze({ safe: true, warning: null });
}
