"""Tier 4 Opaque-Box E2E Tests: Full End-User Marathon Runner Scenarios (5 Scenarios).

Simulates complete, multi-feature mobile sessions for a half-marathon/marathon runner across WebKit iPhone (390x844), Chromium Android
(412x915), and Chromium Compact Mobile (375x812):
- Scenario 1: Monday Strength & Core A (videos, live timers, rests, warnings, reload)
- Scenario 2: Wednesday Quality Tempo & Strides (Guided Mode, rest controls, incomplete gate)
- Scenario 3: Friday Full Rest Day + Optional Legs-Up-The-Wall
- Scenario 4: Saturday Long Run with Mid-Run Mobile Safari Reload Recovery
- Scenario 5: Sunday Restorative Yoga + 24-Exercise Library + Phone QR + Progress + Week Reset
"""

from __future__ import annotations

from pathlib import Path
import sys
import time
import unittest

_E2E_DIR = str(Path(__file__).resolve().parent)
if _E2E_DIR not in sys.path:
    sys.path.insert(0, _E2E_DIR)

import harness  # noqa: E402


class TestTier4Scenarios(harness.E2ETestCase):
    """5 rich end-to-end marathon runner mobile workflows."""

    def test_t4_s1_monday_strength_and_core_a_full_session(self) -> None:
        mon_plan = self.get_day_plan("mon")
        mon_acts = {a["id"]: a for a in mon_plan["activities"]}

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")
        self.assert_no_horizontal_overflow(page, "t4_s1 mon initial")

        # 1. Warmup & Balance (mon-1, mon-2) using dynamic plan targetSets
        for act_id in ("mon-1", "mon-2"):
            self.complete_activity_sets_and_mark_ui(
                page, "mon", act_id, int(mon_acts[act_id]["targetSets"])
            )

        # 2. Goblet Squat (mon-3: 3 sets / max 4 / 90s rest) — full multi-feature flow
        self.assertTrue(
            len(self.ensure_activity_visible(page, "mon-3", "activity-rationale-mon-3").inner_text().strip()) > 0
        )
        self.assertTrue(
            len(self.ensure_activity_visible(page, "mon-3", "video-form-cues-mon-3").inner_text().strip()) > 0
        )

        # Inline technique video verification + playback controls
        self.ensure_activity_visible(page, "mon-3", "video-player-mon-3")
        video = self.resolve_video_element(page, "video-player-mon-3")
        meta = self.wait_for_video_metadata(video)
        self.assertTrue(meta["playsInline"])
        self.assertEqual((meta["videoWidth"], meta["videoHeight"]), (640, 480))
        self.assertGreaterEqual(meta["duration"], 3.9)

        page.get_by_test_id("btn-video-speed-0.75-mon-3").click()
        self.assertAlmostEqual(float(video.evaluate("v => v.playbackRate")), 0.75, places=2)
        loop0 = bool(video.evaluate("v => !!v.loop"))
        page.get_by_test_id("btn-video-loop-mon-3").click()
        loop1 = bool(video.evaluate("v => !!v.loop"))
        self.assertEqual(loop1, not loop0)
        if not loop1:
            page.get_by_test_id("btn-video-loop-mon-3").click()
            self.assertTrue(bool(video.evaluate("v => !!v.loop")))
        # Restore 1.0x speed before looping playback (Linux WebKit GStreamer stalls when loop=true && rate!=1.0)
        page.get_by_test_id("btn-video-speed-1-mon-3").click()
        self.assertAlmostEqual(float(video.evaluate("v => v.playbackRate")), 1.0, places=2)
        video.evaluate("async v => { v.muted = true; await v.play(); }")
        time.sleep(0.7)
        self.assertGreater(float(video.evaluate("v => v.currentTime")), 0.1)

        # Start live timer -> complete Set 1 -> rest panel + +/-15s + skip -> auto-resume
        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 2, timeout=5.0)

        set_btn = self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3")
        set_btn.click()
        panel = page.get_by_test_id("rest-timer-panel")
        panel.wait_for(state="visible", timeout=8_000)
        self.assertNotEqual(self.get_timer_status(page, "mon-3"), "RUNNING")

        t_rest_0 = self.get_rest_seconds(page)
        page.get_by_test_id("btn-rest-plus-15").click()
        time.sleep(0.15)
        t_rest_plus = self.get_rest_seconds(page)
        self.assertGreater(t_rest_plus, t_rest_0)
        page.get_by_test_id("btn-rest-minus-15").click()
        time.sleep(0.15)
        self.assertLess(self.get_rest_seconds(page), t_rest_plus)

        page.get_by_test_id("btn-rest-skip").click()
        panel.wait_for(state="hidden", timeout=5_000)
        self.assertEqual(self.get_timer_status(page, "mon-3"), "RUNNING")

        # Set 2 -> FINAL_SET banner + rest
        set_btn.click()
        page.get_by_test_id("banner-final-set-mon-3").wait_for(state="visible", timeout=8_000)
        panel.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-rest-skip").click()
        panel.wait_for(state="hidden", timeout=5_000)

        # Set 3 -> TARGET_REACHED, FINAL_SET hidden, no inter-set rest
        set_btn.click()
        page.get_by_test_id("banner-target-reached-mon-3").wait_for(state="visible", timeout=8_000)
        self.assertFalse(page.get_by_test_id("banner-final-set-mon-3").is_visible())
        time.sleep(0.45)
        self.assertFalse(panel.is_visible())

        # Set 4 -> over-set modal cancel, then confirm -> 4 / 3 + banner-over-set-mon-3
        set_btn.click()
        over_dialog = page.get_by_test_id("warning-dialog-over-set")
        over_dialog.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-over-set-cancel").click()
        over_dialog.wait_for(state="hidden", timeout=5_000)
        self.assertEqual(self.get_set_counter(page, "mon-3"), (3, 3))

        set_btn.click()
        over_dialog.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-over-set-confirm").click()
        over_dialog.wait_for(state="hidden", timeout=5_000)
        self.dismiss_rest_if_visible(page, wait_ms=400)
        self.wait_for_set_counter(page, "mon-3", 4, 3)
        page.get_by_test_id("banner-over-set-mon-3").wait_for(state="visible", timeout=8_000)

        time.sleep(1.0)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()
        self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 1,
            description="mon-3 session saved in Scenario 1",
        )
        self.ensure_activity_visible(page, "mon-3", "activity-recorded-total-mon-3")
        self.wait_for_testid_text_regex(page, "activity-recorded-total-mon-3", r"[1-9]")
        self.ensure_activity_visible(page, "mon-3", "btn-mark-complete-mon-3").click()
        self.dismiss_rest_if_visible(page, wait_ms=400)
        page.get_by_test_id("activity-completed-badge-mon-3").wait_for(state="visible", timeout=8_000)

        # 3. Remaining Monday activities (mon-4, mon-5, mon-6 with live timer, mon-7)
        self.complete_activity_sets_and_mark_ui(page, "mon", "mon-4", 3)
        self.complete_activity_sets_and_mark_ui(page, "mon", "mon-5", 3)

        self.ensure_activity_visible(page, "mon-6", "btn-timer-start-mon-6").click()
        self.wait_for_timer_at_least(page, "mon-6", 1)
        time.sleep(0.5)
        self.ensure_activity_visible(page, "mon-6", "btn-timer-stop-save-mon-6").click()
        self.complete_activity_sets_and_mark_ui(page, "mon", "mon-6", 3)
        self.complete_activity_sets_and_mark_ui(page, "mon", "mon-7", 2)

        state = self.wait_for_api_condition(
            lambda st: st["summary"]["completedActivities"] == 7 and len(st["sessionLogs"]) >= 2,
            description="all 7 Monday activities completed and >=2 logs saved",
        )
        self.assertGreaterEqual(state["summary"]["completedDays"], 1)
        self.assertGreaterEqual(state["summary"]["pillars"]["strength"]["done"], 1)
        self.assertGreaterEqual(state["summary"]["totalRecordedSeconds"], 3)

        # 4. Reload & verify full persistence across Today and Progress views
        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "mon")
        for idx in range(1, 8):
            self.ensure_activity_visible(page, f"mon-{idx}")
            page.get_by_test_id(f"activity-completed-badge-mon-{idx}").wait_for(
                state="visible", timeout=8_000
            )
        self.assertEqual(self.get_set_counter(page, "mon-3"), (4, 3))
        page.get_by_test_id("banner-over-set-mon-3").wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("weekly-progress-summary").wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("history-log-entry").first.wait_for(state="visible", timeout=8_000)
        self.assertGreaterEqual(page.get_by_test_id("history-log-entry").count(), 2)
        self.assertGreater(
            harness.parse_first_float(page.get_by_test_id("weekly-completion-percent").inner_text()), 0.0
        )
        self.assertEqual(
            harness.parse_first_int(page.get_by_test_id("weekly-sets-logged").inner_text()),
            state["summary"]["totalSetsLogged"],
        )

    def test_t4_s2_wednesday_quality_tempo_and_strides_guided_run(self) -> None:
        wed_plan = self.get_day_plan("wed")
        wed_acts = {a["id"]: a for a in wed_plan["activities"]}

        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "wed")
        self.assert_no_horizontal_overflow(page, "t4_s2 wed initial")

        # 1. Enter Guided Focus Mode and complete wed-1 inside it
        page.get_by_test_id("btn-start-guided").click()
        guided = page.get_by_test_id("guided-player")
        guided.wait_for(state="visible", timeout=8_000)
        self.assert_no_horizontal_overflow(page, "t4_s2 guided-player")

        for _ in range(int(wed_acts["wed-1"]["targetSets"])):
            guided.get_by_test_id("btn-set-complete-wed-1").first.click()
            self.dismiss_rest_if_visible(page, wait_ms=350)
        guided_badge = guided.get_by_test_id("activity-completed-badge-wed-1").first
        if not guided_badge.is_visible():
            guided.get_by_test_id("btn-mark-complete-wed-1").first.click()
            self.dismiss_rest_if_visible(page, wait_ms=350)
        page.get_by_test_id("btn-exit-guided").click()
        guided.wait_for(state="hidden", timeout=5_000)
        self.get_visible_testid(page, "activity-completed-badge-wed-1").wait_for(
            state="visible", timeout=8_000
        )

        # 2. Complete wed-2 warmup
        self.complete_activity_sets_and_mark_ui(
            page, "wed", "wed-2", int(wed_acts["wed-2"]["targetSets"])
        )

        # 3. Tempo intervals (wed-3: 3x6m / max 4 / 120s rest) — full rest control suite
        self.ensure_activity_visible(page, "wed-3", "btn-timer-start-wed-3").click()
        self.wait_for_timer_at_least(page, "wed-3", 2, timeout=5.0)

        wed3_btn = self.ensure_activity_visible(page, "wed-3", "btn-set-complete-wed-3")
        wed3_btn.click()
        panel = page.get_by_test_id("rest-timer-panel")
        panel.wait_for(state="visible", timeout=8_000)
        self.assertGreaterEqual(self.get_rest_seconds(page), 115)

        page.get_by_test_id("btn-rest-pause").click()
        t_paused = self.get_rest_seconds(page)
        time.sleep(1.2)
        self.assertEqual(self.get_rest_seconds(page), t_paused, "Rest countdown moved while paused")

        page.get_by_test_id("btn-rest-resume").click()
        time.sleep(1.3)
        t_resumed = self.get_rest_seconds(page)
        self.assertLess(t_resumed, t_paused)

        page.get_by_test_id("btn-rest-minus-15").click()
        time.sleep(0.15)
        t_minus = self.get_rest_seconds(page)
        self.assertLess(t_minus, t_resumed - 10)

        page.get_by_test_id("btn-rest-plus-15").click()
        time.sleep(0.15)
        self.assertGreater(self.get_rest_seconds(page), t_minus + 10)

        page.get_by_test_id("btn-rest-skip").click()
        panel.wait_for(state="hidden", timeout=5_000)
        self.assertEqual(self.get_timer_status(page, "wed-3"), "RUNNING")

        # Set 2 (FINAL_SET) & Set 3 (TARGET_REACHED)
        wed3_btn.click()
        page.get_by_test_id("banner-final-set-wed-3").wait_for(state="visible", timeout=8_000)
        self.dismiss_rest_if_visible(page, wait_ms=1000)

        wed3_btn.click()
        page.get_by_test_id("banner-target-reached-wed-3").wait_for(state="visible", timeout=8_000)

        self.ensure_activity_visible(page, "wed-3", "btn-timer-stop-save-wed-3").click()
        self.ensure_activity_visible(page, "wed-3", "btn-mark-complete-wed-3").click()
        self.dismiss_rest_if_visible(page, wait_ms=400)
        page.get_by_test_id("activity-completed-badge-wed-3").wait_for(state="visible", timeout=8_000)

        # 4. Strides (wed-4: 4x20s / max 5 / 60s) — test incomplete-sets guardrail before finishing
        wed4_btn = self.ensure_activity_visible(page, "wed-4", "btn-set-complete-wed-4")
        for _ in range(2):
            wed4_btn.click()
            self.dismiss_rest_if_visible(page, wait_ms=1000)

        mark_wed4 = self.ensure_activity_visible(page, "wed-4", "btn-mark-complete-wed-4")
        mark_wed4.click()
        inc_dialog = page.get_by_test_id("warning-dialog-incomplete-sets")
        inc_dialog.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-incomplete-cancel").click()
        inc_dialog.wait_for(state="hidden", timeout=5_000)
        self.assertFalse(page.get_by_test_id("activity-completed-badge-wed-4").is_visible())

        # Complete Sets 3 (FINAL_SET) & 4 (TARGET_REACHED), then mark complete cleanly
        wed4_btn.click()
        page.get_by_test_id("banner-final-set-wed-4").wait_for(state="visible", timeout=8_000)
        self.dismiss_rest_if_visible(page, wait_ms=1000)
        wed4_btn.click()
        page.get_by_test_id("banner-target-reached-wed-4").wait_for(state="visible", timeout=8_000)
        mark_wed4.click()
        self.dismiss_rest_if_visible(page, wait_ms=400)
        self.assertFalse(inc_dialog.is_visible())
        page.get_by_test_id("activity-completed-badge-wed-4").wait_for(state="visible", timeout=8_000)

        # 5. Complete wed-5 & wed-6 cooldowns
        for act_id in ("wed-5", "wed-6"):
            self.complete_activity_sets_and_mark_ui(
                page, "wed", act_id, int(wed_acts[act_id]["targetSets"])
            )

        # 6. Progress & Reload verification
        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("weekly-progress-summary").wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("history-log-entry").first.wait_for(state="visible", timeout=8_000)
        self.assertGreaterEqual(page.get_by_test_id("history-log-entry").count(), 1)
        self.assertGreater(
            harness.parse_first_float(page.get_by_test_id("weekly-completion-percent").inner_text()), 0.0
        )

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        state = self.wait_for_api_condition(
            lambda st: st["summary"]["completedActivities"] == 6 and len(st["sessionLogs"]) >= 1,
            description="all 6 Wednesday activities persisted",
        )
        self.assertGreaterEqual(state["summary"]["completedDays"], 1)
        self.assertGreaterEqual(state["summary"]["pillars"]["runs"]["done"], 1)

    def test_t4_s3_friday_full_rest_day_and_optional_legs_up_wall(self) -> None:
        fri_plan = self.get_day_plan("fri")
        self.assertTrue(fri_plan["isRestDay"])
        item_ids = self.get_rest_day_checklist_ids()
        fri1_plan = fri_plan["activities"][0]
        self.assertTrue(fri1_plan["optional"])
        self.assertEqual(fri1_plan["restSeconds"], 0)

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "fri")
        self.assert_no_horizontal_overflow(page, "t4_s3 fri")
        page.get_by_test_id("rest-day-view").wait_for(state="visible", timeout=8_000)

        for item_id in item_ids:
            self.set_checklist_item(page, item_id, True)

        page.get_by_test_id("rest-feeling-normal").click()
        page.get_by_test_id("rest-feeling-fresh").click()
        notes_text = "Hydrated well, gentle 20-minute walk, calves feel recovered for long run."
        notes_el = self.resolve_input_element(page, "rest-day-notes")
        notes_el.fill(notes_text)
        notes_el.blur()

        # Optional fri-1 (legs-up-wall): inspect video + complete with 0 sets cleanly
        self.ensure_activity_visible(page, "fri-1", "video-player-fri-1")
        video = self.resolve_video_element(page, "video-player-fri-1")
        meta = self.wait_for_video_metadata(video)
        self.assertEqual((meta["videoWidth"], meta["videoHeight"]), (640, 480))
        self.assertGreaterEqual(meta["duration"], 3.9)
        video.evaluate("async v => { v.muted = true; await v.play(); }")
        time.sleep(0.6)
        self.assertGreater(float(video.evaluate("v => v.currentTime")), 0.1)

        self.ensure_activity_visible(page, "fri-1", "btn-mark-complete-fri-1").click()
        time.sleep(0.4)
        self.assertFalse(page.get_by_test_id("warning-dialog-incomplete-sets").is_visible())
        self.assertFalse(page.get_by_test_id("rest-timer-panel").is_visible())
        page.get_by_test_id("activity-completed-badge-fri-1").wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("btn-rest-day-complete").click()
        page.get_by_test_id("rest-day-completed-badge").wait_for(state="visible", timeout=8_000)

        state = self.wait_for_api_condition(
            lambda st: (st.get("restDays", {}).get("fri") or {}).get("completed") is True
            and len((st.get("restDays", {}).get("fri") or {}).get("checkedItemIds") or []) == 5,
            description="Friday rest day full recovery state persisted",
        )
        self.assertEqual(state["restDays"]["fri"]["feeling"], "fresh")
        self.assertEqual(state["summary"]["restDaysLogged"], 1)

        # Reload & verify full restoration
        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "fri")
        page.get_by_test_id("rest-day-completed-badge").wait_for(state="visible", timeout=8_000)
        for item_id in item_ids:
            self.assertTrue(self.is_checklist_item_checked(page, item_id))
        self.assertEqual(self.resolve_input_element(page, "rest-day-notes").input_value(), notes_text)
        page.get_by_test_id("activity-completed-badge-fri-1").wait_for(state="visible", timeout=8_000)

    def test_t4_s4_saturday_long_run_with_mid_run_safari_reload_recovery(self) -> None:
        sat_plan = self.get_day_plan("sat")
        sat_acts = {a["id"]: a for a in sat_plan["activities"]}

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "sat")
        self.assert_no_horizontal_overflow(page, "t4_s4 sat initial")

        # 1. Warmup & drills (sat-1, sat-2)
        self.complete_activity_sets_and_mark_ui(
            page, "sat", "sat-1", int(sat_acts["sat-1"]["targetSets"])
        )
        self.complete_activity_sets_and_mark_ui(page, "sat", "sat-2", 2)

        # 2. Long Run (sat-3: 4x18m + 60s hydration rest)
        self.ensure_activity_visible(page, "sat-3", "video-player-sat-3")
        video = self.resolve_video_element(page, "video-player-sat-3")
        meta = self.wait_for_video_metadata(video)
        self.assertIn("/videos/long-run-endurance.mp4", meta["currentSrc"])
        self.assertEqual((meta["videoWidth"], meta["videoHeight"]), (640, 480))

        self.ensure_activity_visible(page, "sat-3", "btn-timer-start-sat-3").click()
        self.wait_for_timer_at_least(page, "sat-3", 2, timeout=5.0)

        sat3_btn = self.ensure_activity_visible(page, "sat-3", "btn-set-complete-sat-3")
        sat3_btn.click()
        panel = page.get_by_test_id("rest-timer-panel")
        panel.wait_for(state="visible", timeout=8_000)
        self.assertNotEqual(self.get_timer_status(page, "sat-3"), "RUNNING")
        page.get_by_test_id("btn-rest-skip").click()
        panel.wait_for(state="hidden", timeout=5_000)
        self.assertEqual(self.get_timer_status(page, "sat-3"), "RUNNING")

        time.sleep(1.4)
        t_pre_reload = self.get_timer_seconds(page, "sat-3")
        self.assertGreaterEqual(t_pre_reload, 2)

        # 3. Mid-run Safari page reload — timer & set counter MUST survive!
        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        time.sleep(1.0)
        self.select_day(page, "sat")

        self.assertGreaterEqual(
            self.get_timer_seconds(page, "sat-3"),
            t_pre_reload,
            "Mid-run Safari reload lost active Long Run timer duration",
        )
        self.assertEqual(self.get_set_counter(page, "sat-3"), (1, 4))

        # 4. Complete Sets 2, 3 (FINAL_SET), 4 (TARGET_REACHED), stop & save, mark complete
        sat3_btn = self.ensure_activity_visible(page, "sat-3", "btn-set-complete-sat-3")
        sat3_btn.click()
        self.dismiss_rest_if_visible(page, wait_ms=1000)

        sat3_btn.click()
        page.get_by_test_id("banner-final-set-sat-3").wait_for(state="visible", timeout=8_000)
        self.dismiss_rest_if_visible(page, wait_ms=1000)

        sat3_btn.click()
        page.get_by_test_id("banner-target-reached-sat-3").wait_for(state="visible", timeout=8_000)

        time.sleep(1.0)
        self.ensure_activity_visible(page, "sat-3", "btn-timer-stop-save-sat-3").click()
        self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) >= 1,
            description="sat-3 long run session logged",
        )
        self.ensure_activity_visible(page, "sat-3", "activity-recorded-total-sat-3")
        self.wait_for_testid_text_regex(page, "activity-recorded-total-sat-3", r"[1-9]")
        self.ensure_activity_visible(page, "sat-3", "btn-mark-complete-sat-3").click()
        self.dismiss_rest_if_visible(page, wait_ms=400)
        page.get_by_test_id("activity-completed-badge-sat-3").wait_for(state="visible", timeout=8_000)

        # 5. Cooldown (sat-4)
        self.complete_activity_sets_and_mark_ui(
            page, "sat", "sat-4", int(sat_acts["sat-4"]["targetSets"])
        )

        # 6. History & Reload verification
        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("history-log-entry").first.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("history-log-list").wait_for(state="visible", timeout=8_000)
        self.assertGreaterEqual(page.get_by_test_id("history-log-entry").count(), 1)

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        state = self.wait_for_api_condition(
            lambda st: st["summary"]["completedActivities"] == 4,
            description="all 4 Saturday Long Run activities persisted",
        )
        self.assertGreaterEqual(state["summary"]["completedDays"], 1)
        self.assertGreaterEqual(state["summary"]["pillars"]["runs"]["done"], 1)
        self.assertGreaterEqual(state["summary"]["totalRecordedSeconds"], 3)
        self.assertGreaterEqual(len(state["sessionLogs"]), 1)

    def test_t4_s5_sunday_yoga_library_phone_qr_progress_and_week_reset(self) -> None:
        net_info = self.api.network_info().json()
        page = self.open_mobile_page("chromium_iphone_se")
        self.select_day(page, "sun")
        self.assert_no_horizontal_overflow(page, "t4_s5 sun 375x812")

        # 1. Complete sun-1..sun-5 (2 sets each)
        for idx in range(1, 6):
            self.complete_activity_sets_and_mark_ui(page, "sun", f"sun-{idx}", 2)

        # 2. sun-6 (legs-up-wall: 1 set / 0s rest) + live timer + zero-rest check
        self.ensure_activity_visible(page, "sun-6", "btn-timer-start-sun-6").click()
        self.wait_for_timer_at_least(page, "sun-6", 1)
        time.sleep(0.5)
        self.ensure_activity_visible(page, "sun-6", "btn-timer-stop-save-sun-6").click()

        self.ensure_activity_visible(page, "sun-6", "btn-set-complete-sun-6").click()
        page.get_by_test_id("banner-target-reached-sun-6").wait_for(state="visible", timeout=8_000)
        time.sleep(0.45)
        self.assertFalse(
            page.get_by_test_id("rest-timer-panel").is_visible(),
            "Zero-rest yoga pose sun-6 must not open rest-timer-panel",
        )
        self.ensure_activity_visible(page, "sun-6", "btn-mark-complete-sun-6").click()
        for idx in range(1, 7):
            page.get_by_test_id(f"activity-completed-badge-sun-{idx}").wait_for(
                state="visible", timeout=8_000
            )

        # 3. Exercise Library (all 24 & every primary filter)
        page.get_by_test_id("nav-library").click()
        page.get_by_test_id("library-filter-all").wait_for(state="visible", timeout=8_000)
        self.assert_no_horizontal_overflow(page, "t4_s5 nav-library 375x812")

        page.get_by_test_id("library-filter-all").click()
        for slug in harness.EXPECTED_SLUGS:
            page.get_by_test_id(f"library-exercise-card-{slug}").wait_for(state="visible", timeout=5_000)

        slugs_by_cat: dict[str, set[str]] = {}
        for slug, cat in harness.EXPECTED_MOVEMENT_CATEGORIES.items():
            slugs_by_cat.setdefault(cat, set()).add(slug)

        primary_cats = ("strength", "core", "balance", "yoga", "running")
        for cat in primary_cats:
            page.get_by_test_id(f"library-filter-{cat}").click()
            for slug in slugs_by_cat[cat]:
                page.get_by_test_id(f"library-exercise-card-{slug}").wait_for(
                    state="visible", timeout=5_000
                )
            others = set().union(*(slugs_by_cat[c] for c in primary_cats if c != cat))
            for slug in others:
                card = page.get_by_test_id(f"library-exercise-card-{slug}")
                self.assertFalse(card.count() > 0 and card.first.is_visible())

        page.get_by_test_id("library-filter-all").click()
        for slug in harness.EXPECTED_SLUGS:
            page.get_by_test_id(f"library-exercise-card-{slug}").wait_for(state="visible", timeout=5_000)

        # 4. Phone Connect QR Modal at 375x812
        page.get_by_test_id("btn-phone-qr").click()
        page.get_by_test_id("modal-phone-qr").wait_for(state="visible", timeout=8_000)
        self.assert_no_horizontal_overflow(page, "t4_s5 modal-phone-qr 375x812")
        self.assertIn(net_info["primaryMobileUrl"], page.get_by_test_id("lan-url-text").inner_text())
        svg = self.resolve_svg_element(page, "qr-code-svg")
        svg_box = svg.bounding_box()
        self.assertIsNotNone(svg_box)
        assert svg_box is not None
        self.assertGreater(svg_box["width"], 40.0)
        self.assertGreater(svg_box["height"], 40.0)
        page.get_by_test_id("btn-copy-lan-url").click()
        self.dismiss_qr_modal(page)

        # 5. Progress Review at 375x812
        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("weekly-progress-summary").wait_for(state="visible", timeout=8_000)
        self.assert_no_horizontal_overflow(page, "t4_s5 nav-history 375x812")

        self.assertGreater(
            harness.parse_first_float(page.get_by_test_id("weekly-completion-percent").inner_text()), 0.0
        )
        self.assertEqual(
            harness.parse_first_int(page.get_by_test_id("weekly-sets-logged").inner_text()), 11
        )
        page.get_by_test_id("weekly-recorded-minutes").wait_for(state="visible", timeout=5_000)
        page.get_by_test_id("history-log-entry").first.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("history-log-list").wait_for(state="visible", timeout=5_000)
        self.assertGreaterEqual(page.get_by_test_id("history-log-entry").count(), 1)

        pre_reset = self.get_state_data()
        self.assertEqual(pre_reset["summary"]["completedActivities"], 6)
        self.assertEqual(pre_reset["summary"]["totalSetsLogged"], 11)
        self.assertGreaterEqual(pre_reset["summary"]["pillars"]["yogaRest"]["done"], 1)

        # 6. Full Week Reset & Reload Verification
        self.trigger_week_reset_ui(page)
        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("weekly-progress-summary").wait_for(state="visible", timeout=8_000)

        post_reset = self.get_state_data()
        self.assertEqual(post_reset["summary"]["completedActivities"], 0)
        self.assertEqual(post_reset["summary"]["totalSetsLogged"], 0)
        self.assertEqual(post_reset["summary"]["totalRecordedSeconds"], 0)
        self.assertEqual(post_reset["summary"]["completionPercent"], 0)
        self.assertEqual(len(post_reset["sessionLogs"]), 0)
        self.assertEqual(
            harness.parse_first_int(page.get_by_test_id("weekly-sets-logged").inner_text()), 0
        )
        self.assertEqual(
            harness.parse_first_float(page.get_by_test_id("weekly-completion-percent").inner_text()), 0.0
        )


if __name__ == "__main__":
    unittest.main()
