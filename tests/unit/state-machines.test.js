import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  TIMER_STATUS,
  MIN_SAVE_DURATION_MS,
  MAX_STALE_SNAPSHOT_MS,
  MAX_SESSION_DURATION_SECONDS,
  getActivityKey,
  createTimerState,
  normalizeTimerState,
  getElapsedMs,
  getActivityElapsedMs,
  formatDuration,
  startTimer,
  pauseTimer,
  resumeTimer,
  canStopAndSave,
  stopAndSaveTimer,
  resetTimer,
  serializeTimer,
  hydrateTimer,
} from "../../public/js/domain/timer.js";

import {
  MIN_REST_MS,
  MAX_REST_MS,
  REST_STEP_MS,
  REST_STATUS,
  REST_KIND,
  createRestState,
  didRestJustComplete,
  getRemainingMs,
  getProgressRatio,
  startRest,
  tickRest,
  pauseRest,
  resumeRest,
  adjustRest,
  skipRest,
  dismissRest,
  coordinateRestAndActivity,
} from "../../public/js/domain/rest-timer.js";

import {
  MIN_TARGET_SETS,
  MAX_TARGET_SETS,
  WARNING_CODES,
  resolveEffectiveTargetSets,
  evaluateSetWarnings,
  checkCompleteSetAction,
  checkMarkCompleteAction,
  validateTargetSetsOverride,
  checkDaySwapSpacing,
} from "../../public/js/domain/set-warnings.js";

// ---------------------------------------------------------------------------
// Test Helpers & Self-Contained Contract 1 Fixtures (Zero Dependency on M1)
// ---------------------------------------------------------------------------

