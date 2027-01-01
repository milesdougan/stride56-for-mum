import test from "node:test";
import assert from "node:assert/strict";
import {
  createLocalApiBackend,
  resolveAssetUrl,
  validateAndNormalizeLocalState,
} from "../../public/js/services/local-store.js";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

test("standalone local-store full workout, rest day, swap, backup export/import & reset lifecycle", () => {
  const storage = createMemoryStorage();
  const backend = createLocalApiBackend({ storage });

  const initialPlan = backend.getPlan();
  assert.equal(initialPlan.days.length, 7);

  // Patch sets & verify set warning evaluation
  const p1 = backend.patchActivity("mon", "mon-3", { completedSets: 3, completed: true });
  assert.equal(p1.activityState.completedSets, 3);
  assert.equal(p1.activityState.completed, true);
  assert.equal(p1.summary.completedActivities, 1);

  // Log & persist a timed session
  const nowIso = new Date().toISOString();
  const logged = backend.logSession({
    savedEntry: {
      dayId: "mon",
      activityId: "mon-3",
      startedAt: nowIso,
      endedAt: nowIso,
      durationSeconds: 185,
    },
    setsCompletedAtLog: 3,
  });
  assert.equal(logged.entry.durationSeconds, 185);
  assert.equal(logged.summary.totalRecordedSeconds, 185);

  // Rest day persistence
  const friPlan = initialPlan.days.find((d) => d.id === "fri");
  const checklistIds = friPlan.restDayConfig.checklistItems.slice(0, 2).map((i) => i.id);
  const restRes = backend.updateRestDay("fri", {
    checkedItemIds: checklistIds,
    feeling: "fresh",
    notes: "Legs feeling recovered",
    completed: true,
  });
  assert.equal(restRes.restDayState.completed, true);
  assert.equal(restRes.summary.restDaysLogged, 1);

  // Day swap guardrail (confirmed: false rejects unsafe swap, confirmed: true allows)
  const swapBlocked = backend.swapSchedule({ dayIdA: "mon", dayIdB: "wed", confirmed: false });
  assert.equal(swapBlocked.swapped, false);
  assert.equal(swapBlocked.requiresConfirmation, true);

  const swapOk = backend.swapSchedule({ dayIdA: "mon", dayIdB: "wed", confirmed: true });
  assert.equal(swapOk.swapped, true);

  // Export backup JSON and restore into a brand-new phone's storage
  const exported = backend.exportBackupJson();
  const secondBackend = createLocalApiBackend({ storage: createMemoryStorage() });
  const restored = secondBackend.importBackupJson(exported);
  assert.equal(restored.state.summary.totalRecordedSeconds, 185);
  assert.equal(restored.state.summary.restDaysLogged, 1);
  assert.equal(restored.state.activities.mon["mon-3"].completedSets, 3);

  // Delete log reconciles recordedSeconds
  const del = secondBackend.deleteSessionLog(logged.entry.id);
  assert.equal(del.summary.totalRecordedSeconds, 0);

  // Reset week preserves preferences
  secondBackend.patchPreferences({ soundEnabled: false, defaultPlaybackRate: 0.75 });
  const reset = secondBackend.resetProgress({ scope: "all" });
  assert.equal(reset.state.summary.completedActivities, 0);
  assert.equal(reset.state.preferences.soundEnabled, false);
  assert.equal(reset.state.preferences.defaultPlaybackRate, 0.75);
});

test("validateAndNormalizeLocalState rejects corrupt JSON and prototype-pollution keys", () => {
  assert.equal(validateAndNormalizeLocalState("").valid, false);
  assert.equal(validateAndNormalizeLocalState("{bad json").valid, false);
  assert.equal(
    validateAndNormalizeLocalState('{"schemaVersion":1,"activities":{},"__proto__":{"polluted":true}}').valid,
    false
  );
  assert.equal(validateAndNormalizeLocalState('{"schemaVersion":99,"activities":{}}').valid, false);
});

test("resolveAssetUrl handles subpath and root URLs safely", () => {
  // In Node without document/window, leading-slash URLs pass through safely
  assert.equal(resolveAssetUrl("/videos/goblet-squat.mp4"), "/videos/goblet-squat.mp4");
  assert.equal(resolveAssetUrl("https://example.com/a.mp4"), "https://example.com/a.mp4");
});