function createFakeClock(startMs = 1_767_139_200_000) {
  let current = startMs;
  return {
    now: () => current,
    advance: (deltaMs) => {
      current += deltaMs;
      return current;
    },
    set: (ms) => {
      current = ms;
      return current;
    },
  };
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    if (!Object.isFrozen(value)) {
      Object.freeze(value);
    }
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PLAN_GOBLET_SQUAT = Object.freeze({
  id: "mon-3",
  slug: "goblet-squat",
  title: "Dumbbell Goblet Squat",
  category: "strength",
  setType: "sets",
  targetSets: 3,
  warnAtSet: 3,
  maxSafeSets: 4,
  restSeconds: 90,
  optional: false,
  safetyNotes: "Keep chest proud and knees tracking over toes.",
});

const PLAN_SIDE_PLANK = Object.freeze({
  id: "mon-7",
  slug: "side-plank-leg-lift",
  title: "Side Plank with Top Leg Lift",
  category: "core",
  setType: "sets",
  targetSets: 2,
  warnAtSet: 2,
  maxSafeSets: 3,
  restSeconds: 45,
  optional: false,
  safetyNotes: "Stack hips vertically without lumbar sag.",
});

const PLAN_EASY_RUN = Object.freeze({
  id: "tue-3",
  slug: "easy-base-run",
  title: "Easy Base Run",
  category: "running",
  setType: "continuous",
  targetSets: 1,
  warnAtSet: 1,
  maxSafeSets: 1,
  restSeconds: 0,
  optional: false,
  safetyNotes: "Keep conversational Zone 2 effort.",
});

const PLAN_LONG_RUN = Object.freeze({
  id: "sat-3",
  slug: "long-run-endurance",
  title: "Weekend Long Run",
  category: "running",
  setType: "sets",
  targetSets: 4,
  warnAtSet: 4,
  maxSafeSets: 5,
  restSeconds: 60,
  optional: false,
  safetyNotes: "Take 60s walk + hydration breaks between 18-minute blocks.",
});

const PLAN_OPTIONAL_WALL = Object.freeze({
  id: "fri-1",
  slug: "legs-up-wall",
  title: "Legs-Up-The-Wall Recovery",
  category: "yoga",
  setType: "continuous",
  targetSets: 1,
  warnAtSet: 1,
  maxSafeSets: 2,
  restSeconds: 0,
  optional: true,
  safetyNotes: "Completely optional gentle venous return.",
});

const PLAN_MINIMAL_NO_MAX = Object.freeze({
  id: "x-1",
  targetSets: 3,
});

const FIXTURE_DAYS = deepFreeze([
  {
    id: "mon",
    dayIndex: 0,
    title: "Strength & Core A: Bone & Tendon Power",
    primaryCategory: "strength",
    isRestDay: false,
    activities: [{ id: "mon-3", slug: "goblet-squat" }],
  },
  {
    id: "tue",
    dayIndex: 1,
    title: "Easy Base Run + Balance & Coordination",
    primaryCategory: "running",
    isRestDay: false,
    activities: [{ id: "tue-3", slug: "easy-base-run" }],
  },
  {
    id: "wed",
    dayIndex: 2,
    title: "Quality Run: Controlled Tempo & Strides",
    primaryCategory: "running",
    isRestDay: false,
    activities: [{ id: "wed-3", slug: "tempo-stride-run" }],
  },
  {
    id: "thu",
    dayIndex: 3,
    title: "Strength & Balance B: Hip, Soleus & Core",
    primaryCategory: "strength",
    isRestDay: false,
    activities: [{ id: "thu-3", slug: "reverse-lunge-knee-drive" }],
  },
  {
    id: "fri",
    dayIndex: 4,
    title: "Full Rest & Tendon Remodeling Day",
    primaryCategory: "rest",
    isRestDay: true,
    activities: [{ id: "fri-1", slug: "legs-up-wall" }],
  },
  {
    id: "sat",
    dayIndex: 5,
    title: "Weekend Long Run (Half / Marathon Base)",
    primaryCategory: "running",
    isRestDay: false,
    activities: [{ id: "sat-3", slug: "long-run-endurance" }],
  },
  {
    id: "sun",
    dayIndex: 6,
    title: "Runner's Restorative Yoga & Mobility",
    primaryCategory: "yoga",
    isRestDay: false,
    isRecoveryDay: true,
    activities: [{ id: "sun-1", slug: "cat-cow-thread-needle" }],
  },
]);

// ===========================================================================
// SUITE 1: Live Activity Timer (`public/js/domain/timer.js`) — T1 through T42
// ===========================================================================

describe("timer.js — Live Activity Timer State Machine (T1–T42)", () => {
  it("T1: createTimerState returns exact 8-field IDLE defaults with distinct references and canonical constants", () => {
    assert.deepStrictEqual(TIMER_STATUS, {
      IDLE: "IDLE",
      RUNNING: "RUNNING",
      PAUSED: "PAUSED",
    });
    assert.strictEqual(MIN_SAVE_DURATION_MS, 1_000);
    assert.strictEqual(MAX_STALE_SNAPSHOT_MS, 86_400_000);
    assert.strictEqual(MAX_SESSION_DURATION_SECONDS, 43_200);

    const s1 = createTimerState();
    const s2 = createTimerState();
    assert.deepStrictEqual(s1, {
      dayId: null,
      activityId: null,
      status: "IDLE",
      startedAtMs: null,
      accumulatedMs: 0,
      firstStartedAtIso: null,
      pausedByRest: false,
      drafts: {},
    });
    assert.notStrictEqual(s1, s2);
    assert.notStrictEqual(s1.drafts, s2.drafts);
  });

  it("T2: deepFreeze inputs never throw or mutate across every timer.js function", () => {
    const s0 = deepFreeze(createTimerState());
    const s1 = deepFreeze(startTimer(s0, "mon", "mon-3", 10_000));
    const s2 = deepFreeze(startTimer(s1, "mon", "mon-4", 15_000));
    const s3 = deepFreeze(pauseTimer(s2, 20_000, { byRest: true }));
    const s4 = deepFreeze(resumeTimer(s3, 25_000, { fromRest: true }));

    assert.strictEqual(getElapsedMs(s4, 27_000), 7_000);
    assert.strictEqual(getActivityElapsedMs(s4, "mon", "mon-3", 27_000), 5_000);
    assert.strictEqual(canStopAndSave(s4, 27_000), true);
    assert.strictEqual(typeof serializeTimer(s4), "string");

    const saved = stopAndSaveTimer(s4, 27_000);
    assert.strictEqual(saved.savedEntry.durationSeconds, 7);
    assert.strictEqual(s4.status, "RUNNING");

    const reset = resetTimer(s4);
    assert.strictEqual(reset.status, "IDLE");
    assert.strictEqual(s4.status, "RUNNING");
    assert.deepStrictEqual(Object.keys(s4.drafts), [getActivityKey("mon", "mon-3")]);
  });

  it("T3: getElapsedMs returns 0 for IDLE, corrupted IDLE, null, undefined, and unknown status", () => {
    assert.strictEqual(getElapsedMs(createTimerState(), 50_000), 0);
    assert.strictEqual(
      getElapsedMs({ ...createTimerState(), accumulatedMs: 5_000 }, 50_000),
      0
    );
    assert.strictEqual(getElapsedMs(null, 50_000), 0);
    assert.strictEqual(getElapsedMs(undefined, 50_000), 0);
    assert.strictEqual(getElapsedMs({ status: "BOGUS", accumulatedMs: 9_000 }, 50_000), 0);
  });

  it("T4: getElapsedMs computes exact wall-clock elapsed for RUNNING including epoch-zero startedAtMs=0", () => {
    const runningZero = startTimer(createTimerState(), "mon", "mon-3", 0);
    assert.strictEqual(runningZero.startedAtMs, 0);
    assert.strictEqual(getElapsedMs(runningZero, 0), 0);
    assert.strictEqual(getElapsedMs(runningZero, 2_500), 2_500);

    const paused = pauseTimer(runningZero, 2_500);
    const resumed = resumeTimer(paused, 10_000);
    assert.strictEqual(getElapsedMs(resumed, 14_250), 6_750);
  });

  it("T5: getElapsedMs returns frozen accumulatedMs for PAUSED regardless of advancing nowMs", () => {
    const running = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const paused = pauseTimer(running, 6_500);
    assert.strictEqual(getElapsedMs(paused, 6_500), 5_500);
    assert.strictEqual(getElapsedMs(paused, 999_999_999), 5_500);
  });

  it("T6: simulated mobile screen sleep (45 min jump, zero ticks) yields exact 2_700_000 ms", () => {
    const s = startTimer(createTimerState(), "sat", "sat-3", 1_000);
    assert.strictEqual(getElapsedMs(s, 1_000 + 45 * 60 * 1000), 2_700_000);
  });

  it("T7: NTP backward-clock jump never decreases elapsed below accumulatedMs", () => {
    const running = {
      ...createTimerState(),
      dayId: "mon",
      activityId: "mon-3",
      status: "RUNNING",
      startedAtMs: 10_000,
      accumulatedMs: 5_000,
      firstStartedAtIso: new Date(5_000).toISOString(),
    };
    assert.strictEqual(getElapsedMs(running, 8_000), 5_000);
  });

  it("T8: explicit non-finite/non-number/negative nowMs returns safe accumulatedMs (never wall-clock Date.now() or NaN)", () => {
    const running = {
      ...createTimerState(),
      dayId: "mon",
      activityId: "mon-3",
      status: "RUNNING",
      startedAtMs: 10_000,
      accumulatedMs: 4_321,
      firstStartedAtIso: new Date(5_000).toISOString(),
    };
    for (const badNow of [NaN, Infinity, -Infinity, -1_000, null, "5000"]) {
      assert.strictEqual(
        getElapsedMs(running, badNow),
        4_321,
        `Expected safe base for nowMs=${String(badNow)}`
      );
    }
    // Omitted nowMs defaults to Date.now()
    const recent = startTimer(createTimerState(), "mon", "mon-3", Date.now() - 2_000);
    assert.ok(getElapsedMs(recent) >= 1_900);
  });

  it("T9: getActivityElapsedMs returns active live ms, background draft ms, and 0 for untouched activities", () => {
    const s1 = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const s2 = startTimer(s1, "mon", "mon-4", 6_000); // mon-3 draft = 5000ms
    assert.strictEqual(getActivityElapsedMs(s2, "mon", "mon-4", 9_000), 3_000);
    assert.strictEqual(getActivityElapsedMs(s2, "mon", "mon-3", 9_000), 5_000);
    assert.strictEqual(getActivityElapsedMs(s2, "mon", "mon-5", 9_000), 0);
    assert.strictEqual(getActivityElapsedMs(null, "mon", "mon-3", 9_000), 0);
    assert.strictEqual(getActivityElapsedMs(s2, "", "mon-3", 9_000), 0);
  });

  it("T10: formatDuration handles zero, -0, negative, and invalid inputs cleanly", () => {
    for (const bad of [0, -0, -1, -999, NaN, Infinity, -Infinity, null, undefined, "30"]) {
      assert.strictEqual(formatDuration(bad), "00:00", `Failed for ${String(bad)}`);
    }
  });

  it("T11: formatDuration uses strict floor for fractional seconds", () => {
    assert.strictEqual(formatDuration(0.1), "00:00");
    assert.strictEqual(formatDuration(0.999), "00:00");
    assert.strictEqual(formatDuration(1.9), "00:01");
    assert.strictEqual(formatDuration(59.999), "00:59");
    assert.strictEqual(formatDuration(3599.999), "59:59");
  });

  it("T12: formatDuration formats sub-hour MM:SS boundaries accurately", () => {
    assert.strictEqual(formatDuration(1), "00:01");
    assert.strictEqual(formatDuration(9), "00:09");
    assert.strictEqual(formatDuration(10), "00:10");
    assert.strictEqual(formatDuration(59), "00:59");
    assert.strictEqual(formatDuration(60), "01:00");
    assert.strictEqual(formatDuration(605), "10:05");
    assert.strictEqual(formatDuration(3599), "59:59");
  });

  it("T13: formatDuration formats hour+ H:MM:SS boundaries accurately", () => {
    assert.strictEqual(formatDuration(3600), "1:00:00");
    assert.strictEqual(formatDuration(3661), "1:01:01");
    assert.strictEqual(formatDuration(4320), "1:12:00");
    assert.strictEqual(formatDuration(36000), "10:00:00");
    assert.strictEqual(formatDuration(86400), "24:00:00");
  });

  it("T14: startTimer from IDLE at epoch t=0 initializes RUNNING with epoch ISO", () => {
    const s = startTimer(createTimerState(), "mon", "mon-1", 0);
    assert.deepStrictEqual(s, {
      dayId: "mon",
      activityId: "mon-1",
      status: "RUNNING",
      startedAtMs: 0,
      accumulatedMs: 0,
      firstStartedAtIso: "1970-01-01T00:00:00.000Z",
      pausedByRest: false,
      drafts: {},
    });
  });

  it("T15: startTimer on same already-RUNNING activity is an idempotent no-op", () => {
    const s1 = startTimer(createTimerState(), "mon", "mon-3", 5_000);
    const s2 = startTimer(s1, "mon", "mon-3", 12_000);
    assert.strictEqual(s2, s1);
    assert.strictEqual(s2.startedAtMs, 5_000);
  });

  it("T16: startTimer on same PAUSED activity (manual or byRest) resumes cleanly and clears pausedByRest", () => {
    const s1 = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const pausedManual = pauseTimer(s1, 4_000, { byRest: false });
    const resumedManual = startTimer(pausedManual, "mon", "mon-3", 10_000);
    assert.strictEqual(resumedManual.status, "RUNNING");
    assert.strictEqual(resumedManual.startedAtMs, 10_000);
    assert.strictEqual(resumedManual.accumulatedMs, 3_000);
    assert.strictEqual(resumedManual.firstStartedAtIso, s1.firstStartedAtIso);
    assert.strictEqual(resumedManual.pausedByRest, false);

    const pausedByRest = pauseTimer(s1, 4_000, { byRest: true });
    assert.strictEqual(pausedByRest.pausedByRest, true);
    const resumedFromRest = startTimer(pausedByRest, "mon", "mon-3", 20_000);
    assert.strictEqual(resumedFromRest.status, "RUNNING");
    assert.strictEqual(resumedFromRest.pausedByRest, false);
    assert.strictEqual(resumedFromRest.accumulatedMs, 3_000);
  });

  it("T17: switching RUNNING(A) -> startTimer(B) saves A draft and starts B at 0", () => {
    const a = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const b = startTimer(a, "mon", "mon-4", 8_500);
    assert.strictEqual(b.dayId, "mon");
    assert.strictEqual(b.activityId, "mon-4");
    assert.strictEqual(b.status, "RUNNING");
    assert.strictEqual(b.accumulatedMs, 0);
    assert.strictEqual(b.startedAtMs, 8_500);
    assert.deepStrictEqual(b.drafts[getActivityKey("mon", "mon-3")], {
      accumulatedMs: 7_500,
      firstStartedAtIso: a.firstStartedAtIso,
    });
    assert.strictEqual(Object.hasOwn(b.drafts, getActivityKey("mon", "mon-4")), false);
  });

  it("T18: switching PAUSED(A) -> startTimer(B) saves A frozen accumulatedMs and starts B", () => {
    const a = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const pausedA = pauseTimer(a, 5_000);
    const b = startTimer(pausedA, "mon", "mon-4", 20_000);
    assert.deepStrictEqual(b.drafts[getActivityKey("mon", "mon-3")], {
      accumulatedMs: 4_000,
      firstStartedAtIso: a.firstStartedAtIso,
    });
    assert.strictEqual(b.activityId, "mon-4");
    assert.strictEqual(b.accumulatedMs, 0);
  });

  it("T19: round-trip switching A(5s) -> B(7s) -> A(3s) restores A draft and maintains Invariant I4", () => {
    const a1 = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const b1 = startTimer(a1, "mon", "mon-4", 6_000); // A = 5s
    const a2 = startTimer(b1, "mon", "mon-3", 13_000); // B = 7s

    assert.strictEqual(a2.activityId, "mon-3");
    assert.strictEqual(a2.accumulatedMs, 5_000);
    assert.strictEqual(a2.firstStartedAtIso, a1.firstStartedAtIso);
    assert.strictEqual(Object.hasOwn(a2.drafts, getActivityKey("mon", "mon-3")), false);
    assert.deepStrictEqual(a2.drafts[getActivityKey("mon", "mon-4")], {
      accumulatedMs: 7_000,
      firstStartedAtIso: b1.firstStartedAtIso,
    });
    assert.strictEqual(getElapsedMs(a2, 16_000), 8_000);
  });

  it("T20: switching across 3 activities A -> B -> C preserves both A and B drafts", () => {
    const a = startTimer(createTimerState(), "mon", "mon-1", 0);
    const b = startTimer(a, "mon", "mon-2", 2_000);
    const c = startTimer(b, "mon", "mon-3", 5_000);
    assert.strictEqual(c.drafts[getActivityKey("mon", "mon-1")].accumulatedMs, 2_000);
    assert.strictEqual(c.drafts[getActivityKey("mon", "mon-2")].accumulatedMs, 3_000);
    assert.strictEqual(Object.hasOwn(c.drafts, getActivityKey("mon", "mon-3")), false);
  });

  it("T21: startTimer with invalid IDs is a safe no-op returning unchanged state", () => {
    const idle = createTimerState();
    for (const [d, a] of [
      ["", "mon-1"],
      ["   ", "mon-1"],
      ["mon", ""],
      ["mon", "   "],
      [null, "mon-1"],
      ["mon", undefined],
      [123, "mon-1"],
    ]) {
      assert.strictEqual(startTimer(idle, d, a, 1_000), idle);
    }
  });

  it("T22: multiple sub-second pause/resume spans accumulate exact ms with zero truncation drift", () => {
    const clock = createFakeClock(10_000);
    let s = startTimer(createTimerState(), "mon", "mon-3", clock.now());
    clock.advance(400);
    s = pauseTimer(s, clock.now());
    clock.advance(5_000);
    s = resumeTimer(s, clock.now());
    clock.advance(400);
    s = pauseTimer(s, clock.now());
    clock.advance(2_000);
    s = resumeTimer(s, clock.now());
    clock.advance(300);

    assert.strictEqual(getElapsedMs(s, clock.now()), 1_100);
    assert.strictEqual(canStopAndSave(s, clock.now()), true);
  });

  it("T23: pauseTimer on IDLE is an idempotent no-op", () => {
    const idle = createTimerState();
    assert.strictEqual(pauseTimer(idle, 5_000), idle);
    assert.strictEqual(pauseTimer(idle, 5_000, { byRest: true }), idle);
  });

  it("T24: pauseTimer on RUNNING distinguishes manual pause vs rest auto-pause", () => {
    const running = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const manual = pauseTimer(running, 4_000, { byRest: false });
    assert.strictEqual(manual.status, "PAUSED");
    assert.strictEqual(manual.accumulatedMs, 3_000);
    assert.strictEqual(manual.startedAtMs, null);
    assert.strictEqual(manual.pausedByRest, false);

    const byRest = pauseTimer(running, 4_000, { byRest: true });
    assert.strictEqual(byRest.status, "PAUSED");
    assert.strictEqual(byRest.accumulatedMs, 3_000);
    assert.strictEqual(byRest.pausedByRest, true);
  });

  it("T25: pauseTimer({ byRest: true }) on manually PAUSED timer never hijacks pausedByRest", () => {
    const running = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const manual = pauseTimer(running, 4_000, { byRest: false });
    const afterRest = pauseTimer(manual, 6_000, { byRest: true });
    assert.strictEqual(afterRest, manual);
    assert.strictEqual(afterRest.pausedByRest, false);
  });

  it("T26: pauseTimer({ byRest: false }) on rest-paused timer clears pausedByRest to false", () => {
    const running = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const byRest = pauseTimer(running, 4_000, { byRest: true });
    const manualOverride = pauseTimer(byRest, 6_000, { byRest: false });
    assert.strictEqual(manualOverride.status, "PAUSED");
    assert.strictEqual(manualOverride.pausedByRest, false);
    assert.strictEqual(manualOverride.accumulatedMs, 3_000);
    // Repeated manual pause is idempotent
    assert.strictEqual(pauseTimer(manualOverride, 7_000, { byRest: false }), manualOverride);
  });

  it("T27: resumeTimer({ fromRest: true }) resumes ONLY when pausedByRest === true", () => {
    const running = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const manual = pauseTimer(running, 4_000, { byRest: false });
    assert.strictEqual(resumeTimer(manual, 10_000, { fromRest: true }), manual);

    const byRest = pauseTimer(running, 4_000, { byRest: true });
    const resumed = resumeTimer(byRest, 10_000, { fromRest: true });
    assert.strictEqual(resumed.status, "RUNNING");
    assert.strictEqual(resumed.startedAtMs, 10_000);
    assert.strictEqual(resumed.pausedByRest, false);
  });

  it("T28: resumeTimer({ fromRest: false }) resumes both manual-paused and rest-paused timers", () => {
    const running = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const manual = pauseTimer(running, 4_000, { byRest: false });
    const byRest = pauseTimer(running, 4_000, { byRest: true });

    const r1 = resumeTimer(manual, 8_000, { fromRest: false });
    const r2 = resumeTimer(byRest, 8_000, { fromRest: false });
    assert.strictEqual(r1.status, "RUNNING");
    assert.strictEqual(r1.pausedByRest, false);
    assert.strictEqual(r2.status, "RUNNING");
    assert.strictEqual(r2.pausedByRest, false);
  });

  it("T29: resumeTimer on IDLE or already RUNNING is an idempotent no-op", () => {
    const idle = createTimerState();
    assert.strictEqual(resumeTimer(idle, 5_000), idle);
    const running = startTimer(idle, "mon", "mon-3", 2_000);
    assert.strictEqual(resumeTimer(running, 9_000), running);
    assert.strictEqual(resumeTimer(running, 9_000, { fromRest: true }), running);
  });

  it("T30: pauseTimer and resumeTimer accept options=null and options=undefined without throwing", () => {
    const running = startTimer(createTimerState(), "mon", "mon-3", 1_000);
    const paused = pauseTimer(running, 2_000, null);
    assert.strictEqual(paused.status, "PAUSED");
    assert.strictEqual(paused.pausedByRest, false);

    const resumed = resumeTimer(paused, 3_000, null);
    assert.strictEqual(resumed.status, "RUNNING");

    const paused2 = pauseTimer(resumed, 4_000, undefined);
    const resumed2 = resumeTimer(paused2, 5_000, undefined);
    assert.strictEqual(resumed2.status, "RUNNING");
  });

  it("T31: canStopAndSave enforces exact 1000ms threshold across IDLE, RUNNING, and PAUSED", () => {
    const idle = createTimerState();
    assert.strictEqual(canStopAndSave(idle, 5_000), false);

    const running = startTimer(idle, "mon", "mon-3", 1_000);
    assert.strictEqual(canStopAndSave(running, 1_000), false);
    assert.strictEqual(canStopAndSave(running, 1_999), false);
    assert.strictEqual(canStopAndSave(running, 2_000), true);

    const pausedShort = pauseTimer(running, 1_999);
    assert.strictEqual(canStopAndSave(pausedShort, 50_000), false);

    const pausedValid = pauseTimer(running, 2_000);
    assert.strictEqual(canStopAndSave(pausedValid, 50_000), true);
  });

  it("T32: stopAndSaveTimer returns MIN_DURATION_REQUIRED on IDLE and <1000ms without altering state", () => {
    const idle = createTimerState();
    const resIdle = stopAndSaveTimer(idle, 1_000);
    assert.strictEqual(resIdle.error, "MIN_DURATION_REQUIRED");
    assert.strictEqual(resIdle.nextState, idle);
    assert.strictEqual(resIdle.savedEntry, null);

    const running = startTimer(idle, "mon", "mon-3", 1_000);
    const resShort = stopAndSaveTimer(running, 1_999);
    assert.strictEqual(resShort.error, "MIN_DURATION_REQUIRED");
    assert.strictEqual(resShort.nextState, running);
    assert.strictEqual(resShort.savedEntry, null);
    assert.ok(resShort.message.length > 0);
  });

  it("T33: stopAndSaveTimer succeeds at >=1000ms (RUNNING & PAUSED) and preserves other activities' drafts", () => {
    const a = startTimer(createTimerState(), "mon", "mon-1", 1_000);
    const b = startTimer(a, "mon", "mon-3", 6_000); // mon-1 draft = 5000ms

    const resRunning = stopAndSaveTimer(b, 9_750); // mon-3 = 3750ms -> 3s
    assert.strictEqual(resRunning.error, undefined);
    assert.strictEqual(resRunning.nextState.status, "IDLE");
    assert.strictEqual(resRunning.nextState.dayId, null);
    assert.strictEqual(resRunning.nextState.activityId, null);
    assert.strictEqual(
      resRunning.nextState.drafts[getActivityKey("mon", "mon-1")].accumulatedMs,
      5_000
    );
    assert.strictEqual(
      Object.hasOwn(resRunning.nextState.drafts, getActivityKey("mon", "mon-3")),
      false
    );
    assert.deepStrictEqual(resRunning.savedEntry, {
      dayId: "mon",
      activityId: "mon-3",
      startedAt: new Date(6_000).toISOString(),
      endedAt: new Date(9_750).toISOString(),
      durationSeconds: 3,
      durationMs: 3_750,
    });

    // Also test saving from PAUSED
    const pausedB = pauseTimer(b, 8_200);
    const resPaused = stopAndSaveTimer(pausedB, 15_000);
    assert.strictEqual(resPaused.savedEntry.durationSeconds, 2);
    assert.strictEqual(resPaused.savedEntry.durationMs, 2_200);
    assert.strictEqual(resPaused.nextState.status, "IDLE");
  });

  it("T34: stopAndSaveTimer clamps extreme durationSeconds (> 43200) to MAX_SESSION_DURATION_SECONDS", () => {
    const staleRunning = startTimer(createTimerState(), "sat", "sat-3", 0);
    const hydratedStale = hydrateTimer(
      serializeTimer(staleRunning),
      MAX_STALE_SNAPSHOT_MS + 5_000
    );
    assert.strictEqual(hydratedStale.status, "PAUSED");
    assert.strictEqual(hydratedStale.accumulatedMs, MAX_STALE_SNAPSHOT_MS);

    const saved = stopAndSaveTimer(hydratedStale, MAX_STALE_SNAPSHOT_MS + 10_000);
    assert.strictEqual(saved.savedEntry.durationSeconds, MAX_SESSION_DURATION_SECONDS);
    assert.strictEqual(saved.savedEntry.durationMs, MAX_STALE_SNAPSHOT_MS);
  });

  it("T35: stopAndSaveTimer under NTP backward clock jump guarantees endedAt >= startedAt", () => {
    const s = startTimer(createTimerState(), "mon", "mon-3", 100_000);
    const paused = pauseTimer(s, 105_000);
    // Clock jumps backwards before Stop & Save
    const saved = stopAndSaveTimer(paused, 90_000);
    assert.strictEqual(saved.savedEntry.durationSeconds, 5);
    assert.ok(
      Date.parse(saved.savedEntry.endedAt) >= Date.parse(saved.savedEntry.startedAt),
      "endedAt must be >= startedAt"
    );
  });

  it("T36: resetTimer clears active RUNNING/PAUSED timer, preserves other drafts, and is idempotent on IDLE", () => {
    const a = startTimer(createTimerState(), "mon", "mon-1", 1_000);
    const b = startTimer(a, "mon", "mon-2", 4_000);
    const resetFromRunning = resetTimer(b);
    assert.strictEqual(resetFromRunning.status, "IDLE");
    assert.strictEqual(
      resetFromRunning.drafts[getActivityKey("mon", "mon-1")].accumulatedMs,
      3_000
    );
    assert.strictEqual(
      Object.hasOwn(resetFromRunning.drafts, getActivityKey("mon", "mon-2")),
      false
    );

    const pausedB = pauseTimer(b, 7_000);
    const resetFromPaused = resetTimer(pausedB);
    assert.strictEqual(resetFromPaused.status, "IDLE");
    assert.strictEqual(
      resetFromPaused.drafts[getActivityKey("mon", "mon-1")].accumulatedMs,
      3_000
    );

    const resetIdle = resetTimer(resetFromPaused);
    assert.deepStrictEqual(resetIdle, resetFromPaused);
  });

  it("T37: serializeTimer & hydrateTimer round-trip IDLE, RUNNING, PAUSED (both flags), drafts, and startedAtMs=0", () => {
    const states = [
      createTimerState(),
      startTimer(createTimerState(), "mon", "mon-1", 0), // epoch 0
      pauseTimer(startTimer(createTimerState(), "mon", "mon-3", 1_000), 5_000, {
        byRest: true,
      }),
      pauseTimer(
        startTimer(startTimer(createTimerState(), "mon", "mon-1", 1_000), "mon", "mon-2", 4_000),
        9_000,
        { byRest: false }
      ),
    ];

    for (const s of states) {
      const json = serializeTimer(s);
      const restored = hydrateTimer(json, 20_000);
      assert.deepStrictEqual(restored, s);
    }

    // serializeTimer handles null and circular extra properties without throwing
    assert.deepStrictEqual(hydrateTimer(serializeTimer(null), 1_000), createTimerState());
    const circular = { ...createTimerState() };
    circular.self = circular;
    assert.deepStrictEqual(hydrateTimer(serializeTimer(circular), 1_000), createTimerState());
  });

  it("T38: hydrateTimer accepts already-parsed plain objects with or without schemaVersion", () => {
    const base = pauseTimer(startTimer(createTimerState(), "mon", "mon-3", 1_000), 6_000);
    assert.deepStrictEqual(hydrateTimer({ ...base }, 10_000), base);
    assert.deepStrictEqual(hydrateTimer({ schemaVersion: 1, ...base }, 10_000), base);
  });

  it("T39: hydrateTimer safely returns clean IDLE for malformed, corrupt, or hostile inputs", () => {
    const hostileInputs = [
      null,
      undefined,
      "",
      "{bad json",
      "[]",
      "42",
      42,
      [],
      { status: "UNKNOWN" },
      { schemaVersion: 99, status: "IDLE" },
      {
        status: "RUNNING",
        dayId: "mon",
        activityId: "mon-1",
        startedAtMs: -100,
        accumulatedMs: 0,
      },
      {
        status: "PAUSED",
        dayId: "mon",
        activityId: "mon-1",
        startedAtMs: null,
        accumulatedMs: -50,
      },
      {
        status: "RUNNING",
        dayId: "",
        activityId: "mon-1",
        startedAtMs: 1_000,
        accumulatedMs: 0,
      },
    ];

    const expected = createTimerState();
    for (const input of hostileInputs) {
      assert.deepStrictEqual(hydrateTimer(input, 50_000), expected);
    }
  });

  it("T40: hydrateTimer neutralizes prototype-pollution keys in JSON drafts", () => {
    const payload = JSON.stringify({
      schemaVersion: 1,
      status: "IDLE",
      drafts: {
        ["__proto__"]: {
          accumulatedMs: 5_000,
          firstStartedAtIso: "2026-01-01T00:00:00.000Z",
        },
        constructor: {
          accumulatedMs: 5_000,
          firstStartedAtIso: "2026-01-01T00:00:00.000Z",
        },
        prototype: {
          accumulatedMs: 5_000,
          firstStartedAtIso: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    // Ensure raw JSON string literally includes "__proto__"
    const rawWithProto =
      '{"schemaVersion":1,"status":"IDLE","drafts":{"__proto__":{"accumulatedMs":5000,"firstStartedAtIso":"2026-01-01T00:00:00.000Z"},"constructor":{"accumulatedMs":5000,"firstStartedAtIso":"2026-01-01T00:00:00.000Z"}}}';
    const hydrated1 = hydrateTimer(rawWithProto, 10_000);
    const hydrated2 = hydrateTimer(payload, 10_000);

    assert.deepStrictEqual(hydrated1.drafts, {});
    assert.deepStrictEqual(hydrated2.drafts, {});
    assert.strictEqual(Object.prototype.accumulatedMs, undefined);
  });

  it("T41: hydrateTimer enforces exact 24h stale boundary (<=24h RUNNING, >24h auto-PAUSED & capped drafts)", () => {
    const startMs = 1_000_000;
    const running = startTimer(createTimerState(), "sat", "sat-3", startMs);
    const snap = serializeTimer(running);

    // Exact 24h inclusive stays RUNNING
    const atExact24h = hydrateTimer(snap, startMs + MAX_STALE_SNAPSHOT_MS);
    assert.strictEqual(atExact24h.status, "RUNNING");
    assert.strictEqual(
      getElapsedMs(atExact24h, startMs + MAX_STALE_SNAPSHOT_MS),
      MAX_STALE_SNAPSHOT_MS
    );

    // 24h + 1ms auto-pauses at 24h
    const over24h = hydrateTimer(snap, startMs + MAX_STALE_SNAPSHOT_MS + 1);
    assert.strictEqual(over24h.status, "PAUSED");
    assert.strictEqual(over24h.startedAtMs, null);
    assert.strictEqual(over24h.accumulatedMs, MAX_STALE_SNAPSHOT_MS);
    assert.strictEqual(over24h.pausedByRest, false);

    // accumulatedMs (20h) + spanMs (5h) = 25h > 24h auto-pauses at 24h
    const twentyHours = 20 * 3_600_000;
    const fiveHours = 5 * 3_600_000;
    const combinedOver = hydrateTimer(
      {
        dayId: "sat",
        activityId: "sat-3",
        status: "RUNNING",
        startedAtMs: startMs,
        accumulatedMs: twentyHours,
        firstStartedAtIso: new Date(startMs).toISOString(),
        pausedByRest: false,
        drafts: {},
      },
      startMs + fiveHours
    );
    assert.strictEqual(combinedOver.status, "PAUSED");
    assert.strictEqual(combinedOver.accumulatedMs, MAX_STALE_SNAPSHOT_MS);

    // PAUSED > 24h and drafts > 24h both cap at 24h
    const cappedPaused = hydrateTimer(
      {
        dayId: "sat",
        activityId: "sat-3",
        status: "PAUSED",
        startedAtMs: null,
        accumulatedMs: MAX_STALE_SNAPSHOT_MS + 99_999,
        firstStartedAtIso: new Date(startMs).toISOString(),
        pausedByRest: true,
        drafts: {
          [getActivityKey("mon", "mon-3")]: {
            accumulatedMs: MAX_STALE_SNAPSHOT_MS + 50_000,
            firstStartedAtIso: new Date(startMs).toISOString(),
          },
        },
      },
      startMs + 10_000
    );
    assert.strictEqual(cappedPaused.accumulatedMs, MAX_STALE_SNAPSHOT_MS);
    assert.strictEqual(
      cappedPaused.drafts[getActivityKey("mon", "mon-3")].accumulatedMs,
      MAX_STALE_SNAPSHOT_MS
    );
  });

  it("T42: hydrateTimer clamps backward-clock startedAtMs to nowMs and purges duplicate active key from drafts", () => {
    const activeKey = getActivityKey("mon", "mon-3");
    const restored = hydrateTimer(
      {
        dayId: "mon",
        activityId: "mon-3",
        status: "RUNNING",
        startedAtMs: 50_000,
        accumulatedMs: 3_000,
        firstStartedAtIso: new Date(40_000).toISOString(),
        pausedByRest: false,
        drafts: {
          [activeKey]: {
            accumulatedMs: 1_000,
            firstStartedAtIso: new Date(40_000).toISOString(),
          },
          [getActivityKey("mon", "mon-4")]: {
            accumulatedMs: 2_000,
            firstStartedAtIso: new Date(40_000).toISOString(),
          },
        },
      },
      45_000
    );
    assert.strictEqual(restored.status, "RUNNING");
    assert.strictEqual(restored.startedAtMs, 45_000);
    assert.strictEqual(restored.accumulatedMs, 3_000);
    assert.strictEqual(getElapsedMs(restored, 47_000), 5_000);
    assert.strictEqual(Object.hasOwn(restored.drafts, activeKey), false);
    assert.strictEqual(restored.drafts[getActivityKey("mon", "mon-4")].accumulatedMs, 2_000);
  });
});

// ===========================================================================
// SUITE 2: Scheduled Rest Countdown & Cross-Machine Coordination (`rest-timer.js`)
// ===========================================================================

describe("rest-timer.js — Standalone Rest Countdown (Section 5.1)", () => {
  it("5.1.1: exports exact constants and createRestState returns canonical 9-field IDLE state", () => {
    assert.strictEqual(MIN_REST_MS, 0);
    assert.strictEqual(MAX_REST_MS, 600_000);
    assert.strictEqual(REST_STEP_MS, 15_000);
    assert.strictEqual(REST_STATUS.IDLE, "IDLE");
    assert.strictEqual(REST_KIND.INTER_SET, "inter_set");
    assert.strictEqual(REST_KIND.INTER_ACTIVITY, "inter_activity");

    const idle = createRestState();
    assert.deepStrictEqual(idle, {
      status: "IDLE",
      kind: null,
      dayId: null,
      activityId: null,
      nextLabel: "",
      totalMs: 0,
      remainingMs: 0,
      endAtMs: null,
      completionHandled: false,
    });
    assert.strictEqual(getRemainingMs(idle, 1_000), 0);
    assert.strictEqual(getProgressRatio(idle, 1_000), 0);
  });

  it("5.1.2: startRest validates seconds, enforces zero-rest guard, caps at 600s, and handles epoch-0 & null options", () => {
    const idle = createRestState();

    // Valid start
    const r = startRest(
      idle,
      {
        seconds: 90,
        kind: "inter_set",
        dayId: "mon",
        activityId: "mon-3",
        nextLabel: "Set 2 of 3",
      },
      10_000
    );
    assert.deepStrictEqual(r, {
      status: "RESTING",
      kind: "inter_set",
      dayId: "mon",
      activityId: "mon-3",
      nextLabel: "Set 2 of 3",
      totalMs: 90_000,
      remainingMs: 90_000,
      endAtMs: 100_000,
      completionHandled: false,
    });
    assert.strictEqual(getProgressRatio(r, 10_000), 1);

    // Zero-rest guard & hostile options
    for (const badSeconds of [0, -15, NaN, Infinity, -Infinity, undefined, null, "60", true]) {
      const guarded = startRest(idle, { seconds: badSeconds }, 10_000);
      assert.deepStrictEqual(guarded, createRestState());
    }
    assert.deepStrictEqual(startRest(idle, null, 10_000), createRestState());
    assert.deepStrictEqual(startRest(idle, undefined, 10_000), createRestState());

    // Initial cap at 600s
    const capped = startRest(idle, { seconds: 900 }, 5_000);
    assert.strictEqual(capped.totalMs, MAX_REST_MS);
    assert.strictEqual(capped.endAtMs, 5_000 + MAX_REST_MS);

    // Epoch-zero timestamp (must NOT fall back to Date.now())
    const atZero = startRest(idle, { seconds: 60 }, 0);
    assert.strictEqual(atZero.endAtMs, 60_000);

    // Kind normalization & restart over active/completed/skipped
    const invalidKind = startRest(r, { seconds: 30, kind: "weird" }, 20_000);
    assert.strictEqual(invalidKind.kind, "inter_set");
    const interAct = startRest(
      skipRest(invalidKind),
      { seconds: 45, kind: "inter_activity", nextLabel: "Up next: Single-Leg RDL" },
      25_000
    );
    assert.strictEqual(interAct.status, "RESTING");
    assert.strictEqual(interAct.kind, "inter_activity");
    assert.strictEqual(interAct.completionHandled, false);
  });

  it("5.1.3: getRemainingMs & getProgressRatio handle linear drain, sleep overshoot, NTP backward jump, safe zero-div, and non-finite nowMs", () => {
    const start = 100_000;
    const r = startRest(createRestState(), { seconds: 60 }, start);

    // Halfway
    assert.strictEqual(getRemainingMs(r, start + 30_000), 30_000);
    assert.strictEqual(getProgressRatio(r, start + 30_000), 0.5);

    // Screen sleep overshoot
    assert.strictEqual(getRemainingMs(r, start + 120_000), 0);
    assert.strictEqual(getProgressRatio(r, start + 120_000), 0);

    // Backward NTP clock jump (now < start) clamps to totalMs & ratio 1
    assert.strictEqual(getRemainingMs(r, start - 45_000), 60_000);
    assert.strictEqual(getProgressRatio(r, start - 45_000), 1);

    // Explicit non-finite / non-number nowMs returns clamped state.remainingMs (never wall-clock Date.now() or NaN)
    const ticked = tickRest(r, start + 20_000); // remainingMs = 40_000
    for (const badNow of [NaN, Infinity, -Infinity, "5000", null]) {
      assert.strictEqual(
        getRemainingMs(ticked, badNow),
        40_000,
        `Expected clamped snapshot 40000 for nowMs=${String(badNow)}`
      );
    }

    // Epoch-zero endAtMs = 0
    const endZero = { ...r, endAtMs: 0, remainingMs: 0 };
    assert.strictEqual(getRemainingMs(endZero, 0), 0);

    // Malformed totalMs: 0 safe division guard
    assert.strictEqual(
      getProgressRatio({ status: "RESTING", totalMs: 0, endAtMs: 5_000 }, 1_000),
      0
    );
  });

  it("5.1.4: tickRest advances remainingMs and guarantees single-fire COMPLETED transition", () => {
    const start = 10_000;
    const r0 = startRest(
      createRestState(),
      { seconds: 60, dayId: "mon", activityId: "mon-3", nextLabel: "Final Set" },
      start
    );

    const r1 = tickRest(r0, start + 25_000);
    assert.strictEqual(r1.status, "RESTING");
    assert.strictEqual(r1.remainingMs, 35_000);
    assert.strictEqual(r1.completionHandled, false);
    assert.strictEqual(didRestJustComplete(r0, r1), false);

    // Duplicate timestamp tick is strict no-op
    assert.strictEqual(tickRest(r1, start + 25_000), r1);

    // Exact deadline completes ONCE
    const rDone = tickRest(r1, start + 60_000);
    assert.strictEqual(rDone.status, "COMPLETED");
    assert.strictEqual(rDone.remainingMs, 0);
    assert.strictEqual(rDone.endAtMs, null);
    assert.strictEqual(rDone.completionHandled, true);
    assert.strictEqual(rDone.nextLabel, "Final Set");
    assert.strictEqual(rDone.totalMs, 60_000);
    assert.strictEqual(didRestJustComplete(r1, rDone), true);

    // Subsequent ticks NEVER double-fire
    const rDone2 = tickRest(rDone, start + 61_000);
    assert.strictEqual(rDone2, rDone);
    assert.strictEqual(didRestJustComplete(rDone, rDone2), false);

    // Wake-from-sleep overshoot completes cleanly
    const rWake = tickRest(r0, start + 500_000);
    assert.strictEqual(rWake.status, "COMPLETED");
    assert.strictEqual(didRestJustComplete(r0, rWake), true);

    // No-op in IDLE, PAUSED, SKIPPED
    const idle = createRestState();
    assert.strictEqual(tickRest(idle, 99_999), idle);
    const paused = pauseRest(r0, start + 10_000);
    assert.strictEqual(tickRest(paused, start + 3_600_000), paused);
    const skipped = skipRest(r0);
    assert.strictEqual(tickRest(skipped, start + 99_999), skipped);
  });

  it("5.1.5: pauseRest & resumeRest preserve exact remaining ms across cycles and handle expiry-on-pause & zero-resume", () => {
    const start = 10_000;
    const r0 = startRest(createRestState(), { seconds: 60 }, start);
    const p1 = pauseRest(r0, start + 20_000);
    assert.strictEqual(p1.status, "PAUSED");
    assert.strictEqual(p1.remainingMs, 40_000);
    assert.strictEqual(p1.endAtMs, null);
    assert.strictEqual(getRemainingMs(p1, start + 999_999), 40_000);
    assert.strictEqual(getProgressRatio(p1, start + 999_999), 40_000 / 60_000);

    // Resume after 100s wait
    const r1 = resumeRest(p1, start + 120_000);
    assert.strictEqual(r1.status, "RESTING");
    assert.strictEqual(r1.endAtMs, start + 160_000);
    assert.strictEqual(getRemainingMs(r1, start + 135_000), 25_000);

    // Second pause/resume cycle loses 0ms
    const p2 = pauseRest(r1, start + 135_000);
    const r2 = resumeRest(p2, start + 200_000);
    assert.strictEqual(r2.endAtMs, start + 225_000);
    assert.strictEqual(tickRest(r2, start + 224_999).status, "RESTING");
    assert.strictEqual(tickRest(r2, start + 225_000).status, "COMPLETED");

    // Expiry-on-pause transitions directly to COMPLETED
    const expiredPause = pauseRest(r0, start + 60_500);
    assert.strictEqual(expiredPause.status, "COMPLETED");
    assert.strictEqual(expiredPause.remainingMs, 0);
    assert.strictEqual(expiredPause.endAtMs, null);
    assert.strictEqual(expiredPause.completionHandled, true);
    assert.strictEqual(didRestJustComplete(r0, expiredPause), true);

    // Zero-remaining defensive guard on resumeRest
    const zeroPaused = {
      ...createRestState(),
      status: "PAUSED",
      kind: "inter_set",
      totalMs: 60_000,
      remainingMs: 0,
    };
    const resumedZero = resumeRest(zeroPaused, 5_000);
    assert.strictEqual(resumedZero.status, "COMPLETED");
    assert.strictEqual(resumedZero.completionHandled, true);

    // No-op guards
    assert.strictEqual(pauseRest(createRestState(), 1_000).status, "IDLE");
    assert.strictEqual(pauseRest(p1, 5_000), p1);
    assert.strictEqual(resumeRest(createRestState(), 1_000).status, "IDLE");
    assert.strictEqual(resumeRest(r0, 15_000), r0);
  });

  it("5.1.6: adjustRest handles +15s/-15s in RESTING & PAUSED, expands totalMs, caps at 600s, and clamps <=0 to COMPLETED", () => {
    const start = 10_000;
    const r60 = startRest(createRestState(), { seconds: 60 }, start);

    // +15s at start expands totalMs
    const extStart = adjustRest(r60, REST_STEP_MS, start);
    assert.strictEqual(extStart.remainingMs, 75_000);
    assert.strictEqual(extStart.totalMs, 75_000);
    assert.strictEqual(extStart.endAtMs, start + 75_000);
    assert.strictEqual(getProgressRatio(extStart, start), 1);

    // +15s mid-rest (30s left of 60s) keeps totalMs at 60s
    const extMid = adjustRest(r60, REST_STEP_MS, start + 30_000);
    assert.strictEqual(extMid.remainingMs, 45_000);
    assert.strictEqual(extMid.totalMs, 60_000);
    assert.strictEqual(getProgressRatio(extMid, start + 30_000), 0.75);

    // +15s near 600s cap clamps both remainingMs and totalMs to MAX_REST_MS
    const rNearCap = startRest(createRestState(), { seconds: 595 }, start);
    const capped = adjustRest(rNearCap, REST_STEP_MS, start);
    assert.strictEqual(capped.remainingMs, MAX_REST_MS);
    assert.strictEqual(capped.totalMs, MAX_REST_MS);

    // -15s with 40s left stays RESTING at 25s
    const subOk = adjustRest(r60, -REST_STEP_MS, start + 20_000);
    assert.strictEqual(subOk.status, "RESTING");
    assert.strictEqual(subOk.remainingMs, 25_000);
    assert.strictEqual(subOk.endAtMs, start + 45_000);

    // -15s with 15s left (exact zero) -> COMPLETED
    const subZero = adjustRest(r60, -REST_STEP_MS, start + 45_000);
    assert.strictEqual(subZero.status, "COMPLETED");
    assert.strictEqual(subZero.remainingMs, 0);
    assert.strictEqual(subZero.endAtMs, null);
    assert.strictEqual(subZero.completionHandled, true);
    assert.strictEqual(didRestJustComplete(r60, subZero), true);

    // -15s with 8s left (underflow) -> COMPLETED (never negative)
    const subUnder = adjustRest(r60, -REST_STEP_MS, start + 52_000);
    assert.strictEqual(subUnder.status, "COMPLETED");
    assert.strictEqual(subUnder.remainingMs, 0);

    // PAUSED adjustments (+15s below total, above total, at cap, -15s >0, -15s <=0)
    const p30 = pauseRest(r60, start + 30_000);
    const p45 = adjustRest(p30, REST_STEP_MS, start + 40_000);
    assert.strictEqual(p45.status, "PAUSED");
    assert.strictEqual(p45.remainingMs, 45_000);
    assert.strictEqual(p45.totalMs, 60_000);
    assert.strictEqual(p45.endAtMs, null);

    const p75 = adjustRest(p45, 30_000, start + 40_000);
    assert.strictEqual(p75.totalMs, 75_000);
    assert.strictEqual(p75.remainingMs, 75_000);

    const pCap = adjustRest(p75, 1_000_000, start + 40_000);
    assert.strictEqual(pCap.totalMs, MAX_REST_MS);
    assert.strictEqual(pCap.remainingMs, MAX_REST_MS);

    const pSubOk = adjustRest(p30, -REST_STEP_MS, start + 40_000);
    assert.strictEqual(pSubOk.status, "PAUSED");
    assert.strictEqual(pSubOk.remainingMs, 15_000);

    const pSubDone = adjustRest(pSubOk, -REST_STEP_MS, start + 40_000);
    assert.strictEqual(pSubDone.status, "COMPLETED");
    assert.strictEqual(didRestJustComplete(pSubOk, pSubDone), true);

    // No-op in IDLE, COMPLETED, SKIPPED and on 0/NaN/Infinity delta
    assert.strictEqual(adjustRest(createRestState(), REST_STEP_MS, 1_000).status, "IDLE");
    assert.strictEqual(adjustRest(subZero, REST_STEP_MS, 1_000), subZero);
    const skipped = skipRest(r60);
    assert.strictEqual(adjustRest(skipped, REST_STEP_MS, 1_000), skipped);
    assert.strictEqual(adjustRest(r60, 0, start), r60);
    assert.strictEqual(adjustRest(r60, NaN, start), r60);
    assert.strictEqual(adjustRest(r60, Infinity, start), r60);
  });

  it("5.1.7: skipRest & dismissRest behave accurately across all 5 statuses", () => {
    const r = startRest(createRestState(), { seconds: 60 }, 0);
    const sFromRest = skipRest(r);
    assert.strictEqual(sFromRest.status, "SKIPPED");
    assert.strictEqual(sFromRest.remainingMs, 0);
    assert.strictEqual(sFromRest.endAtMs, null);
    assert.strictEqual(sFromRest.completionHandled, false);
    assert.strictEqual(didRestJustComplete(r, sFromRest), false);

    const p = pauseRest(r, 10_000);
    assert.strictEqual(skipRest(p).status, "SKIPPED");

    // No-op on IDLE, COMPLETED, SKIPPED (never clobbers COMPLETED!)
    const idle = createRestState();
    assert.strictEqual(skipRest(idle), idle);
    const done = tickRest(r, 60_000);
    assert.strictEqual(skipRest(done), done);
    assert.strictEqual(skipRest(sFromRest), sFromRest);

    // dismissRest from every status returns clean IDLE
    for (const st of [idle, r, p, done, sFromRest]) {
      assert.deepStrictEqual(dismissRest(st), createRestState());
    }
  });

  it("5.1.8: strict immutability across every rest-timer transition", () => {
    const states = [
      createRestState(),
      startRest(createRestState(), { seconds: 60 }, 1_000),
    ];
    for (const s of states) {
      const snap = structuredClone(s);
      deepFreeze(s);
      startRest(s, { seconds: 30 }, 2_000);
      tickRest(s, 5_000);
      pauseRest(s, 5_000);
      resumeRest(s, 5_000);
      adjustRest(s, REST_STEP_MS, 5_000);
      adjustRest(s, -REST_STEP_MS, 5_000);
      skipRest(s);
      dismissRest(s);
      assert.deepStrictEqual(s, snap);
    }
  });
});

describe("rest-timer.js — coordinateRestAndActivity Integration (Section 5.2)", () => {
  it("5.2.1: auto-pause & auto-resume round-trip excludes 100% of rest duration (zero double-counting)", () => {
    let t = createTimerState();
    let r = createRestState();

    ({ timerState: t, restState: r } = coordinateRestAndActivity(
      t,
      r,
      { type: "START_TIMER", dayId: "mon", activityId: "mon-3" },
      0
    ));
    assert.strictEqual(t.status, "RUNNING");

    let res = coordinateRestAndActivity(
      t,
      r,
      { type: "START_REST", seconds: 60, dayId: "mon", activityId: "mon-3" },
      20_000
    );
    ({ timerState: t, restState: r } = res);
    assert.strictEqual(res.autoPausedTimer, true);
    assert.strictEqual(t.status, "PAUSED");
    assert.strictEqual(t.accumulatedMs, 20_000);
    assert.strictEqual(t.pausedByRest, true);
    assert.strictEqual(r.status, "RESTING");

    // Mid-rest tick adds 0ms to timer
    res = coordinateRestAndActivity(t, r, { type: "TICK_REST" }, 50_000);
    ({ timerState: t, restState: r } = res);
    assert.strictEqual(res.justCompleted, false);
    assert.strictEqual(getElapsedMs(t, 50_000), 20_000);

    // Completion tick auto-resumes timer ONCE
    res = coordinateRestAndActivity(t, r, { type: "TICK_REST" }, 80_000);
    ({ timerState: t, restState: r } = res);
    assert.strictEqual(res.justCompleted, true);
    assert.strictEqual(res.autoResumedTimer, true);
    assert.strictEqual(r.status, "COMPLETED");
    assert.strictEqual(t.status, "RUNNING");
    assert.strictEqual(t.startedAtMs, 80_000);
    assert.strictEqual(t.pausedByRest, false);

    // Duplicate tick does not double-fire; 5s later elapsed is 25s (NOT 85s!)
    res = coordinateRestAndActivity(t, r, { type: "TICK_REST" }, 85_000);
    assert.strictEqual(res.justCompleted, false);
    assert.strictEqual(res.autoResumedTimer, false);
    assert.strictEqual(getElapsedMs(res.timerState, 85_000), 25_000);
  });

  it("5.2.2: manual PAUSE_TIMER is strictly respected across TICK_REST, SKIP_REST, ADJUST_REST(-15s), and mid-rest manual override", () => {
    const startManualPaused = () => {
      let t = createTimerState();
      let r = createRestState();
      ({ timerState: t, restState: r } = coordinateRestAndActivity(
        t,
        r,
        { type: "START_TIMER", dayId: "mon", activityId: "mon-3" },
        0
      ));
      ({ timerState: t, restState: r } = coordinateRestAndActivity(
        t,
        r,
        { type: "PAUSE_TIMER" },
        10_000
      ));
      const res = coordinateRestAndActivity(
        t,
        r,
        { type: "START_REST", seconds: 30 },
        12_000
      );
      assert.strictEqual(res.autoPausedTimer, false);
      assert.strictEqual(res.timerState.pausedByRest, false);
      return res;
    };

    // (a) Rest finishes via TICK_REST
    let s = startManualPaused();
    let res = coordinateRestAndActivity(s.timerState, s.restState, { type: "TICK_REST" }, 42_000);
    assert.strictEqual(res.justCompleted, true);
    assert.strictEqual(res.autoResumedTimer, false);
    assert.strictEqual(res.timerState.status, "PAUSED");

    // (b) Rest skipped via SKIP_REST
    s = startManualPaused();
    res = coordinateRestAndActivity(s.timerState, s.restState, { type: "SKIP_REST" }, 20_000);
    assert.strictEqual(res.autoResumedTimer, false);
    assert.strictEqual(res.timerState.status, "PAUSED");

    // (c) Rest finished via ADJUST_REST(-15s) clamping <= 0
    s = startManualPaused();
    res = coordinateRestAndActivity(
      s.timerState,
      s.restState,
      { type: "ADJUST_REST", deltaMs: -45_000 },
      20_000
    );
    assert.strictEqual(res.justCompleted, true);
    assert.strictEqual(res.autoResumedTimer, false);
    assert.strictEqual(res.timerState.status, "PAUSED");

    // (d) Manual PAUSE_TIMER while auto-paused by rest clears pausedByRest -> does NOT auto-resume on completion
    let t = startTimer(createTimerState(), "mon", "mon-3", 0);
    let r = createRestState();
    ({ timerState: t, restState: r } = coordinateRestAndActivity(
      t,
      r,
      { type: "START_REST", seconds: 30 },
      5_000
    ));
    assert.strictEqual(t.pausedByRest, true);
    ({ timerState: t, restState: r } = coordinateRestAndActivity(
      t,
      r,
      { type: "PAUSE_TIMER" },
      10_000
    ));
    assert.strictEqual(t.pausedByRest, false);
    res = coordinateRestAndActivity(t, r, { type: "TICK_REST" }, 35_000);
    assert.strictEqual(res.justCompleted, true);
    assert.strictEqual(res.autoResumedTimer, false);
    assert.strictEqual(res.timerState.status, "PAUSED");
  });

  it("5.2.3: zero-rest guard never pauses RUNNING timer and clears active rest without orphaning pausedByRest", () => {
    const running = startTimer(createTimerState(), "tue", "tue-3", 0);
    const res1 = coordinateRestAndActivity(
      running,
      createRestState(),
      { type: "START_REST", seconds: 0 },
      5_000
    );
    assert.strictEqual(res1.restState.status, "IDLE");
    assert.strictEqual(res1.timerState.status, "RUNNING");
    assert.strictEqual(res1.autoPausedTimer, false);

    // Clearing an active rest via START_REST(0) auto-resumes pausedByRest timer
    const resting = coordinateRestAndActivity(
      running,
      createRestState(),
      { type: "START_REST", seconds: 60 },
      5_000
    );
    const cleared = coordinateRestAndActivity(
      resting.timerState,
      resting.restState,
      { type: "START_REST", seconds: 0 },
      10_000
    );
    assert.strictEqual(cleared.restState.status, "IDLE");
    assert.strictEqual(cleared.timerState.status, "RUNNING");
    assert.strictEqual(cleared.autoResumedTimer, true);
  });

  it("5.2.4: ADJUST_REST(-15s) clamping <=0 completes rest and auto-resumes pausedByRest timer in RESTING & PAUSED", () => {
    const running = startTimer(createTimerState(), "mon", "mon-3", 0);
    const sRest = coordinateRestAndActivity(
      running,
      createRestState(),
      { type: "START_REST", seconds: 10 },
      5_000
    );
    const fromResting = coordinateRestAndActivity(
      sRest.timerState,
      sRest.restState,
      { type: "ADJUST_REST", deltaMs: -REST_STEP_MS },
      6_000
    );
    assert.strictEqual(fromResting.restState.status, "COMPLETED");
    assert.strictEqual(fromResting.justCompleted, true);
    assert.strictEqual(fromResting.autoResumedTimer, true);
    assert.strictEqual(fromResting.timerState.status, "RUNNING");

    const sPausedRest = coordinateRestAndActivity(
      sRest.timerState,
      sRest.restState,
      { type: "PAUSE_REST" },
      6_000
    );
    const fromPaused = coordinateRestAndActivity(
      sPausedRest.timerState,
      sPausedRest.restState,
      { type: "ADJUST_REST", deltaMs: -REST_STEP_MS },
      10_000
    );
    assert.strictEqual(fromPaused.restState.status, "COMPLETED");
    assert.strictEqual(fromPaused.justCompleted, true);
    assert.strictEqual(fromPaused.autoResumedTimer, true);
    assert.strictEqual(fromPaused.timerState.status, "RUNNING");
  });

  it("5.2.5: SKIP_REST auto-resumes pausedByRest timer without chime and is no-op on IDLE/COMPLETED", () => {
    const s = coordinateRestAndActivity(
      startTimer(createTimerState(), "mon", "mon-3", 0),
      createRestState(),
      { type: "START_REST", seconds: 60 },
      5_000
    );
    const skipped = coordinateRestAndActivity(s.timerState, s.restState, { type: "SKIP_REST" }, 10_000);
    assert.strictEqual(skipped.restState.status, "SKIPPED");
    assert.strictEqual(skipped.justCompleted, false);
    assert.strictEqual(skipped.autoResumedTimer, true);
    assert.strictEqual(skipped.timerState.status, "RUNNING");

    const noopIdle = coordinateRestAndActivity(
      createTimerState(),
      createRestState(),
      { type: "SKIP_REST" },
      10_000
    );
    assert.strictEqual(noopIdle.autoResumedTimer, false);
    assert.strictEqual(noopIdle.restState.status, "IDLE");

    const done = tickRest(s.restState, 65_000);
    const noopDone = coordinateRestAndActivity(s.timerState, done, { type: "SKIP_REST" }, 70_000);
    assert.strictEqual(noopDone.restState.status, "COMPLETED");
    assert.strictEqual(noopDone.autoResumedTimer, false);
  });

  it("5.2.6: manual RESUME_TIMER and START_TIMER auto-skip active rest (RESTING & PAUSED) but no-op safely on IDLE/invalid", () => {
    const s = coordinateRestAndActivity(
      startTimer(createTimerState(), "mon", "mon-3", 0),
      createRestState(),
      { type: "START_REST", seconds: 60 },
      5_000
    );

    // RESUME_TIMER during RESTING
    const r1 = coordinateRestAndActivity(s.timerState, s.restState, { type: "RESUME_TIMER" }, 10_000);
    assert.strictEqual(r1.restState.status, "SKIPPED");
    assert.strictEqual(r1.autoSkippedRest, true);
    assert.strictEqual(r1.justCompleted, false);
    assert.strictEqual(r1.timerState.status, "RUNNING");
    assert.strictEqual(r1.timerState.pausedByRest, false);

    // RESUME_TIMER during PAUSED rest
    const sPaused = coordinateRestAndActivity(s.timerState, s.restState, { type: "PAUSE_REST" }, 10_000);
    const r2 = coordinateRestAndActivity(
      sPaused.timerState,
      sPaused.restState,
      { type: "RESUME_TIMER" },
      12_000
    );
    assert.strictEqual(r2.restState.status, "SKIPPED");
    assert.strictEqual(r2.autoSkippedRest, true);
    assert.strictEqual(r2.timerState.status, "RUNNING");

    // START_TIMER (different activity) during RESTING
    const r3 = coordinateRestAndActivity(
      s.timerState,
      s.restState,
      { type: "START_TIMER", dayId: "mon", activityId: "mon-4" },
      12_000
    );
    assert.strictEqual(r3.restState.status, "SKIPPED");
    assert.strictEqual(r3.autoSkippedRest, true);
    assert.strictEqual(r3.timerState.status, "RUNNING");
    assert.strictEqual(r3.timerState.activityId, "mon-4");

    // IDLE timer + RESUME_TIMER does NOT skip active rest
    const r4 = coordinateRestAndActivity(
      createTimerState(),
      s.restState,
      { type: "RESUME_TIMER" },
      12_000
    );
    assert.strictEqual(r4.restState.status, "RESTING");
    assert.strictEqual(r4.autoSkippedRest, false);

    // Invalid START_TIMER (empty IDs) does NOT skip active rest
    const r5 = coordinateRestAndActivity(
      s.timerState,
      s.restState,
      { type: "START_TIMER", dayId: "", activityId: "" },
      12_000
    );
    assert.strictEqual(r5.restState.status, "RESTING");
    assert.strictEqual(r5.autoSkippedRest, false);
  });

  it("5.2.7: RESUME_REST while timer is RUNNING preserves !(RUNNING && RESTING) invariant", () => {
    const running = startTimer(createTimerState(), "mon", "mon-3", 0);
    const pausedRest = pauseRest(startRest(createRestState(), { seconds: 60 }, 0), 20_000);
    const res = coordinateRestAndActivity(running, pausedRest, { type: "RESUME_REST" }, 25_000);
    assert.strictEqual(res.restState.status, "RESTING");
    assert.strictEqual(res.timerState.status, "PAUSED");
    assert.strictEqual(res.timerState.pausedByRest, true);
    assert.strictEqual(res.autoPausedTimer, true);
    assert.strictEqual(
      res.timerState.status === "RUNNING" && res.restState.status === "RESTING",
      false
    );
  });

  it("5.2.8: PAUSE_REST at expiry and DISMISS_REST while active avoid orphaned pausedByRest", () => {
    const s = coordinateRestAndActivity(
      startTimer(createTimerState(), "mon", "mon-3", 0),
      createRestState(),
      { type: "START_REST", seconds: 30 },
      5_000
    );

    // PAUSE_REST past deadline completes and auto-resumes
    const expPause = coordinateRestAndActivity(
      s.timerState,
      s.restState,
      { type: "PAUSE_REST" },
      40_000
    );
    assert.strictEqual(expPause.restState.status, "COMPLETED");
    assert.strictEqual(expPause.justCompleted, true);
    assert.strictEqual(expPause.autoResumedTimer, true);
    assert.strictEqual(expPause.timerState.status, "RUNNING");

    // DISMISS_REST from COMPLETED leaves timer untouched
    const dismissedDone = coordinateRestAndActivity(
      expPause.timerState,
      expPause.restState,
      { type: "DISMISS_REST" },
      41_000
    );
    assert.strictEqual(dismissedDone.restState.status, "IDLE");
    assert.strictEqual(dismissedDone.timerState, expPause.timerState);

    // DISMISS_REST from RESTING auto-resumes pausedByRest timer (no orphan!)
    const dismissedActive = coordinateRestAndActivity(
      s.timerState,
      s.restState,
      { type: "DISMISS_REST" },
      10_000
    );
    assert.strictEqual(dismissedActive.restState.status, "IDLE");
    assert.strictEqual(dismissedActive.autoResumedTimer, true);
    assert.strictEqual(dismissedActive.timerState.status, "RUNNING");
    assert.strictEqual(dismissedActive.timerState.pausedByRest, false);
  });

  it("5.2.9: STOP_SAVE_TIMER, RESET_TIMER, nested event.payload, and hostile/null events", () => {
    const t0 = startTimer(createTimerState(), "mon", "mon-3", 0);
    const r0 = createRestState();

    // < 1s guard
    const shortSave = coordinateRestAndActivity(t0, r0, { type: "STOP_SAVE_TIMER" }, 500);
    assert.strictEqual(shortSave.error, "MIN_DURATION_REQUIRED");
    assert.strictEqual(shortSave.savedEntry, null);
    assert.strictEqual(shortSave.timerState.status, "RUNNING");

    // >= 1s save
    const okSave = coordinateRestAndActivity(t0, r0, { type: "STOP_SAVE_TIMER" }, 5_000);
    assert.strictEqual(okSave.error, null);
    assert.strictEqual(okSave.savedEntry.durationSeconds, 5);
    assert.strictEqual(okSave.timerState.status, "IDLE");

    // RESET_TIMER
    const reset = coordinateRestAndActivity(t0, r0, { type: "RESET_TIMER" }, 2_000);
    assert.strictEqual(reset.timerState.status, "IDLE");

    // Nested payload form
    const nested = coordinateRestAndActivity(
      t0,
      r0,
      { type: "START_REST", payload: { seconds: 45, nextLabel: "Set 2" } },
      2_000
    );
    assert.strictEqual(nested.restState.status, "RESTING");
    assert.strictEqual(nested.restState.totalMs, 45_000);
    assert.strictEqual(nested.autoPausedTimer, true);

    // Hostile/null/unknown events + corrupt simultaneous RUNNING+RESTING input repaired by post-condition guard
    const corrupt = coordinateRestAndActivity(
      t0,
      startRest(createRestState(), { seconds: 30 }, 0),
      null,
      5_000
    );
    assert.strictEqual(
      corrupt.timerState.status === "RUNNING" && corrupt.restState.status === "RESTING",
      false
    );
    assert.strictEqual(corrupt.timerState.status, "PAUSED");
  });

  it("5.2.10: 30-step deterministic scripted sequence covering all 12 event types preserves all invariants", () => {
    const clock = createFakeClock(100_000);
    let t = createTimerState();
    let r = createRestState();

    const script = [
      [0, { type: "START_TIMER", dayId: "mon", activityId: "mon-3" }],
      [15_000, { type: "START_REST", seconds: 60, dayId: "mon", activityId: "mon-3" }],
      [10_000, { type: "TICK_REST" }],
      [5_000, { type: "PAUSE_REST" }],
      [20_000, { type: "ADJUST_REST", deltaMs: 15_000 }],
      [5_000, { type: "RESUME_REST" }],
      [10_000, { type: "TICK_REST" }],
      [5_000, { type: "ADJUST_REST", deltaMs: -15_000 }],
      [5_000, { type: "SKIP_REST" }],
      [10_000, { type: "PAUSE_TIMER" }],
      [5_000, { type: "START_REST", seconds: 30 }],
      [35_000, { type: "TICK_REST" }],
      [2_000, { type: "DISMISS_REST" }],
      [3_000, { type: "RESUME_TIMER" }],
      [12_000, { type: "START_TIMER", dayId: "mon", activityId: "mon-4" }],
      [500, { type: "STOP_SAVE_TIMER" }],
      [2_000, { type: "STOP_SAVE_TIMER" }],
      [1_000, { type: "START_TIMER", dayId: "mon", activityId: "mon-3" }],
      [5_000, { type: "START_REST", seconds: 10 }],
      [2_000, { type: "ADJUST_REST", deltaMs: -15_000 }],
      [1_000, { type: "TICK_REST" }],
      [2_000, { type: "START_REST", seconds: 0 }],
      [3_000, { type: "START_REST", seconds: 45 }],
      [5_000, { type: "RESUME_TIMER" }],
      [5_000, { type: "PAUSE_TIMER" }],
      [1_000, { type: "RESET_TIMER" }],
      [1_000, { type: "UNKNOWN_EVENT" }],
      [1_000, null],
      [1_000, { type: "START_REST", seconds: 20 }],
      [5_000, { type: "DISMISS_REST" }],
    ];

    for (const [advanceMs, event] of script) {
      clock.advance(advanceMs);
      const prevT = deepFreeze(t);
      const prevR = deepFreeze(r);
      const snapT = structuredClone(prevT);
      const snapR = structuredClone(prevR);

      const res = coordinateRestAndActivity(prevT, prevR, event, clock.now());
      t = res.timerState;
      r = res.restState;

      assert.deepStrictEqual(prevT, snapT);
      assert.deepStrictEqual(prevR, snapR);
      assert.strictEqual(
        t.status === "RUNNING" && r.status === "RESTING",
        false,
        `Invariant violated after ${JSON.stringify(event)}`
      );
      const rem = getRemainingMs(r, clock.now());
      const ratio = getProgressRatio(r, clock.now());
      assert.ok(Number.isFinite(rem) && rem >= 0 && rem <= MAX_REST_MS);
      assert.ok(Number.isFinite(ratio) && ratio >= 0 && ratio <= 1);
    }
  });
});

// ===========================================================================
// SUITE 3: Set Warning Engine & Masters Spacing Guardrail (`set-warnings.js`)
// ===========================================================================

describe("set-warnings.js — 4-Level Set Warnings, Confirmation Gates & Spacing Guardrail", () => {
  it("exports canonical constants and WARNING_CODES", () => {
    assert.strictEqual(MIN_TARGET_SETS, 1);
    assert.strictEqual(MAX_TARGET_SETS, 10);
    assert.deepStrictEqual(WARNING_CODES, {
      MAX_SAFE_EXCEEDED: "MAX_SAFE_EXCEEDED",
      OVER_SET_ACTIVE: "OVER_SET_ACTIVE",
      TARGET_ABOVE_SAFE: "TARGET_ABOVE_SAFE",
      FINAL_SET: "FINAL_SET",
      SINGLE_SET: "SINGLE_SET",
      TARGET_REACHED: "TARGET_REACHED",
      INCOMPLETE_SETS: "INCOMPLETE_SETS",
    });
  });

  it("evaluateSetWarnings follows exact progressions across Goblet Squat (3/4), Side Plank (2/3), Easy Run (1/1), Optional Wall (1/2), and Long Run (4/5)", () => {
    const codes = (st, plan) => evaluateSetWarnings(st, plan).map((w) => w.code);

    // mon-3 Goblet Squat (3/4)
    assert.deepStrictEqual(codes({ completedSets: 0 }, PLAN_GOBLET_SQUAT), []);
    assert.deepStrictEqual(codes({ completedSets: 1 }, PLAN_GOBLET_SQUAT), []);
    assert.deepStrictEqual(codes({ completedSets: 2 }, PLAN_GOBLET_SQUAT), ["FINAL_SET"]);
    assert.deepStrictEqual(codes({ completedSets: 3 }, PLAN_GOBLET_SQUAT), ["TARGET_REACHED"]);
    assert.deepStrictEqual(codes({ completedSets: 4 }, PLAN_GOBLET_SQUAT), ["OVER_SET_ACTIVE"]);
    assert.deepStrictEqual(codes({ completedSets: 5 }, PLAN_GOBLET_SQUAT), ["MAX_SAFE_EXCEEDED"]);

    // mon-7 Side Plank (2/3)
    assert.deepStrictEqual(codes({ completedSets: 0 }, PLAN_SIDE_PLANK), []);
    assert.deepStrictEqual(codes({ completedSets: 1 }, PLAN_SIDE_PLANK), ["FINAL_SET"]);
    assert.deepStrictEqual(codes({ completedSets: 2 }, PLAN_SIDE_PLANK), ["TARGET_REACHED"]);
    assert.deepStrictEqual(codes({ completedSets: 3 }, PLAN_SIDE_PLANK), ["OVER_SET_ACTIVE"]);
    assert.deepStrictEqual(codes({ completedSets: 4 }, PLAN_SIDE_PLANK), ["MAX_SAFE_EXCEEDED"]);

    // tue-3 Easy Base Run (1/1) — skips OVER_SET_ACTIVE straight to MAX_SAFE_EXCEEDED
    assert.deepStrictEqual(codes({ completedSets: 0 }, PLAN_EASY_RUN), ["SINGLE_SET"]);
    assert.deepStrictEqual(codes({ completedSets: 1 }, PLAN_EASY_RUN), ["TARGET_REACHED"]);
    assert.deepStrictEqual(codes({ completedSets: 2 }, PLAN_EASY_RUN), ["MAX_SAFE_EXCEEDED"]);

    // fri-1 Optional Legs-Up-Wall (1/2)
    assert.deepStrictEqual(codes({ completedSets: 0 }, PLAN_OPTIONAL_WALL), ["SINGLE_SET"]);
    assert.deepStrictEqual(codes({ completedSets: 1 }, PLAN_OPTIONAL_WALL), ["TARGET_REACHED"]);
    assert.deepStrictEqual(codes({ completedSets: 2 }, PLAN_OPTIONAL_WALL), ["OVER_SET_ACTIVE"]);
    assert.deepStrictEqual(codes({ completedSets: 3 }, PLAN_OPTIONAL_WALL), ["MAX_SAFE_EXCEEDED"]);

    // sat-3 Long Run (4/5)
    assert.deepStrictEqual(codes({ completedSets: 2 }, PLAN_LONG_RUN), []);
    assert.deepStrictEqual(codes({ completedSets: 3 }, PLAN_LONG_RUN), ["FINAL_SET"]);
    assert.deepStrictEqual(codes({ completedSets: 4 }, PLAN_LONG_RUN), ["TARGET_REACHED"]);
    assert.deepStrictEqual(codes({ completedSets: 5 }, PLAN_LONG_RUN), ["OVER_SET_ACTIVE"]);
    assert.deepStrictEqual(codes({ completedSets: 6 }, PLAN_LONG_RUN), ["MAX_SAFE_EXCEEDED"]);
  });

  it("completed: true suppresses FINAL_SET/SINGLE_SET/TARGET_REACHED while preserving safety warnings", () => {
    const codes = (st, plan) => evaluateSetWarnings(st, plan).map((w) => w.code);

    assert.deepStrictEqual(codes({ completedSets: 2, completed: true }, PLAN_GOBLET_SQUAT), []);
    assert.deepStrictEqual(codes({ completedSets: 3, completed: true }, PLAN_GOBLET_SQUAT), []);
    assert.deepStrictEqual(codes({ completedSets: 0, completed: true }, PLAN_EASY_RUN), []);
    assert.deepStrictEqual(codes({ completedSets: 4, completed: true }, PLAN_GOBLET_SQUAT), [
      "OVER_SET_ACTIVE",
    ]);
    assert.deepStrictEqual(codes({ completedSets: 5, completed: true }, PLAN_GOBLET_SQUAT), [
      "MAX_SAFE_EXCEEDED",
    ]);
  });

  it("enforces strict priority order and co-existence when targetSetsOverride > maxSafeSets", () => {
    const codes = (st) => evaluateSetWarnings(st, PLAN_GOBLET_SQUAT).map((w) => w.code);

    for (const c of [0, 1, 2, 3, 4]) {
      assert.deepStrictEqual(
        codes({ completedSets: c, targetSetsOverride: 6, completed: false }),
        ["TARGET_ABOVE_SAFE"]
      );
    }
    assert.deepStrictEqual(
      codes({ completedSets: 5, targetSetsOverride: 6, completed: false }),
      ["MAX_SAFE_EXCEEDED", "TARGET_ABOVE_SAFE", "FINAL_SET"]
    );
    assert.deepStrictEqual(
      codes({ completedSets: 5, targetSetsOverride: 6, completed: true }),
      ["MAX_SAFE_EXCEEDED", "TARGET_ABOVE_SAFE"]
    );
    assert.deepStrictEqual(
      codes({ completedSets: 6, targetSetsOverride: 6, completed: false }),
      ["MAX_SAFE_EXCEEDED", "TARGET_ABOVE_SAFE", "TARGET_REACHED"]
    );
    assert.deepStrictEqual(
      codes({ completedSets: 6, targetSetsOverride: 6, completed: true }),
      ["MAX_SAFE_EXCEEDED", "TARGET_ABOVE_SAFE"]
    );
    assert.deepStrictEqual(
      codes({ completedSets: 7, targetSetsOverride: 6, completed: false }),
      ["MAX_SAFE_EXCEEDED", "TARGET_ABOVE_SAFE"]
    );
  });

  it("every WarningItem obeys exact 5-key shape, severity mapping, and safetyNotes propagation", () => {
    const expectedSeverity = {
      MAX_SAFE_EXCEEDED: "danger",
      OVER_SET_ACTIVE: "danger",
      TARGET_ABOVE_SAFE: "warning",
      FINAL_SET: "caution",
      SINGLE_SET: "info",
      TARGET_REACHED: "success",
      INCOMPLETE_SETS: "warning",
    };

    const collected = [
      ...evaluateSetWarnings({ completedSets: 5, targetSetsOverride: 6 }, PLAN_GOBLET_SQUAT),
      ...evaluateSetWarnings({ completedSets: 4 }, PLAN_GOBLET_SQUAT),
      ...evaluateSetWarnings({ completedSets: 3 }, PLAN_GOBLET_SQUAT),
      ...evaluateSetWarnings({ completedSets: 0 }, PLAN_EASY_RUN),
      checkMarkCompleteAction({ completedSets: 1 }, PLAN_GOBLET_SQUAT).warning,
    ];

    const seen = new Set();
    for (const item of collected) {
      assert.deepStrictEqual(Object.keys(item).sort(), [
        "code",
        "message",
        "rationale",
        "severity",
        "title",
      ]);
      assert.strictEqual(item.severity, expectedSeverity[item.code]);
      assert.ok(item.title.length > 0);
      assert.ok(item.message.length > 0);
      assert.ok(item.rationale.length > 0);
      seen.add(item.code);
    }
    assert.strictEqual(seen.size, 7);

    // safetyNotes propagated when present
    const withNotes = evaluateSetWarnings({ completedSets: 5 }, PLAN_GOBLET_SQUAT)[0];
    assert.ok(withNotes.rationale.includes(PLAN_GOBLET_SQUAT.safetyNotes));
  });

  it("defensively normalizes malformed/hostile inputs without raising maxSafeSets fallback", () => {
    assert.deepStrictEqual(
      evaluateSetWarnings(null, null).map((w) => w.code),
      ["SINGLE_SET"]
    );
    assert.deepStrictEqual(
      evaluateSetWarnings(undefined, undefined).map((w) => w.code),
      ["SINGLE_SET"]
    );
    assert.strictEqual(resolveEffectiveTargetSets({ targetSetsOverride: 15 }, PLAN_GOBLET_SQUAT), 10);
    assert.strictEqual(resolveEffectiveTargetSets({ targetSetsOverride: 0 }, PLAN_GOBLET_SQUAT), 1);
    assert.strictEqual(resolveEffectiveTargetSets({ targetSetsOverride: -4 }, PLAN_GOBLET_SQUAT), 1);
    assert.strictEqual(resolveEffectiveTargetSets({ targetSetsOverride: 2.5 }, PLAN_GOBLET_SQUAT), 3);
    assert.strictEqual(resolveEffectiveTargetSets({ targetSetsOverride: "5" }, PLAN_GOBLET_SQUAT), 3);
    assert.strictEqual(resolveEffectiveTargetSets({ targetSetsOverride: NaN }, PLAN_GOBLET_SQUAT), 3);

    // Out-of-range high override still fires TARGET_ABOVE_SAFE (fail-safe)
    assert.deepStrictEqual(
      evaluateSetWarnings({ completedSets: 0, targetSetsOverride: 15 }, PLAN_GOBLET_SQUAT).map(
        (w) => w.code
      ),
      ["TARGET_ABOVE_SAFE"]
    );

    // Conservative floor on fractional completedSets (2.9 -> 2 -> FINAL_SET, not TARGET_REACHED)
    assert.deepStrictEqual(
      evaluateSetWarnings({ completedSets: 2.9 }, PLAN_GOBLET_SQUAT).map((w) => w.code),
      ["FINAL_SET"]
    );
    // Negative/NaN/string completedSets normalize to 0
    assert.deepStrictEqual(evaluateSetWarnings({ completedSets: -3 }, PLAN_GOBLET_SQUAT), []);
    assert.deepStrictEqual(evaluateSetWarnings({ completedSets: NaN }, PLAN_GOBLET_SQUAT), []);
    assert.deepStrictEqual(evaluateSetWarnings({ completedSets: "2" }, PLAN_GOBLET_SQUAT), []);
    // Uncapped high completedSets still fires MAX_SAFE_EXCEEDED
    assert.deepStrictEqual(
      evaluateSetWarnings({ completedSets: 12 }, PLAN_GOBLET_SQUAT).map((w) => w.code),
      ["MAX_SAFE_EXCEEDED"]
    );

    // Missing maxSafeSets falls back to immutable plan.targetSets (3), NOT effectiveTargetSets (5)!
    assert.deepStrictEqual(
      evaluateSetWarnings({ completedSets: 4, targetSetsOverride: 5 }, PLAN_MINIMAL_NO_MAX).map(
        (w) => w.code
      ),
      ["MAX_SAFE_EXCEEDED", "TARGET_ABOVE_SAFE", "FINAL_SET"]
    );
  });

  it("checkCompleteSetAction gates >= effectiveTargetSets accurately across OVER_SET_ACTIVE and MAX_SAFE_EXCEEDED", () => {
    // Below target: no confirm
    assert.deepStrictEqual(checkCompleteSetAction({ completedSets: 2 }, PLAN_GOBLET_SQUAT), {
      requiresConfirm: false,
      gateType: null,
      warning: null,
    });

    // At target (3/3, max 4): next is Set 4 -> OVER_SET with OVER_SET_ACTIVE
    const atTarget = checkCompleteSetAction({ completedSets: 3 }, PLAN_GOBLET_SQUAT);
    assert.strictEqual(atTarget.requiresConfirm, true);
    assert.strictEqual(atTarget.gateType, "OVER_SET");
    assert.strictEqual(atTarget.warning.code, "OVER_SET_ACTIVE");
    assert.strictEqual(atTarget.warning.severity, "danger");

    // At maxSafeSets (4/3, max 4): next is Set 5 -> OVER_SET with MAX_SAFE_EXCEEDED
    const atMax = checkCompleteSetAction({ completedSets: 4 }, PLAN_GOBLET_SQUAT);
    assert.strictEqual(atMax.requiresConfirm, true);
    assert.strictEqual(atMax.gateType, "OVER_SET");
    assert.strictEqual(atMax.warning.code, "MAX_SAFE_EXCEEDED");

    // Tight-cap 1/1 Easy Run: at 1 -> next is Set 2 -> MAX_SAFE_EXCEEDED
    const tightCap = checkCompleteSetAction({ completedSets: 1 }, PLAN_EASY_RUN);
    assert.strictEqual(tightCap.requiresConfirm, true);
    assert.strictEqual(tightCap.warning.code, "MAX_SAFE_EXCEEDED");

    // Optional activity still triggers OVER_SET when exceeding target
    const optOver = checkCompleteSetAction({ completedSets: 1 }, PLAN_OPTIONAL_WALL);
    assert.strictEqual(optOver.requiresConfirm, true);
    assert.strictEqual(optOver.gateType, "OVER_SET");

    // Already completed activity still triggers OVER_SET if adding more sets past target
    const doneOver = checkCompleteSetAction(
      { completedSets: 3, completed: true },
      PLAN_GOBLET_SQUAT
    );
    assert.strictEqual(doneOver.requiresConfirm, true);
    assert.strictEqual(doneOver.gateType, "OVER_SET");

    // Override interaction (target lowered to 2)
    const lowered = checkCompleteSetAction(
      { completedSets: 2, targetSetsOverride: 2 },
      PLAN_GOBLET_SQUAT
    );
    assert.strictEqual(lowered.requiresConfirm, true);
    assert.strictEqual(lowered.warning.code, "OVER_SET_ACTIVE");
  });

  it("checkMarkCompleteAction gates incomplete required activities and exempts optional/completed/met-target", () => {
    // Incomplete required -> INCOMPLETE_SETS
    const inc = checkMarkCompleteAction({ completedSets: 1, completed: false }, PLAN_GOBLET_SQUAT);
    assert.strictEqual(inc.requiresConfirm, true);
    assert.strictEqual(inc.gateType, "INCOMPLETE_SETS");
    assert.strictEqual(inc.warning.code, "INCOMPLETE_SETS");
    assert.strictEqual(inc.warning.severity, "warning");
    assert.ok(inc.warning.message.includes("1 of 3"));

    // Complete required -> no confirm
    assert.deepStrictEqual(
      checkMarkCompleteAction({ completedSets: 3, completed: false }, PLAN_GOBLET_SQUAT),
      { requiresConfirm: false, gateType: null, warning: null }
    );

    // Already completed: true -> no confirm even if completedSets < target
    assert.deepStrictEqual(
      checkMarkCompleteAction({ completedSets: 1, completed: true }, PLAN_GOBLET_SQUAT),
      { requiresConfirm: false, gateType: null, warning: null }
    );

    // Optional activity (fri-1) NEVER triggers INCOMPLETE_SETS
    assert.deepStrictEqual(
      checkMarkCompleteAction({ completedSets: 0, completed: false }, PLAN_OPTIONAL_WALL),
      { requiresConfirm: false, gateType: null, warning: null }
    );

    // Override interaction (target raised to 5 -> 3 sets is incomplete)
    const raised = checkMarkCompleteAction(
      { completedSets: 3, targetSetsOverride: 5, completed: false },
      PLAN_GOBLET_SQUAT
    );
    assert.strictEqual(raised.requiresConfirm, true);
    assert.strictEqual(raised.gateType, "INCOMPLETE_SETS");
  });

  it("validateTargetSetsOverride obeys exact boundary and hostile-type validation matrix", () => {
    // Valid integers within safe ceiling (maxSafeSets = 4)
    for (const v of [1, 2, 3, 4]) {
      const res = validateTargetSetsOverride(v, 4);
      assert.strictEqual(res.valid, true);
      assert.strictEqual(res.clamped, v);
      assert.strictEqual(res.warning, null);
    }

    // Valid integers above safe ceiling (5..10) emit TARGET_ABOVE_SAFE
    for (const v of [5, 8, 10]) {
      const res = validateTargetSetsOverride(v, 4);
      assert.strictEqual(res.valid, true);
      assert.strictEqual(res.clamped, v);
      assert.strictEqual(res.warning.code, "TARGET_ABOVE_SAFE");
    }

    // Out-of-range integers
    assert.deepStrictEqual(validateTargetSetsOverride(0, 4), {
      valid: false,
      clamped: 1,
      warning: null,
    });
    assert.deepStrictEqual(validateTargetSetsOverride(-0, 4), {
      valid: false,
      clamped: 1,
      warning: null,
    });
    assert.deepStrictEqual(validateTargetSetsOverride(-5, 4), {
      valid: false,
      clamped: 1,
      warning: null,
    });
    const over11 = validateTargetSetsOverride(11, 4);
    assert.strictEqual(over11.valid, false);
    assert.strictEqual(over11.clamped, 10);
    assert.strictEqual(over11.warning.code, "TARGET_ABOVE_SAFE");

    // Floats
    assert.deepStrictEqual(validateTargetSetsOverride(2.5, 4), {
      valid: false,
      clamped: 3,
      warning: null,
    });
    const floatHigh = validateTargetSetsOverride(4.6, 4);
    assert.strictEqual(floatHigh.valid, false);
    assert.strictEqual(floatHigh.clamped, 5);
    assert.strictEqual(floatHigh.warning.code, "TARGET_ABOVE_SAFE");
    assert.deepStrictEqual(validateTargetSetsOverride(0.2, 4), {
      valid: false,
      clamped: 1,
      warning: null,
    });
    assert.strictEqual(validateTargetSetsOverride(10.9, 4).clamped, 10);
    assert.strictEqual(validateTargetSetsOverride(-1.5, 4).clamped, 1);

    // Infinity / -Infinity
    const posInf = validateTargetSetsOverride(Infinity, 4);
    assert.strictEqual(posInf.valid, false);
    assert.strictEqual(posInf.clamped, 10);
    assert.strictEqual(posInf.warning.code, "TARGET_ABOVE_SAFE");
    assert.deepStrictEqual(validateTargetSetsOverride(-Infinity, 4), {
      valid: false,
      clamped: 1,
      warning: null,
    });

    // Non-numbers / NaN
    for (const bad of [NaN, null, undefined, "3", "", true, false, {}, []]) {
      assert.deepStrictEqual(validateTargetSetsOverride(bad, 4), {
        valid: false,
        clamped: 1,
        warning: null,
      });
    }

    // Omitted or invalid maxSafeSets defaults safe ceiling to 10 (no bogus warning)
    assert.deepStrictEqual(validateTargetSetsOverride(10, undefined), {
      valid: true,
      clamped: 10,
      warning: null,
    });
    assert.deepStrictEqual(validateTargetSetsOverride(10, null), {
      valid: true,
      clamped: 10,
      warning: null,
    });
  });

  it("checkDaySwapSpacing satisfies all 13 canonical swap matrix rows, circular Long Run wrap, minimal fixtures, and immutability", () => {
    const snapDays = structuredClone(FIXTURE_DAYS);

    // Safe swaps
    for (const [a, b] of [
      ["mon", "tue"],
      ["thu", "wed"],
      ["mon", "sun"],
      ["mon", "sat"],
      ["mon", "mon"],
      ["mon", "unknown"],
    ]) {
      const res = checkDaySwapSpacing(FIXTURE_DAYS, a, b);
      assert.strictEqual(res.safe, true, `Expected safe for swap ${a} <-> ${b}`);
      assert.strictEqual(res.warning, null);
    }

    // Rule (a) only: <48h between strength days (linear & circular wrap Sun -> Mon)
    for (const [a, b] of [
      ["mon", "wed"],
      ["thu", "tue"],
      ["thu", "sun"],
    ]) {
      const res = checkDaySwapSpacing(FIXTURE_DAYS, a, b);
      assert.strictEqual(res.safe, false, `Expected unsafe for swap ${a} <-> ${b}`);
      assert.match(res.warning, /48 hours/i);
    }

    // Rule (b) only: strength immediately before Long Run (regardless of Long Run slot)
    for (const [a, b] of [
      ["fri", "thu"],
      ["sat", "fri"],
      ["sat", "tue"],
    ]) {
      const res = checkDaySwapSpacing(FIXTURE_DAYS, a, b);
      assert.strictEqual(res.safe, false, `Expected unsafe for swap ${a} <-> ${b}`);
      assert.match(res.warning, /Long Run/i);
    }

    // Dual violation: mon <-> fri triggers BOTH Rule (a) and Rule (b)
    const dual = checkDaySwapSpacing(FIXTURE_DAYS, "mon", "fri");
    assert.strictEqual(dual.safe, false);
    assert.match(dual.warning, /48 hours/i);
    assert.match(dual.warning, /Long Run/i);

    // Circular Rule (b): Sunday strength before Monday Long Run
    const swappedLongRunToMon = FIXTURE_DAYS.slice();
    [swappedLongRunToMon[0], swappedLongRunToMon[5]] = [
      swappedLongRunToMon[5],
      swappedLongRunToMon[0],
    ];
    // Now index 0 = sat (Long Run), index 3 = thu (strength), index 5 = mon (strength), index 6 = sun (yoga)
    // Swapping mon (idx 5) <-> sun (idx 6) puts strength at idx 6 (Sun) right before idx 0 (Mon Long Run)!
    const circularLongRun = checkDaySwapSpacing(swappedLongRunToMon, "mon", "sun");
    assert.strictEqual(circularLongRun.safe, false);
    assert.match(circularLongRun.warning, /Long Run/i);

    // Minimal fixture without activities array (canonical sat + running fallback)
    const minimalDays = deepFreeze([
      { id: "mon", primaryCategory: "strength", isRestDay: false },
      { id: "tue", primaryCategory: "running", isRestDay: false },
      { id: "wed", primaryCategory: "running", isRestDay: false },
      { id: "thu", primaryCategory: "strength", isRestDay: false },
      { id: "fri", primaryCategory: "rest", isRestDay: true },
      { id: "sat", primaryCategory: "running", isRestDay: false },
      { id: "sun", primaryCategory: "yoga", isRestDay: false },
    ]);
    assert.strictEqual(checkDaySwapSpacing(minimalDays, "fri", "thu").safe, false);
    assert.strictEqual(checkDaySwapSpacing(minimalDays, "mon", "tue").safe, true);

    // Input array was never mutated
    assert.deepStrictEqual(FIXTURE_DAYS, snapDays);

    // Hostile inputs return safe no-op
    assert.deepStrictEqual(checkDaySwapSpacing(null, "mon", "tue"), {
      safe: true,
      warning: null,
    });
    assert.deepStrictEqual(checkDaySwapSpacing([], "mon", "tue"), {
      safe: true,
      warning: null,
    });
  });
});

// ===========================================================================
// SUITE 4: End-to-End Multi-Machine Scenario, Exhaustive Grid & Seeded Fuzz
// ===========================================================================

describe("Suite 4 — End-to-End Workout Scenario, Exhaustive Warning Grid & Seeded PRNG Fuzz", () => {
  it("end-to-end mon-3 Goblet Squat session integrates live timer, 90s rests, -15s clamp, and all set warning gates with exact 127s active duration", () => {
    const clock = createFakeClock(1_767_139_200_000);
    let timerState = createTimerState();
    let restState = createRestState();
    let activityState = { completedSets: 0, targetSetsOverride: null, completed: false };

    // Start live timer for mon-3
    ({ timerState, restState } = coordinateRestAndActivity(
      timerState,
      restState,
      { type: "START_TIMER", dayId: "mon", activityId: "mon-3" },
      clock.now()
    ));

    // Set 1: 42s active work
    clock.advance(42_000);
    assert.strictEqual(checkCompleteSetAction(activityState, PLAN_GOBLET_SQUAT).requiresConfirm, false);
    activityState = { ...activityState, completedSets: 1 };
    assert.deepStrictEqual(evaluateSetWarnings(activityState, PLAN_GOBLET_SQUAT), []);

    // Auto 90s rest after Set 1 (auto-pauses timer)
    let res = coordinateRestAndActivity(
      timerState,
      restState,
      {
        type: "START_REST",
        seconds: PLAN_GOBLET_SQUAT.restSeconds,
        kind: "inter_set",
        dayId: "mon",
        activityId: "mon-3",
        nextLabel: "Set 2 of 3 — Dumbbell Goblet Squat",
      },
      clock.now()
    );
    ({ timerState, restState } = res);
    assert.strictEqual(res.autoPausedTimer, true);
    assert.strictEqual(timerState.accumulatedMs, 42_000);

    // Wait full 90s rest -> completes & auto-resumes timer
    clock.advance(90_000);
    res = coordinateRestAndActivity(timerState, restState, { type: "TICK_REST" }, clock.now());
    ({ timerState, restState } = res);
    assert.strictEqual(res.justCompleted, true);
    assert.strictEqual(res.autoResumedTimer, true);
    assert.strictEqual(timerState.status, "RUNNING");

    // Set 2: 45s active work -> triggers FINAL_SET banner
    clock.advance(45_000);
    assert.strictEqual(checkCompleteSetAction(activityState, PLAN_GOBLET_SQUAT).requiresConfirm, false);
    activityState = { ...activityState, completedSets: 2 };
    assert.deepStrictEqual(
      evaluateSetWarnings(activityState, PLAN_GOBLET_SQUAT).map((w) => w.code),
      ["FINAL_SET"]
    );
    // Attempting Mark Complete early triggers INCOMPLETE_SETS
    assert.strictEqual(
      checkMarkCompleteAction(activityState, PLAN_GOBLET_SQUAT).gateType,
      "INCOMPLETE_SETS"
    );

    // Auto 90s rest after Set 2; user waits 80s then taps -15s -> clamps to 0 & auto-resumes timer
    res = coordinateRestAndActivity(
      timerState,
      restState,
      {
        type: "START_REST",
        seconds: PLAN_GOBLET_SQUAT.restSeconds,
        kind: "inter_set",
        dayId: "mon",
        activityId: "mon-3",
        nextLabel: "Final Set (3 of 3) — Dumbbell Goblet Squat",
      },
      clock.now()
    );
    ({ timerState, restState } = res);
    clock.advance(80_000);
    res = coordinateRestAndActivity(
      timerState,
      restState,
      { type: "ADJUST_REST", deltaMs: -REST_STEP_MS },
      clock.now()
    );
    ({ timerState, restState } = res);
    assert.strictEqual(res.justCompleted, true);
    assert.strictEqual(res.autoResumedTimer, true);
    assert.strictEqual(restState.status, "COMPLETED");
    assert.strictEqual(timerState.status, "RUNNING");

    // Set 3 (Final Set): 40s active work -> TARGET_REACHED
    clock.advance(40_000);
    assert.strictEqual(checkCompleteSetAction(activityState, PLAN_GOBLET_SQUAT).requiresConfirm, false);
    activityState = { ...activityState, completedSets: 3 };
    assert.deepStrictEqual(
      evaluateSetWarnings(activityState, PLAN_GOBLET_SQUAT).map((w) => w.code),
      ["TARGET_REACHED"]
    );

    // Attempting Set 4 is intercepted by OVER_SET confirmation gate
    const set4Gate = checkCompleteSetAction(activityState, PLAN_GOBLET_SQUAT);
    assert.strictEqual(set4Gate.requiresConfirm, true);
    assert.strictEqual(set4Gate.gateType, "OVER_SET");
    assert.strictEqual(set4Gate.warning.code, "OVER_SET_ACTIVE");

    // Mark Complete now passes without incomplete warning
    assert.strictEqual(
      checkMarkCompleteAction(activityState, PLAN_GOBLET_SQUAT).requiresConfirm,
      false
    );

    // Stop & Save live timer -> exact 42 + 45 + 40 = 127s active work (170s rest excluded!)
    res = coordinateRestAndActivity(timerState, restState, { type: "STOP_SAVE_TIMER" }, clock.now());
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.timerState.status, "IDLE");
    assert.strictEqual(res.savedEntry.durationSeconds, 127);
    assert.strictEqual(res.savedEntry.durationMs, 127_000);
    assert.strictEqual(formatDuration(res.savedEntry.durationSeconds), "02:07");
  });

  it("exhaustive evaluateSetWarnings invariant grid sweep across 1,000+ parameter combinations", () => {
    const rank = {
      MAX_SAFE_EXCEEDED: 1,
      OVER_SET_ACTIVE: 2,
      TARGET_ABOVE_SAFE: 3,
      FINAL_SET: 4,
      SINGLE_SET: 5,
      TARGET_REACHED: 6,
    };

    let checked = 0;
    for (let planTarget = 1; planTarget <= 5; planTarget += 1) {
      for (const maxSafe of [planTarget, planTarget + 1]) {
        const plan = Object.freeze({
          id: "grid-1",
          targetSets: planTarget,
          maxSafeSets: maxSafe,
          optional: false,
        });
        for (const override of [null, 1, planTarget, maxSafe, maxSafe + 1, maxSafe + 2]) {
          for (let completedSets = 0; completedSets <= 8; completedSets += 1) {
            for (const completed of [false, true]) {
              const st = Object.freeze({
                completedSets,
                targetSetsOverride: override,
                completed,
              });
              const warnings = evaluateSetWarnings(st, plan);
              const codes = warnings.map((w) => w.code);

              // Strict priority monotonicity (no duplicates, strictly ascending rank)
              for (let i = 1; i < codes.length; i += 1) {
                assert.ok(
                  rank[codes[i - 1]] < rank[codes[i]],
                  `Priority order violated: ${codes.join(", ")}`
                );
              }

              // MAX_SAFE_EXCEEDED and OVER_SET_ACTIVE never co-exist
              assert.ok(
                !(codes.includes("MAX_SAFE_EXCEEDED") && codes.includes("OVER_SET_ACTIVE"))
              );

              // At most one of FINAL_SET / SINGLE_SET / TARGET_REACHED, and none when completed
              const progressCodes = codes.filter((c) =>
                ["FINAL_SET", "SINGLE_SET", "TARGET_REACHED"].includes(c)
              );
              assert.ok(progressCodes.length <= 1);
              if (completed) {
                assert.strictEqual(progressCodes.length, 0);
              }

              // Agreement with gates on effectiveTargetSets
              const eff = resolveEffectiveTargetSets(st, plan);
              assert.strictEqual(
                checkCompleteSetAction(st, plan).requiresConfirm,
                completedSets >= eff
              );
              assert.strictEqual(
                checkMarkCompleteAction(st, plan).requiresConfirm,
                !completed && completedSets < eff
              );

              checked += 1;
            }
          }
        }
      }
    }
    assert.ok(checked >= 1_080, `Expected >= 1080 combinations checked, got ${checked}`);
  });

  it("deterministic seeded PRNG 250-step fuzz test across coordinateRestAndActivity maintains all cross-machine invariants and deepFreeze immutability", () => {
    const rand = mulberry32(0x5731d350);
    const clock = createFakeClock(1_767_139_200_000);
    let t = createTimerState();
    let r = createRestState();

    const activities = [
      ["mon", "mon-1"],
      ["mon", "mon-3"],
      ["thu", "thu-3"],
      ["sat", "sat-3"],
      ["", ""], // occasional invalid activity
    ];

    for (let step = 0; step < 250; step += 1) {
      // Advance clock (including occasional small backward NTP jitter)
      const jitterRoll = rand();
      const delta =
        jitterRoll < 0.08
          ? -Math.floor(rand() * 5_000)
          : Math.floor(rand() * 90_000);
      clock.advance(delta);
      const now = clock.now();

      const pick = Math.floor(rand() * 14);
      let event;
      switch (pick) {
        case 0: {
          const [dayId, activityId] = activities[Math.floor(rand() * activities.length)];
          event = { type: "START_TIMER", dayId, activityId };
          break;
        }
        case 1:
          event = { type: "PAUSE_TIMER" };
          break;
        case 2:
          event = { type: "RESUME_TIMER" };
          break;
        case 3:
          event = { type: "STOP_SAVE_TIMER" };
          break;
        case 4:
          event = { type: "RESET_TIMER" };
          break;
        case 5: {
          const secChoices = [0, -10, 10, 30, 60, 90, 650];
          const seconds = secChoices[Math.floor(rand() * secChoices.length)];
          event = {
            type: "START_REST",
            seconds,
            kind: rand() < 0.5 ? "inter_set" : "inter_activity",
            dayId: "mon",
            activityId: "mon-3",
            nextLabel: `Step ${step}`,
          };
          break;
        }
        case 6:
          event = { type: "TICK_REST" };
          break;
        case 7:
          event = { type: "PAUSE_REST" };
          break;
        case 8:
          event = { type: "RESUME_REST" };
          break;
        case 9:
          event = {
            type: "ADJUST_REST",
            deltaMs: rand() < 0.5 ? REST_STEP_MS : -REST_STEP_MS,
          };
          break;
        case 10:
          event = { type: "SKIP_REST" };
          break;
        case 11:
          event = { type: "DISMISS_REST" };
          break;
        case 12:
          event = { type: "NOOP_UNKNOWN" };
          break;
        default:
          event = null;
          break;
      }

      const prevT = deepFreeze(t);
      const prevR = deepFreeze(r);
      const snapT = structuredClone(prevT);
      const snapR = structuredClone(prevR);

      const res = coordinateRestAndActivity(prevT, prevR, event, now);

      // Strict immutability
      assert.deepStrictEqual(prevT, snapT, `Timer mutated at step ${step}`);
      assert.deepStrictEqual(prevR, snapR, `Rest mutated at step ${step}`);

      t = res.timerState;
      r = res.restState;

      // Primary no-double-counting invariant
      assert.strictEqual(
        t.status === "RUNNING" && r.status === "RESTING",
        false,
        `Double-counting invariant broken at step ${step}`
      );

      // Bounded numeric invariants (zero NaN / Infinity / negative)
      const elapsed = getElapsedMs(t, now);
      const remaining = getRemainingMs(r, now);
      const ratio = getProgressRatio(r, now);
      assert.ok(Number.isFinite(elapsed) && elapsed >= 0, `Invalid elapsed at step ${step}`);
      assert.ok(
        Number.isFinite(remaining) && remaining >= 0 && remaining <= MAX_REST_MS,
        `Invalid remaining at step ${step}`
      );
      assert.ok(Number.isFinite(ratio) && ratio >= 0 && ratio <= 1, `Invalid ratio at step ${step}`);

      // Timer structural invariants I1 & I4
      if (t.status === "IDLE") {
        assert.strictEqual(t.dayId, null);
        assert.strictEqual(t.activityId, null);
        assert.strictEqual(t.startedAtMs, null);
        assert.strictEqual(t.accumulatedMs, 0);
        assert.strictEqual(t.pausedByRest, false);
      } else {
        const activeKey = getActivityKey(t.dayId, t.activityId);
        assert.strictEqual(
          Object.hasOwn(t.drafts, activeKey),
          false,
          `Invariant I4 violated at step ${step}`
        );
      }

      // Rest structural invariants & single-fire completion
      if (r.status === "IDLE") {
        assert.strictEqual(r.remainingMs, 0);
        assert.strictEqual(r.endAtMs, null);
        assert.strictEqual(r.completionHandled, false);
      }
      if (res.justCompleted) {
        assert.strictEqual(prevR.completionHandled, false);
        assert.strictEqual(r.status, "COMPLETED");
        assert.strictEqual(r.completionHandled, true);
      }
    }
  });
});

// ===========================================================================
// SUITE 5: Adversarial Hardening & Regression Tests (Bugs 1–5)
// ===========================================================================

describe("Suite 5 — Adversarial Hardening & Regression Tests (Bugs 1–5)", () => {
  const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;
  const STRICT_ISO_RE =
    /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
  const INVALID_NOW_VALUES = [
    NaN,
    Infinity,
    -Infinity,
    -1,
    -1_000,
    null,
    "5000",
    Number.MAX_SAFE_INTEGER,
    1e21,
  ];

  it("Bug 1a: canStopAndSave and stopAndSaveTimer strictly agree on all invalid nowMs (never save bogus 12h sessions)", () => {
    const runningZero = deepFreeze(startTimer(createTimerState(), "mon", "mon-3", 10_000));

    for (const badNow of INVALID_NOW_VALUES) {
      assert.strictEqual(
        getElapsedMs(runningZero, badNow),
        0,
        `Expected 0ms elapsed for badNow=${String(badNow)}`
      );
      assert.strictEqual(
        canStopAndSave(runningZero, badNow),
        false,
        `Expected canStopAndSave=false for badNow=${String(badNow)}`
      );
      const res = stopAndSaveTimer(runningZero, badNow);
      assert.strictEqual(
        res.error,
        "MIN_DURATION_REQUIRED",
        `Expected MIN_DURATION_REQUIRED for badNow=${String(badNow)}`
      );
      assert.strictEqual(res.savedEntry, null);
      assert.strictEqual(res.nextState, runningZero);
    }

    // When accumulatedMs >= 1000ms (RUNNING or PAUSED), stopAndSaveTimer agrees with canStopAndSave=true
    // and emits coherent strict ISO-8601 timestamps without jumping 57 years forward.
    const paused5s = deepFreeze(pauseTimer(runningZero, 15_000));
    const resumed5s = deepFreeze(resumeTimer(paused5s, 20_000));
    for (const candidate of [paused5s, resumed5s]) {
      for (const badNow of INVALID_NOW_VALUES) {
        assert.strictEqual(canStopAndSave(candidate, badNow), true);
        const res = stopAndSaveTimer(candidate, badNow);
        assert.strictEqual(res.error, undefined);
        assert.strictEqual(res.savedEntry.durationMs, 5_000);
        assert.strictEqual(res.savedEntry.durationSeconds, 5);
        assert.match(res.savedEntry.startedAt, STRICT_ISO_RE);
        assert.match(res.savedEntry.endedAt, STRICT_ISO_RE);
        assert.ok(Date.parse(res.savedEntry.endedAt) >= Date.parse(res.savedEntry.startedAt));
        // Coherent with fake-clock anchor (<= 20_000ms, NOT Date.now() ~1.79e12)
        assert.ok(Date.parse(res.savedEntry.endedAt) <= 25_000);
      }
    }
  });

  it("Bug 1b: pauseTimer and startTimer switching never explode accumulatedMs to Date.now() on invalid nowMs", () => {
    const running0 = deepFreeze(startTimer(createTimerState(), "mon", "mon-3", 10_000));
    const running5s = deepFreeze(resumeTimer(pauseTimer(running0, 15_000), 20_000));

    for (const badNow of INVALID_NOW_VALUES) {
      const p0 = pauseTimer(running0, badNow);
      assert.strictEqual(p0.status, "PAUSED");
      assert.strictEqual(p0.accumulatedMs, 0, `pauseTimer exploded for badNow=${String(badNow)}`);

      const p5 = pauseTimer(running5s, badNow);
      assert.strictEqual(p5.status, "PAUSED");
      assert.strictEqual(p5.accumulatedMs, 5_000, `pauseTimer exploded for badNow=${String(badNow)}`);

      const switched = startTimer(running5s, "mon", "mon-4", badNow);
      assert.strictEqual(switched.status, "RUNNING");
      assert.strictEqual(switched.activityId, "mon-4");
      assert.strictEqual(
        switched.drafts[getActivityKey("mon", "mon-3")].accumulatedMs,
        5_000,
        `startTimer switch draft exploded for badNow=${String(badNow)}`
      );
      assert.ok(switched.startedAtMs >= 0 && switched.startedAtMs <= MAX_VALID_EPOCH_MS);
    }
  });

  it("Bug 1c: rest-timer.js aligns epoch bounds [0, MAX_VALID_EPOCH_MS], prevents 1e21 instant expiry, and never jumps to Date.now() on invalid nowMs", () => {
    // startRest with 1e21 falls back to valid epoch (no IEEE-754 precision instant-expiry)
    const rBig = startRest(createRestState(), { seconds: 60 }, 1e21);
    assert.strictEqual(rBig.status, "RESTING");
    assert.ok(rBig.endAtMs >= 60_000 && rBig.endAtMs <= MAX_VALID_EPOCH_MS + MAX_REST_MS);
    assert.strictEqual(getRemainingMs(rBig, 1e21), 60_000);
    assert.strictEqual(tickRest(rBig, 1e21).status, "RESTING");

    // Fake-clock RESTING countdown queried/mutated with invalid nowMs never falsely expires to COMPLETED
    const rFake = deepFreeze(startRest(createRestState(), { seconds: 60 }, 10_000));
    const rTicked = deepFreeze(tickRest(rFake, 30_000)); // 40_000ms left
    const rPaused = deepFreeze(pauseRest(rFake, 30_000)); // PAUSED with 40_000ms left

    for (const badNow of INVALID_NOW_VALUES) {
      assert.strictEqual(
        getRemainingMs(rFake, badNow),
        60_000,
        `getRemainingMs(rFake) failed for badNow=${String(badNow)}`
      );
      assert.strictEqual(
        getRemainingMs(rTicked, badNow),
        40_000,
        `getRemainingMs(rTicked) failed for badNow=${String(badNow)}`
      );

      // tickRest is a safe no-op on invalid nowMs
      assert.strictEqual(tickRest(rFake, badNow), rFake);
      assert.strictEqual(tickRest(rTicked, badNow), rTicked);

      // pauseRest freezes at last clamped remainingMs without jumping to Date.now()
      const pausedFromBad = pauseRest(rTicked, badNow);
      assert.strictEqual(pausedFromBad.status, "PAUSED");
      assert.strictEqual(pausedFromBad.remainingMs, 40_000);
      assert.strictEqual(pausedFromBad.endAtMs, null);

      // adjustRest while RESTING is a safe no-op on invalid nowMs
      assert.strictEqual(adjustRest(rFake, REST_STEP_MS, badNow), rFake);
      assert.strictEqual(adjustRest(rFake, -REST_STEP_MS, badNow), rFake);

      // adjustRest while PAUSED does not depend on nowMs and continues to work cleanly
      const adjPausedPlus = adjustRest(rPaused, REST_STEP_MS, badNow);
      assert.strictEqual(adjPausedPlus.status, "PAUSED");
      assert.strictEqual(adjPausedPlus.remainingMs, 55_000);
      const adjPausedMinus = adjustRest(rPaused, -45_000, badNow);
      assert.strictEqual(adjPausedMinus.status, "COMPLETED");
    }
  });

  it("Bug 1d: coordinateRestAndActivity avoids clock split-brain and Date.now() explosions on -1000, NaN, and 1e21", () => {
    const runningAt10k = deepFreeze(startTimer(createTimerState(), "mon", "mon-3", 10_000));
    const idleRest = deepFreeze(createRestState());

    // Exact Challenger 1 reproducer: START_REST with nowMs = -1_000
    const resNeg = coordinateRestAndActivity(
      runningAt10k,
      idleRest,
      { type: "START_REST", seconds: 60 },
      -1_000
    );
    assert.strictEqual(resNeg.timerState.status, "PAUSED");
    assert.strictEqual(resNeg.timerState.accumulatedMs, 0);
    assert.strictEqual(resNeg.timerState.pausedByRest, true);
    assert.strictEqual(resNeg.restState.status, "RESTING");
    // Valid epoch fallback (NOT negative or 59_000 split-brain from -1_000)
    assert.ok(
      resNeg.restState.endAtMs > 1_000_000_000_000 &&
        resNeg.restState.endAtMs <= MAX_VALID_EPOCH_MS + MAX_REST_MS
    );

    // STOP_SAVE_TIMER with NaN / 1e21 / -1000 enforces <1s guard cleanly
    for (const badNow of [NaN, -1_000, 1e21, null, "5000"]) {
      const stopRes = coordinateRestAndActivity(
        runningAt10k,
        idleRest,
        { type: "STOP_SAVE_TIMER" },
        badNow
      );
      assert.strictEqual(stopRes.error, "MIN_DURATION_REQUIRED");
      assert.strictEqual(stopRes.savedEntry, null);
      assert.strictEqual(stopRes.timerState.status, "RUNNING");
    }

    // TICK_REST with NaN / 1e21 / -1000 keeps fake-clock rest RESTING (never falsely expires)
    const restingAt10k = deepFreeze(startRest(createRestState(), { seconds: 60 }, 10_000));
    for (const badNow of [NaN, -1_000, 1e21, null, "5000"]) {
      const tickRes = coordinateRestAndActivity(
        createTimerState(),
        restingAt10k,
        { type: "TICK_REST" },
        badNow
      );
      assert.strictEqual(tickRes.restState.status, "RESTING");
      assert.strictEqual(tickRes.justCompleted, false);
    }

    // Omitted nowMs captures one coherent Date.now() snapshot shared across both machines
    const liveRun = startTimer(createTimerState(), "mon", "mon-3");
    const liveStartRest = coordinateRestAndActivity(
      liveRun,
      createRestState(),
      { type: "START_REST", seconds: 60 }
    );
    assert.strictEqual(liveStartRest.timerState.status, "PAUSED");
    assert.strictEqual(liveStartRest.restState.status, "RESTING");
  });

  it("Bug 2: blocks ALL Object.prototype method-shadowing keys across hydrateTimer, cloneDrafts, startTimer, and serializeTimer", () => {
    const validEntry = {
      accumulatedMs: 1_000,
      firstStartedAtIso: "2026-01-01T00:00:00.000Z",
    };
    const shadowingKeys = [
      "toString",
      "valueOf",
      "hasOwnProperty",
      "toLocaleString",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "__defineGetter__",
      "__defineSetter__",
      "__lookupGetter__",
      "__lookupSetter__",
      "constructor",
      "prototype",
      "toJSON",
    ];

    const hostileDrafts = {};
    for (const k of shadowingKeys) {
      hostileDrafts[k] = validEntry;
    }
    hostileDrafts["mon::mon-3"] = validEntry;

    // Also include literal "__proto__" in raw JSON string
    const rawJson = JSON.stringify({
      schemaVersion: 1,
      status: "IDLE",
      drafts: hostileDrafts,
    }).replace('"drafts":{', '"drafts":{"__proto__":{"accumulatedMs":1000,"firstStartedAtIso":"2026-01-01T00:00:00.000Z"},');

    const hydrated = hydrateTimer(rawJson, 10_000);
    assert.deepStrictEqual(Object.keys(hydrated.drafts), ["mon::mon-3"]);
    assert.strictEqual(String(hydrated.drafts), "[object Object]");
    assert.strictEqual(hydrated.drafts.hasOwnProperty("mon::mon-3"), true);
    assert.strictEqual(hydrated.drafts.hasOwnProperty("toString"), false);
    assert.strictEqual(JSON.stringify(hydrated.drafts), JSON.stringify({ "mon::mon-3": validEntry }));

    // Direct state transitions (pauseTimer / resumeTimer / resetTimer / serializeTimer) also strip shadowing keys
    const hostileState = {
      dayId: "mon",
      activityId: "mon-1",
      status: "RUNNING",
      startedAtMs: 1_000,
      accumulatedMs: 2_000,
      firstStartedAtIso: "2026-01-01T00:00:00.000Z",
      pausedByRest: false,
      drafts: hostileDrafts,
    };
    const paused = pauseTimer(hostileState, 3_000);
    assert.deepStrictEqual(Object.keys(paused.drafts), ["mon::mon-3"]);
    assert.strictEqual(String(paused.drafts), "[object Object]");

    const serialized = JSON.parse(serializeTimer(hostileState));
    assert.deepStrictEqual(Object.keys(serialized.drafts), ["mon::mon-3"]);
  });

  it("Bug 3: isValidIsoString enforces strict ISO-8601 format and rejects V8 loose Date.parse strings", () => {
    const nonIsoValues = [
      "hello 5",
      "1",
      "2026",
      "Jan 1 2026",
      "2026-01-01",
      "2026-99-99T99:99:99.000Z",
      "",
    ];

    for (const badIso of nonIsoValues) {
      const h = hydrateTimer(
        {
          status: "PAUSED",
          dayId: "mon",
          activityId: "mon-3",
          accumulatedMs: 5_000,
          firstStartedAtIso: badIso,
          drafts: {
            "mon::mon-4": { accumulatedMs: 2_000, firstStartedAtIso: badIso },
          },
        },
        10_000
      );
      assert.match(h.firstStartedAtIso, STRICT_ISO_RE, `Expected strict ISO for badIso=${badIso}`);
      assert.notStrictEqual(h.firstStartedAtIso, badIso);
      assert.match(h.drafts["mon::mon-4"].firstStartedAtIso, STRICT_ISO_RE);

      const saved = stopAndSaveTimer(h, 10_000);
      assert.match(saved.savedEntry.startedAt, STRICT_ISO_RE);
      assert.match(saved.savedEntry.endedAt, STRICT_ISO_RE);
    }

    // Direct stopAndSaveTimer bypass with non-ISO firstStartedAtIso also emits strict ISO
    const directSaved = stopAndSaveTimer(
      {
        status: "PAUSED",
        dayId: "mon",
        activityId: "mon-3",
        startedAtMs: null,
        accumulatedMs: 5_000,
        firstStartedAtIso: "hello 5",
        pausedByRest: false,
        drafts: {},
      },
      10_000
    );
    assert.match(directSaved.savedEntry.startedAt, STRICT_ISO_RE);
    assert.notStrictEqual(directSaved.savedEntry.startedAt, "hello 5");

    // Valid ISO-8601 variants (Z, fractional digits, offsets, extended 6-digit year) are accepted
    const validIsos = [
      "2026-01-01T00:00:00Z",
      "2026-01-01T00:00:00.123Z",
      "2026-01-01T00:00:00.123456+02:00",
      "+275760-09-13T00:00:00.000Z",
    ];
    for (const goodIso of validIsos) {
      const h = hydrateTimer(
        {
          status: "PAUSED",
          dayId: "mon",
          activityId: "mon-3",
          accumulatedMs: 5_000,
          firstStartedAtIso: goodIso,
          drafts: {},
        },
        10_000
      );
      assert.strictEqual(h.firstStartedAtIso, goodIso);
    }
  });

  it("Bug 4: hostile null, undefined, Array, and primitive state inputs never leak raw non-state values in timer.js or rest-timer.js", () => {
    const cleanTimer = createTimerState();
    const cleanRest = createRestState();
    const hostileStates = [null, undefined, [], 42, "str", true];

    for (const bad of hostileStates) {
      // timer.js
      assert.strictEqual(getElapsedMs(bad, 1_000), 0);
      assert.strictEqual(getActivityElapsedMs(bad, "mon", "mon-1", 1_000), 0);
      assert.strictEqual(canStopAndSave(bad, 1_000), false);
      assert.deepStrictEqual(pauseTimer(bad, 1_000), cleanTimer);
      assert.deepStrictEqual(resumeTimer(bad, 1_000), cleanTimer);
      assert.deepStrictEqual(resetTimer(bad), cleanTimer);
      assert.deepStrictEqual(startTimer(bad, "", "", 1_000), cleanTimer);
      assert.strictEqual(startTimer(bad, "mon", "mon-1", 1_000).status, "RUNNING");

      const stopRes = stopAndSaveTimer(bad, 1_000);
      assert.strictEqual(stopRes.error, "MIN_DURATION_REQUIRED");
      assert.strictEqual(stopRes.savedEntry, null);
      assert.deepStrictEqual(stopRes.nextState, cleanTimer);

      assert.deepStrictEqual(hydrateTimer(serializeTimer(bad), 1_000), cleanTimer);

      // rest-timer.js
      assert.strictEqual(getRemainingMs(bad, 1_000), 0);
      assert.strictEqual(getProgressRatio(bad, 1_000), 0);
      assert.deepStrictEqual(tickRest(bad, 1_000), cleanRest);
      assert.deepStrictEqual(pauseRest(bad, 1_000), cleanRest);
      assert.deepStrictEqual(resumeRest(bad, 1_000), cleanRest);
      assert.deepStrictEqual(adjustRest(bad, REST_STEP_MS, 1_000), cleanRest);
      assert.deepStrictEqual(skipRest(bad), cleanRest);
      assert.deepStrictEqual(dismissRest(bad), cleanRest);
      assert.strictEqual(startRest(bad, { seconds: 30 }, 1_000).status, "RESTING");

      const coord = coordinateRestAndActivity(bad, bad, { type: "TICK_REST" }, 1_000);
      assert.deepStrictEqual(coord.timerState, cleanTimer);
      assert.deepStrictEqual(coord.restState, cleanRest);
    }
  });

  it("Bug 5: enforces I4 in pauseTimer/resumeTimer, cloneDrafts/serializeTimer symmetry, -0 normalization, and non-running Long Run title guard", () => {
    // 5a: Challenger 1 exact reproducer for I4 & cloneDrafts/serializeTimer symmetry
    const corruptRunning = deepFreeze({
      dayId: "mon",
      activityId: "mon-1",
      status: "RUNNING",
      startedAtMs: 1_000,
      accumulatedMs: 0,
      firstStartedAtIso: "1970-01-01T00:00:01.000Z",
      pausedByRest: false,
      drafts: {
        "mon::mon-1": { accumulatedMs: 9_999, firstStartedAtIso: "1970-01-01T00:00:00.000Z" },
        "mon::mon-2": { accumulatedMs: 4_000, firstStartedAtIso: null },
        "mon::mon-3": { accumulatedMs: 3_000, firstStartedAtIso: "1970-01-01T00:00:00.000Z" },
      },
    });

    const p = pauseTimer(corruptRunning, 3_000);
    assert.deepStrictEqual(Object.keys(p.drafts), ["mon::mon-3"]);
    assert.strictEqual(Object.hasOwn(p.drafts, "mon::mon-1"), false);
    assert.deepStrictEqual(hydrateTimer(serializeTimer(p), 4_000).drafts, p.drafts);

    // Corrupt PAUSED (rest-paused -> manual pause AND resumeTimer) also purge active key from drafts
    const corruptPausedByRest = deepFreeze({
      dayId: "mon",
      activityId: "mon-1",
      status: "PAUSED",
      startedAtMs: null,
      accumulatedMs: 2_000,
      firstStartedAtIso: "1970-01-01T00:00:01.000Z",
      pausedByRest: true,
      drafts: {
        "mon::mon-1": { accumulatedMs: 9_999, firstStartedAtIso: "1970-01-01T00:00:00.000Z" },
        "mon::mon-4": { accumulatedMs: 1_500, firstStartedAtIso: "1970-01-01T00:00:00.000Z" },
      },
    });
    const manualFromRest = pauseTimer(corruptPausedByRest, 4_000, { byRest: false });
    assert.deepStrictEqual(Object.keys(manualFromRest.drafts), ["mon::mon-4"]);
    const resumed = resumeTimer(corruptPausedByRest, 5_000);
    assert.deepStrictEqual(Object.keys(resumed.drafts), ["mon::mon-4"]);

    // 5b: -0 normalization across timer.js & rest-timer.js
    const sNegZero = startTimer(createTimerState(), "mon", "mon-1", -0);
    assert.strictEqual(Object.is(sNegZero.startedAtMs, 0), true);
    assert.strictEqual(Object.is(sNegZero.accumulatedMs, 0), true);
    const pNegZero = pauseTimer(sNegZero, -0);
    assert.strictEqual(Object.is(pNegZero.accumulatedMs, 0), true);
    const rNegZero = resumeTimer(pNegZero, -0);
    assert.strictEqual(Object.is(rNegZero.startedAtMs, 0), true);
    const hNegZero = hydrateTimer(
      {
        status: "RUNNING",
        dayId: "mon",
        activityId: "mon-1",
        startedAtMs: -0,
        accumulatedMs: -0,
        firstStartedAtIso: "1970-01-01T00:00:00.000Z",
        drafts: {},
      },
      -0
    );
    assert.strictEqual(Object.is(hNegZero.startedAtMs, 0), true);
    assert.strictEqual(Object.is(hNegZero.accumulatedMs, 0), true);

    const restNegZero = startRest(createRestState(), { seconds: 60 }, -0);
    assert.strictEqual(Object.is(restNegZero.endAtMs, 60_000), true);
    assert.strictEqual(Object.is(getRemainingMs(restNegZero, 60_000), 0), true);
    assert.strictEqual(Object.is(getProgressRatio(restNegZero, 60_000), 0), true);

    // 5c: set-warnings.js non-running yoga day titled "Post Long Run Recovery Yoga" is NOT misclassified as a Long Run
    const customDays = deepFreeze([
      { id: "mon", primaryCategory: "strength", title: "Strength A", isRestDay: false },
      { id: "tue", primaryCategory: "running", title: "Easy Run", isRestDay: false },
      { id: "wed", primaryCategory: "running", title: "Tempo Run", isRestDay: false },
      { id: "thu", primaryCategory: "strength", title: "Strength B", isRestDay: false },
      { id: "fri", primaryCategory: "rest", title: "Rest Day", isRestDay: true },
      {
        id: "sat",
        primaryCategory: "running",
        title: "Weekend Long Run",
        isRestDay: false,
        activities: [{ id: "sat-3", slug: "long-run-endurance" }],
      },
      {
        id: "sun",
        primaryCategory: "yoga",
        title: "Post Long Run Recovery Yoga",
        isRestDay: false,
        activities: [{ id: "sun-1", slug: "legs-up-wall" }],
      },
    ]);
    // Swapping mon (strength) <-> sat (Long Run) puts Long Run at Mon (prev Sun yoga) and strength at Sat (prev Fri rest, next Sun yoga)
    // Must be safe: Sun is yoga, NOT a Long Run!
    const swapRes = checkDaySwapSpacing(customDays, "mon", "sat");
    assert.strictEqual(swapRes.safe, true);
    assert.strictEqual(swapRes.warning, null);

    // Minimal fixture with omitted primaryCategory & "Long Run" title still triggers guardrail
    const untypedTitleDays = deepFreeze([
      { id: "mon", primaryCategory: "strength", isRestDay: false },
      { id: "tue", primaryCategory: "running", isRestDay: false },
      { id: "wed", primaryCategory: "running", isRestDay: false },
      { id: "thu", primaryCategory: "strength", isRestDay: false },
      { id: "fri", primaryCategory: "rest", isRestDay: true },
      { id: "sat", title: "Marathon Long Run", isRestDay: false },
      { id: "sun", primaryCategory: "yoga", isRestDay: false },
    ]);
    assert.strictEqual(checkDaySwapSpacing(untypedTitleDays, "fri", "thu").safe, false);
  });
});

// ===========================================================================
// SUITE 6: Deep Adversarial Hardening Regressions (Iter 3)
// ===========================================================================

describe("Suite 6 — Deep Adversarial Hardening Regressions (Iter 3: Built-In Non-Plain Objects, Gregorian Calendar ISO & No-Op Draft Sanitization)", () => {
  class FakeState {
    constructor() {
      this.status = "PAUSED";
      this.dayId = "mon";
      this.activityId = "mon-1";
      this.accumulatedMs = 5_000;
      this.totalMs = 60_000;
      this.remainingMs = 30_000;
      this.endAtMs = 90_000;
      this.completionHandled = false;
    }
  }

  function assertCleanFrozenPlainTimer(state, expectedStatus = "IDLE") {
    assert.strictEqual(Object.getPrototypeOf(state), Object.prototype);
    assert.strictEqual(Object.isFrozen(state), true);
    assert.strictEqual(Object.getPrototypeOf(state.drafts), Object.prototype);
    assert.strictEqual(Object.isFrozen(state.drafts), true);
    assert.strictEqual(state.status, expectedStatus);
    assert.strictEqual(String(state.drafts), "[object Object]");
  }

  function assertCleanFrozenPlainRest(state, expectedStatus = "IDLE") {
    assert.strictEqual(Object.getPrototypeOf(state), Object.prototype);
    assert.strictEqual(Object.isFrozen(state), true);
    assert.strictEqual(state.status, expectedStatus);
    assert.strictEqual(Object.keys(state).length, 9);
  }

  it("Fix A1: rejects ALL built-in non-plain objects and class instances across every timer.js & rest-timer.js export", () => {
    const cleanTimer = createTimerState();
    const cleanRest = createRestState();
    const resting = startRest(cleanRest, { seconds: 10 }, 1_000);
    const completed = tickRest(resting, 11_000);

    const nonPlainInputs = [
      new Date(),
      new Map([["status", "PAUSED"]]),
      new Set(["PAUSED"]),
      /regex/,
      new Error("boom"),
      new Uint8Array([1, 2, 3]),
      new Number(1),
      new String("a"),
      new Boolean(true),
      new FakeState(),
    ];

    for (const bad of nonPlainInputs) {
      // timer.js read-only & mutating exports
      assert.strictEqual(getElapsedMs(bad, 1_000), 0);
      assert.strictEqual(getActivityElapsedMs(bad, "mon", "mon-1", 1_000), 0);
      assert.strictEqual(canStopAndSave(bad, 1_000), false);

      for (const out of [
        normalizeTimerState(bad, 1_000),
        pauseTimer(bad, 1_000),
        resumeTimer(bad, 1_000),
        resetTimer(bad),
        startTimer(bad, "", "", 1_000),
        stopAndSaveTimer(bad, 1_000).nextState,
        hydrateTimer(bad, 1_000),
        hydrateTimer(serializeTimer(bad), 1_000),
      ]) {
        assertCleanFrozenPlainTimer(out, "IDLE");
        assert.deepStrictEqual(out, cleanTimer);
        assert.notStrictEqual(out, bad);
      }

      const startedFromBad = startTimer(bad, "mon", "mon-1", 1_000);
      assertCleanFrozenPlainTimer(startedFromBad, "RUNNING");
      assert.strictEqual(startedFromBad.dayId, "mon");
      assert.strictEqual(startedFromBad.activityId, "mon-1");

      // rest-timer.js read-only & mutating exports
      assert.strictEqual(getRemainingMs(bad, 1_000), 0);
      assert.strictEqual(getProgressRatio(bad, 1_000), 0);
      assert.strictEqual(didRestJustComplete(bad, completed), false);
      assert.strictEqual(didRestJustComplete(resting, bad), false);

      for (const out of [
        tickRest(bad, 1_000),
        pauseRest(bad, 1_000),
        resumeRest(bad, 1_000),
        adjustRest(bad, REST_STEP_MS, 1_000),
        skipRest(bad),
        dismissRest(bad),
        startRest(bad, bad, 1_000),
      ]) {
        assertCleanFrozenPlainRest(out, "IDLE");
        assert.deepStrictEqual(out, cleanRest);
        assert.notStrictEqual(out, bad);
      }

      const restStarted = startRest(bad, { seconds: 30 }, 1_000);
      assertCleanFrozenPlainRest(restStarted, "RESTING");
      assert.strictEqual(restStarted.totalMs, 30_000);

      // coordinateRestAndActivity with non-plain states and events
      const coord = coordinateRestAndActivity(bad, bad, { type: "TICK_REST" }, 1_000);
      assertCleanFrozenPlainTimer(coord.timerState, "IDLE");
      assertCleanFrozenPlainRest(coord.restState, "IDLE");
      assert.deepStrictEqual(coord.timerState, cleanTimer);
      assert.deepStrictEqual(coord.restState, cleanRest);

      const coordBadEvent = coordinateRestAndActivity(cleanTimer, cleanRest, bad, 1_000);
      assert.strictEqual(coordBadEvent.timerState, cleanTimer);
      assert.strictEqual(coordBadEvent.restState, cleanRest);
    }

    // Challenger 1 exact reproducer: payload: new Map() must NOT hijack flat seconds: 60
    const mapPayloadRes = coordinateRestAndActivity(
      startTimer(cleanTimer, "mon", "mon-3", 0),
      cleanRest,
      { type: "START_REST", seconds: 60, payload: new Map() },
      2_000
    );
    assertCleanFrozenPlainRest(mapPayloadRes.restState, "RESTING");
    assert.strictEqual(mapPayloadRes.restState.totalMs, 60_000);
    assert.strictEqual(mapPayloadRes.autoPausedTimer, true);
    assertCleanFrozenPlainTimer(mapPayloadRes.timerState, "PAUSED");
  });

  it("Fix A2: normalizes malformed plain objects ({}, Object.create(null), BOGUS, missing active IDs/timing) cleanly across both modules", () => {
    const cleanTimer = createTimerState();
    const cleanRest = createRestState();
    const resting = startRest(cleanRest, { seconds: 10 }, 1_000);
    const pausedRest = pauseRest(resting, 4_000);
    const completed = tickRest(resting, 11_000);

    const malformedTimers = [
      {},
      Object.create(null),
      { status: "BOGUS" },
      { status: "PAUSED" },
      { status: "RUNNING" },
      { status: "RUNNING", dayId: "", activityId: "mon-1" },
      { status: "PAUSED", dayId: "mon", activityId: "   " },
      Object.assign(Object.create(null), { status: "PAUSED" }),
    ];

    for (const bad of malformedTimers) {
      assert.strictEqual(getElapsedMs(bad, 5_000), 0);
      assert.strictEqual(canStopAndSave(bad, 5_000), false);
      for (const out of [
        normalizeTimerState(bad, 5_000),
        pauseTimer(bad, 5_000),
        resumeTimer(bad, 5_000),
        startTimer(bad, "", "", 5_000),
        stopAndSaveTimer(bad, 5_000).nextState,
        resetTimer(bad),
      ]) {
        assertCleanFrozenPlainTimer(out, "IDLE");
        assert.deepStrictEqual(out, cleanTimer);
      }
    }

    // Object.create(null) with valid IDLE fields normalizes to Object.prototype frozen state
    const nullProtoIdle = Object.assign(Object.create(null), {
      status: "IDLE",
      dayId: null,
      activityId: null,
      startedAtMs: null,
      accumulatedMs: 0,
      firstStartedAtIso: null,
      pausedByRest: false,
      drafts: Object.create(null),
    });
    const normNullProto = pauseTimer(nullProtoIdle, 5_000);
    assertCleanFrozenPlainTimer(normNullProto, "IDLE");
    assert.deepStrictEqual(normNullProto, cleanTimer);

    const malformedRests = [
      {},
      Object.create(null),
      { status: "BOGUS" },
      { status: "IDLE" },
      { status: "RESTING" },
      { status: "PAUSED" },
      Object.assign(Object.create(null), { status: "IDLE" }),
    ];

    for (const bad of malformedRests) {
      for (const out of [
        tickRest(bad, 5_000),
        pauseRest(bad, 5_000),
        resumeRest(bad, 5_000),
        adjustRest(bad, REST_STEP_MS, 5_000),
        skipRest(bad),
      ]) {
        assertCleanFrozenPlainRest(out, "IDLE");
        assert.deepStrictEqual(out, cleanRest);
      }
      const coord = coordinateRestAndActivity(cleanTimer, bad, { type: "TICK_REST" }, 5_000);
      assertCleanFrozenPlainRest(coord.restState, "IDLE");
      assert.strictEqual(coord.justCompleted, false);
    }

    // didRestJustComplete rejects malformed/non-active prevStates while accepting RESTING/PAUSED -> COMPLETED
    assert.strictEqual(didRestJustComplete({}, completed), false);
    assert.strictEqual(didRestJustComplete(Object.create(null), completed), false);
    assert.strictEqual(didRestJustComplete({ status: "BOGUS" }, completed), false);
    assert.strictEqual(didRestJustComplete(cleanRest, completed), false);
    assert.strictEqual(
      didRestJustComplete({ status: "COMPLETED", completionHandled: false }, completed),
      false
    );
    assert.strictEqual(didRestJustComplete(resting, completed), true);
    assert.strictEqual(didRestJustComplete(pausedRest, completed), true);

    // Corrupt COMPLETED with completionHandled: false must NOT falsely fire justCompleted on TICK_REST
    const corruptDoneCoord = coordinateRestAndActivity(
      cleanTimer,
      { status: "COMPLETED", completionHandled: false },
      { type: "TICK_REST" },
      5_000
    );
    assertCleanFrozenPlainRest(corruptDoneCoord.restState, "COMPLETED");
    assert.strictEqual(corruptDoneCoord.restState.completionHandled, true);
    assert.strictEqual(corruptDoneCoord.justCompleted, false);

    // Coordinated RESUME_REST on zero-remaining PAUSED still completes and auto-resumes pausedByRest timer
    const byRestTimer = pauseTimer(
      startTimer(cleanTimer, "mon", "mon-3", 0),
      5_000,
      { byRest: true }
    );
    const zeroPausedRest = {
      ...cleanRest,
      status: "PAUSED",
      kind: "inter_set",
      totalMs: 60_000,
      remainingMs: 0,
    };
    const zeroResumeCoord = coordinateRestAndActivity(
      byRestTimer,
      zeroPausedRest,
      { type: "RESUME_REST" },
      10_000
    );
    assertCleanFrozenPlainRest(zeroResumeCoord.restState, "COMPLETED");
    assert.strictEqual(zeroResumeCoord.justCompleted, true);
    assert.strictEqual(zeroResumeCoord.autoResumedTimer, true);
    assertCleanFrozenPlainTimer(zeroResumeCoord.timerState, "RUNNING");
  });

  it("Fix B: isValidIsoString enforces exact Gregorian calendar bounds (rejects rollover dates, hour 24, bad offsets, -000000)", () => {
    const impossibleIsos = [
      "2026-02-29T00:00:00.000Z",
      "2026-02-30T00:00:00.000Z",
      "2026-02-31T00:00:00.000Z",
      "2026-04-31T00:00:00.000Z",
      "2026-06-31T00:00:00.000Z",
      "2026-09-31T00:00:00.000Z",
      "2026-11-31T00:00:00.000Z",
      "1900-02-29T00:00:00.000Z",
      "2026-01-01T24:00:00.000Z",
      "2026-01-01T12:00:00+25:00",
      "2026-01-01T12:00:00+05:60",
      "-000000-01-01T00:00:00.000Z",
      "2026-00-01T00:00:00.000Z",
      "2026-01-00T00:00:00.000Z",
      "2026-01-01T00:00:60.000Z",
      "+275760-09-14T00:00:00.000Z",
    ];

    for (const badIso of impossibleIsos) {
      const h = hydrateTimer(
        {
          status: "PAUSED",
          dayId: "mon",
          activityId: "mon-3",
          accumulatedMs: 5_000,
          firstStartedAtIso: badIso,
          drafts: {
            "mon::mon-4": { accumulatedMs: 2_000, firstStartedAtIso: badIso },
          },
        },
        10_000
      );
      assert.notStrictEqual(h.firstStartedAtIso, badIso, `hydrateTimer leaked ${badIso}`);
      assert.strictEqual(h.firstStartedAtIso, "1970-01-01T00:00:05.000Z");
      assert.notStrictEqual(h.drafts["mon::mon-4"].firstStartedAtIso, badIso);

      // Direct stopAndSaveTimer bypass must also reject impossible dates
      const directSave = stopAndSaveTimer(
        {
          status: "PAUSED",
          dayId: "mon",
          activityId: "mon-3",
          startedAtMs: null,
          accumulatedMs: 5_000,
          firstStartedAtIso: badIso,
          pausedByRest: false,
          drafts: {},
        },
        10_000
      );
      assert.notStrictEqual(
        directSave.savedEntry.startedAt,
        badIso,
        `stopAndSaveTimer leaked ${badIso}`
      );
      assert.strictEqual(directSave.savedEntry.startedAt, "1970-01-01T00:00:05.000Z");

      // serializeTimer drops impossible ISO dates (and drafts with impossible ISO dates)
      const serialized = JSON.parse(
        serializeTimer({
          status: "PAUSED",
          dayId: "mon",
          activityId: "mon-3",
          startedAtMs: null,
          accumulatedMs: 5_000,
          firstStartedAtIso: badIso,
          pausedByRest: false,
          drafts: {
            "mon::mon-4": { accumulatedMs: 2_000, firstStartedAtIso: badIso },
          },
        })
      );
      assert.strictEqual(serialized.firstStartedAtIso, null);
      assert.deepStrictEqual(serialized.drafts, {});
    }

    const validGregorianIsos = [
      "2024-02-29T00:00:00.000Z",
      "2000-02-29T00:00:00.000Z",
      "+002026-05-01T08:30:00.123Z",
      "2026-12-30T23:59:59+05:30",
      "2026-01-31T23:59:59.999999999-08:00",
    ];

    for (const goodIso of validGregorianIsos) {
      const h = hydrateTimer(
        {
          status: "PAUSED",
          dayId: "mon",
          activityId: "mon-3",
          accumulatedMs: 5_000,
          firstStartedAtIso: goodIso,
          drafts: {},
        },
        10_000
      );
      assert.strictEqual(h.firstStartedAtIso, goodIso, `Rejected valid ISO ${goodIso}`);
    }
  });

  it("Fix C: sanitizes I4 & Object.prototype shadowing on ALL timer.js no-op branches while preserving === identity on already-clean states", () => {
    const validSibling = {
      accumulatedMs: 4_000,
      firstStartedAtIso: "2026-01-01T00:00:00.000Z",
    };
    const sym = Symbol("hidden");

    const buildCorruptDrafts = () => {
      const d = {
        "mon::mon-1": { accumulatedMs: 9_999, firstStartedAtIso: "2026-01-01T00:00:00.000Z" },
        toString: { accumulatedMs: 1_000, firstStartedAtIso: "2026-01-01T00:00:00.000Z" },
        hasOwnProperty: { accumulatedMs: 1_000, firstStartedAtIso: "2026-01-01T00:00:00.000Z" },
        "mon::mon-9": validSibling,
      };
      d[sym] = validSibling;
      return d;
    };

    const corruptRunning = {
      dayId: "mon",
      activityId: "mon-1",
      status: "RUNNING",
      startedAtMs: 1_000,
      accumulatedMs: 0,
      firstStartedAtIso: "2026-01-01T00:00:01.000Z",
      pausedByRest: false,
      drafts: buildCorruptDrafts(),
    };

    const corruptManualPaused = {
      dayId: "mon",
      activityId: "mon-1",
      status: "PAUSED",
      startedAtMs: null,
      accumulatedMs: 500,
      firstStartedAtIso: "2026-01-01T00:00:01.000Z",
      pausedByRest: false,
      drafts: buildCorruptDrafts(),
    };

    const corruptIdle = {
      dayId: "stale-day",
      activityId: "stale-act",
      status: "IDLE",
      startedAtMs: 999,
      accumulatedMs: -0,
      firstStartedAtIso: "2026-01-01T00:00:01.000Z",
      pausedByRest: true,
      drafts: {
        toString: { accumulatedMs: 1_000, firstStartedAtIso: "2026-01-01T00:00:00.000Z" },
        "mon::mon-9": validSibling,
      },
    };

    const runningNoOps = [
      startTimer(corruptRunning, "mon", "mon-1", 3_000), // Case 1 same active RUNNING
      startTimer(corruptRunning, "", "", 3_000), // invalid IDs no-op
      resumeTimer(corruptRunning, 3_000), // RUNNING no-op
      stopAndSaveTimer(corruptRunning, 1_500).nextState, // <1000ms guard no-op
      coordinateRestAndActivity(corruptRunning, createRestState(), { type: "TICK_REST" }, 3_000)
        .timerState,
    ];

    for (const res of runningNoOps) {
      assertCleanFrozenPlainTimer(res, "RUNNING");
      assert.deepStrictEqual(Object.keys(res.drafts), ["mon::mon-9"]);
      assert.strictEqual(Object.getOwnPropertySymbols(res.drafts).length, 0);
      assert.strictEqual(Object.hasOwn(res.drafts, "mon::mon-1"), false);
      assert.strictEqual(Object.hasOwn(res.drafts, "toString"), false);
      assert.strictEqual(res.startedAtMs, 1_000);
    }

    const pausedNoOps = [
      resumeTimer(corruptManualPaused, 3_000, { fromRest: true }),
      pauseTimer(corruptManualPaused, 3_000, { byRest: true }),
      pauseTimer(corruptManualPaused, 3_000, { byRest: false }),
      stopAndSaveTimer(corruptManualPaused, 3_000).nextState,
    ];

    for (const res of pausedNoOps) {
      assertCleanFrozenPlainTimer(res, "PAUSED");
      assert.deepStrictEqual(Object.keys(res.drafts), ["mon::mon-9"]);
      assert.strictEqual(Object.getOwnPropertySymbols(res.drafts).length, 0);
      assert.strictEqual(res.pausedByRest, false);
      assert.strictEqual(res.accumulatedMs, 500);
    }

    const idleNoOps = [
      pauseTimer(corruptIdle, 3_000),
      resumeTimer(corruptIdle, 3_000),
      startTimer(corruptIdle, "", "", 3_000),
      stopAndSaveTimer(corruptIdle, 3_000).nextState,
    ];

    for (const res of idleNoOps) {
      assertCleanFrozenPlainTimer(res, "IDLE");
      assert.strictEqual(res.dayId, null);
      assert.strictEqual(res.activityId, null);
      assert.strictEqual(res.startedAtMs, null);
      assert.strictEqual(Object.is(res.accumulatedMs, 0), true);
      assert.strictEqual(res.firstStartedAtIso, null);
      assert.strictEqual(res.pausedByRest, false);
      assert.deepStrictEqual(Object.keys(res.drafts), ["mon::mon-9"]);
    }

    // Strict === referential identity preserved on ALL already-clean frozen no-op paths
    const cleanIdle = createTimerState();
    const cleanRunning = startTimer(cleanIdle, "mon", "mon-1", 1_000);
    const cleanManualPaused = pauseTimer(cleanRunning, 1_500, { byRest: false });
    assert.strictEqual(startTimer(cleanRunning, "mon", "mon-1", 3_000), cleanRunning);
    assert.strictEqual(startTimer(cleanRunning, "", "", 3_000), cleanRunning);
    assert.strictEqual(resumeTimer(cleanRunning, 3_000), cleanRunning);
    assert.strictEqual(resumeTimer(cleanManualPaused, 3_000, { fromRest: true }), cleanManualPaused);
    assert.strictEqual(pauseTimer(cleanIdle, 3_000), cleanIdle);
    assert.strictEqual(pauseTimer(cleanManualPaused, 3_000, { byRest: true }), cleanManualPaused);
    assert.strictEqual(pauseTimer(cleanManualPaused, 3_000, { byRest: false }), cleanManualPaused);
    assert.strictEqual(stopAndSaveTimer(cleanRunning, 1_500).nextState, cleanRunning);

    const cleanRestIdle = createRestState();
    const cleanResting = startRest(cleanRestIdle, { seconds: 60 }, 1_000);
    const cleanPausedRest = pauseRest(cleanResting, 11_000);
    const cleanCompleted = tickRest(cleanResting, 61_000);
    assert.strictEqual(tickRest(cleanRestIdle, 3_000), cleanRestIdle);
    assert.strictEqual(tickRest(cleanResting, 1_000), cleanResting);
    assert.strictEqual(tickRest(cleanCompleted, 99_000), cleanCompleted);
    assert.strictEqual(pauseRest(cleanPausedRest, 3_000), cleanPausedRest);
    assert.strictEqual(resumeRest(cleanResting, 3_000), cleanResting);
    assert.strictEqual(adjustRest(cleanResting, 0, 3_000), cleanResting);
    assert.strictEqual(skipRest(cleanCompleted), cleanCompleted);
  });
});

