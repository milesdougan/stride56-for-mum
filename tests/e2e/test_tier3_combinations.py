"""Tier 3 Opaque-Box E2E Tests: Cross-Feature Pairwise Interactions (15 Tests).

Covers pairwise cross-feature contracts across F1-F8:
- F3xF5: Live timer + scheduled rest auto-pause/resume & manual resume auto-skip
- F5xF6: Set progression + rest auto-trigger + FINAL_SET -> TARGET_REACHED
- F6xF8: Over-set modal + MAX_SAFE_EXCEEDED danger banner + reload persistence
- F3xF2: Activity switching draft preservation & single-active invariant
- F3xF1: Mid-running reload recovery via localStorage + session save
- F1xF8: Dual-device WebKit + Chromium bi-directional live sync + concurrent writes
- F2xF8: Day swap Masters spacing guardrail + plan/UI persistence
- F4xF3: Cross-browser live H.264 video playback alongside ticking live timer
- F7xF8: Friday rest day + optional fri-1 + weekly progress recalculation
- F8xF3xF5: Guided Focus Mode full timer/sets/rest/exit synchronization
- F6xF2: Custom targetSets override above maxSafeSets & warning escalation
- F8xF7xF3: Day-scoped reset vs full week reset cross-day isolation
- F5xF8: autoStartRest preference persistence & toggle
- F4xF8: defaultPlaybackRate preference sync across Today & Library videos
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
import time
import unittest

_E2E_DIR = str(Path(__file__).resolve().parent)
if _E2E_DIR not in sys.path:
    sys.path.insert(0, _E2E_DIR)

import harness  # noqa: E402


def _iso_utc_offset(delta_seconds: int = 0) -> str:
    return (
        (datetime.now(timezone.utc) + timedelta(seconds=delta_seconds))
        .isoformat()
        .replace("+00:00", "Z")
    )


class TestTier3Combinations(harness.E2ETestCase):
    """15 cross-feature pairwise interaction E2E tests."""

    def test_t3_01_live_timer_and_scheduled_rest_auto_pause_resume_no_double_count(self) -> None:
        self.assertEqual(
            self.api.patch_activity("mon", "mon-3", {"restSecondsOverride": 3}).status, 200
        )

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.assertEqual(self.get_timer_status(page, "mon-3"), "RUNNING")
        t_before = self.wait_for_timer_at_least(page, "mon-3", 2, timeout=5.0)

        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        panel = page.get_by_test_id("rest-timer-panel")
        panel.wait_for(state="visible", timeout=8_000)
        self.assertLessEqual(self.get_rest_seconds(page), 3)

        # Activity timer MUST auto-pause while rest is running (no double counting)
        self.assertNotEqual(self.get_timer_status(page, "mon-3"), "RUNNING")
        t_paused_1 = self.get_timer_seconds(page, "mon-3")
        time.sleep(1.3)
        t_paused_2 = self.get_timer_seconds(page, "mon-3")
        self.assertEqual(
            t_paused_2,
            t_paused_1,
            f"Activity timer ticked during active rest ({t_paused_1}s -> {t_paused_2}s)",
        )

        # Wait up to 4.5s for 3s rest to naturally complete and auto-resume activity timer
        deadline = time.monotonic() + 4.5
        rest_finished = False
        while time.monotonic() < deadline:
            banner_vis = page.get_by_test_id("rest-complete-banner").is_visible()
            panel_hid = not panel.is_visible()
            status = self.get_timer_status(page, "mon-3")
            if (banner_vis or panel_hid) and status == "RUNNING":
                rest_finished = True
                break
            time.sleep(0.15)
        self.assertTrue(
            rest_finished,
            "3s rest did not complete naturally and auto-resume mon-3 live timer",
        )

        time.sleep(1.5)
        t_resumed = self.get_timer_seconds(page, "mon-3")
        self.assertGreater(t_resumed, t_paused_2, "Auto-resumed timer did not advance")

        if panel.is_visible():
            self.dismiss_rest_if_visible(page, wait_ms=250)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()
        state = self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 1,
            description="mon-3 session saved after rest cycle",
        )
        entry = state["sessionLogs"][0]
        self.assertEqual(entry["activityId"], "mon-3")
        self.assertGreaterEqual(entry["durationSeconds"], 3)
        self.assertLessEqual(
            entry["durationSeconds"],
            t_before + 4,
            f"Saved duration {entry['durationSeconds']}s appears to include 3s rest window (t_before={t_before}s)",
        )

    def test_t3_02_manual_resume_live_timer_auto_skips_active_rest(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 1)

        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        panel = page.get_by_test_id("rest-timer-panel")
        panel.wait_for(state="visible", timeout=8_000)
        self.assertGreaterEqual(self.get_rest_seconds(page), 80)
        self.assertNotEqual(self.get_timer_status(page, "mon-3"), "RUNNING")

        resume_btn = self.get_visible_testid(page, "btn-timer-resume-mon-3")
        resume_btn.wait_for(state="visible", timeout=5_000)
        resume_btn.evaluate("el => el.scrollIntoView({ block: 'center' })")
        resume_btn.click()

        panel.wait_for(state="hidden", timeout=5_000)
        self.assertEqual(self.get_timer_status(page, "mon-3"), "RUNNING")

        t1 = self.get_timer_seconds(page, "mon-3")
        time.sleep(1.4)
        self.assertGreater(self.get_timer_seconds(page, "mon-3"), t1)

        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()
        state = self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 1,
            description="mon-3 session saved after manual resume auto-skip",
        )
        self.assertGreaterEqual(state["sessionLogs"][0]["durationSeconds"], 2)

    def test_t3_03_set_completion_final_set_rest_autotrigger_and_target_reached(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        self.assertEqual(self.get_set_counter(page, "mon-3"), (0, 3))
        self.assertFalse(page.get_by_test_id("banner-final-set-mon-3").is_visible())
        self.assertFalse(page.get_by_test_id("banner-target-reached-mon-3").is_visible())

        set_btn = self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3")

        # Set 1 / 3 -> rest opens, no final-set banner
        set_btn.click()
        self.wait_for_set_counter(page, "mon-3", 1, 3)
        panel = page.get_by_test_id("rest-timer-panel")
        panel.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("rest-timer-progress-ring").wait_for(state="visible", timeout=5_000)
        self.assertTrue(len(page.get_by_test_id("rest-timer-next-label").inner_text().strip()) > 0)
        self.assertFalse(page.get_by_test_id("banner-final-set-mon-3").is_visible())
        page.get_by_test_id("btn-rest-skip").click()
        panel.wait_for(state="hidden", timeout=5_000)

        # Set 2 / 3 -> FINAL_SET banner + rest opens again
        set_btn.click()
        self.wait_for_set_counter(page, "mon-3", 2, 3)
        final_banner = page.get_by_test_id("banner-final-set-mon-3")
        final_banner.wait_for(state="visible", timeout=8_000)
        self.assert_has_alert_role(final_banner, "banner-final-set-mon-3")
        panel.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-rest-skip").click()
        panel.wait_for(state="hidden", timeout=5_000)

        # Set 3 / 3 -> TARGET_REACHED cue, FINAL_SET hidden, no inter-set rest
        set_btn.click()
        self.wait_for_set_counter(page, "mon-3", 3, 3)
        page.get_by_test_id("banner-target-reached-mon-3").wait_for(state="visible", timeout=8_000)
        self.assertFalse(final_banner.is_visible())
        time.sleep(0.5)
        self.assertFalse(panel.is_visible(), "No inter-set rest should start after reaching targetSets")

        state = self.wait_for_api_condition(
            lambda st: harness.get_activity_state(st, "mon", "mon-3").get("completedSets") == 3,
            description="mon-3 3 sets synced",
        )
        self.assertEqual(state["summary"]["totalSetsLogged"], 3)

    def test_t3_04_over_set_dialog_max_safe_exceeded_banner_and_reload_persistence(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        set_btn = self.ensure_activity_visible(page, "mon-7", "btn-set-complete-mon-7")
        set_btn.click()
        self.dismiss_rest_if_visible(page, wait_ms=1000)
        set_btn.click()
        page.get_by_test_id("banner-target-reached-mon-7").wait_for(state="visible", timeout=8_000)

        # Attempt Set 3 (> targetSets 2, <= maxSafeSets 3): Cancel first
        set_btn.click()
        dialog = page.get_by_test_id("warning-dialog-over-set")
        dialog.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-over-set-cancel").click()
        dialog.wait_for(state="hidden", timeout=5_000)
        self.assertEqual(self.get_set_counter(page, "mon-7"), (2, 2))
        self.assertFalse(page.get_by_test_id("banner-over-set-mon-7").is_visible())

        # Attempt Set 3: Confirm -> OVER_SET banner
        set_btn.click()
        dialog.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-over-set-confirm").click()
        dialog.wait_for(state="hidden", timeout=5_000)
        self.dismiss_rest_if_visible(page, wait_ms=400)
        self.wait_for_set_counter(page, "mon-7", 3, 2)
        page.get_by_test_id("banner-over-set-mon-7").wait_for(state="visible", timeout=8_000)
        self.assertFalse(page.get_by_test_id("banner-max-safe-mon-7").is_visible())

        # Attempt Set 4 (> maxSafeSets 3): Confirm -> MAX_SAFE_EXCEEDED danger banner
        set_btn.click()
        dialog.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-over-set-confirm").click()
        dialog.wait_for(state="hidden", timeout=5_000)
        self.dismiss_rest_if_visible(page, wait_ms=400)

        self.wait_for_set_counter(page, "mon-7", 4, 2)
        max_banner = page.get_by_test_id("banner-max-safe-mon-7")
        max_banner.wait_for(state="visible", timeout=8_000)
        self.assert_has_alert_role(max_banner, "banner-max-safe-mon-7")

        # Reload and verify full persistence
        self.wait_for_api_condition(
            lambda st: harness.get_activity_state(st, "mon", "mon-7").get("completedSets") == 4,
            description="mon-7 4 sets persisted",
        )
        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-7")
        self.assertEqual(self.get_set_counter(page, "mon-7"), (4, 2))
        page.get_by_test_id("banner-max-safe-mon-7").wait_for(state="visible", timeout=8_000)
        self.assertEqual(self.get_state_data()["summary"]["totalSetsLogged"], 4)

    def test_t3_05_switching_activity_while_timer_running_preserves_draft_single_active(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        t_a1 = self.wait_for_timer_at_least(page, "mon-3", 2, timeout=5.0)

        self.ensure_activity_visible(page, "mon-4", "btn-timer-start-mon-4").click()
        self.assertEqual(self.get_timer_status(page, "mon-4"), "RUNNING")
        self.assertNotEqual(self.get_timer_status(page, "mon-3"), "RUNNING")

        time.sleep(1.6)
        self.assertGreaterEqual(self.get_timer_seconds(page, "mon-4"), 1)
        t_a_frozen = self.get_timer_seconds(page, "mon-3")
        self.assertGreaterEqual(t_a_frozen, t_a1)
        self.assertLessEqual(t_a_frozen, t_a1 + 1, "mon-3 draft continued ticking after switch")

        # Floating mini-active-timer visible across tabs
        page.get_by_test_id("nav-plan").click()
        page.get_by_test_id("mini-active-timer").wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("nav-today").click()
        self.select_day(page, "mon")

        # Resume mon-3 from draft (not 00:00!)
        self.ensure_activity_visible(page, "mon-3", "timer-display-mon-3")
        resume_a = self.get_visible_testid(page, "btn-timer-resume-mon-3")
        if resume_a.count() > 0 and resume_a.is_visible() and resume_a.is_enabled():
            resume_a.scroll_into_view_if_needed()
            resume_a.click()
        else:
            self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()

        self.assertEqual(self.get_timer_status(page, "mon-3"), "RUNNING")
        self.assertNotEqual(self.get_timer_status(page, "mon-4"), "RUNNING")
        self.assertGreaterEqual(self.get_timer_seconds(page, "mon-3"), t_a1)

        time.sleep(1.3)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()
        self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 1,
            description="mon-3 draft session saved",
        )

        # Resume & stop/save mon-4 draft
        self.ensure_activity_visible(page, "mon-4", "timer-display-mon-4")
        resume_b = self.get_visible_testid(page, "btn-timer-resume-mon-4")
        if resume_b.count() > 0 and resume_b.is_visible() and resume_b.is_enabled():
            resume_b.scroll_into_view_if_needed()
            resume_b.click()
        else:
            self.ensure_activity_visible(page, "mon-4", "btn-timer-start-mon-4").click()
        self.ensure_activity_visible(page, "mon-4", "btn-timer-stop-save-mon-4").click()

        state = self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 2,
            description="both mon-3 and mon-4 draft sessions saved",
        )
        logs_by_act = {e["activityId"]: e["durationSeconds"] for e in state["sessionLogs"]}
        self.assertIn("mon-3", logs_by_act)
        self.assertIn("mon-4", logs_by_act)
        self.assertGreaterEqual(logs_by_act["mon-3"], t_a1 + 1)
        self.assertGreaterEqual(logs_by_act["mon-4"], 1)

    def test_t3_06_page_reload_mid_running_timer_recovers_via_localstorage_and_saves(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "tue")

        self.ensure_activity_visible(page, "tue-3", "btn-timer-start-tue-3").click()
        t_pre = self.wait_for_timer_at_least(page, "tue-3", 2, timeout=5.0)
        ls_count = int(page.evaluate("() => Object.keys(localStorage).length"))
        self.assertGreater(ls_count, 0, "Running timer should snapshot state in localStorage")

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        time.sleep(1.0)
        self.select_day(page, "tue")

        t_after = self.get_timer_seconds(page, "tue-3")
        self.assertGreaterEqual(t_after, t_pre, "Mid-run reload lost accumulated timer seconds")
        time.sleep(1.3)
        self.assertGreater(self.get_timer_seconds(page, "tue-3"), t_pre)

        self.ensure_activity_visible(page, "tue-3", "btn-timer-stop-save-tue-3").click()
        state = self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 1,
            description="tue-3 session persisted after reload recovery",
        )
        self.assertEqual(state["sessionLogs"][0]["activityId"], "tue-3")
        self.assertGreaterEqual(state["sessionLogs"][0]["durationSeconds"], 3)
        self.ensure_activity_visible(page, "tue-3", "activity-recorded-total-tue-3")
        self.wait_for_testid_text_regex(page, "activity-recorded-total-tue-3", r"[1-9]")

    def test_t3_07_multi_context_phone_webkit_and_android_chromium_live_sync(self) -> None:
        item_ids = self.get_rest_day_checklist_ids()
        page_a = self.open_mobile_page("webkit_iphone")
        page_b = self.open_mobile_page("chromium_android")

        # A -> B: sets + live timer save
        self.select_day(page_a, "mon")
        self.ensure_activity_visible(page_a, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page_a, "mon-3", 2, timeout=5.0)
        self.ensure_activity_visible(page_a, "mon-3", "btn-timer-stop-save-mon-3").click()

        set_btn = self.ensure_activity_visible(page_a, "mon-3", "btn-set-complete-mon-3")
        set_btn.click()
        self.dismiss_rest_if_visible(page_a, wait_ms=1000)
        set_btn.click()
        self.dismiss_rest_if_visible(page_a, wait_ms=1000)

        self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 1
            and harness.get_activity_state(st, "mon", "mon-3").get("completedSets") == 2,
            description="Context A sets & session synced",
        )

        # Verify on Context B
        page_b.reload(wait_until="load")
        page_b.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page_b, "mon")
        self.assertEqual(self.get_set_counter(page_b, "mon-3"), (2, 3))
        page_b.get_by_test_id("banner-final-set-mon-3").wait_for(state="visible", timeout=8_000)

        page_b.get_by_test_id("nav-history").click()
        page_b.get_by_test_id("history-log-entry").first.wait_for(state="visible", timeout=8_000)
        page_b.get_by_test_id("history-log-list").wait_for(state="visible", timeout=8_000)
        self.assertGreaterEqual(page_b.get_by_test_id("history-log-entry").count(), 1)
        self.assertEqual(
            harness.parse_first_int(page_b.get_by_test_id("weekly-sets-logged").inner_text()), 2
        )

        # B -> A: Friday Rest Day completion
        page_b.get_by_test_id("nav-today").click()
        self.select_day(page_b, "fri")
        for item_id in item_ids[:2]:
            self.set_checklist_item(page_b, item_id, True)
        page_b.get_by_test_id("rest-feeling-fresh").click()
        page_b.get_by_test_id("btn-rest-day-complete").click()
        page_b.get_by_test_id("rest-day-completed-badge").wait_for(state="visible", timeout=8_000)
        self.wait_for_api_condition(
            lambda st: st["summary"]["restDaysLogged"] == 1,
            description="Context B rest day synced",
        )

        page_a.reload(wait_until="load")
        page_a.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page_a, "fri")
        page_a.get_by_test_id("rest-day-completed-badge").wait_for(state="visible", timeout=8_000)

        # Concurrent writes durability via server write queue
        def _patch(args: tuple[str, str, int]) -> int:
            d_id, a_id, sets = args
            return harness.ApiClient(self.base_url).patch_activity(
                d_id, a_id, {"completedSets": sets}
            ).status

        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = list(pool.map(_patch, [("tue", "tue-2", 1), ("thu", "thu-3", 2)]))
        self.assertEqual(statuses, [200, 200])

        final_state = self.get_state_data()
        self.assertEqual(harness.get_activity_state(final_state, "mon", "mon-3").get("completedSets"), 2)
        self.assertEqual(harness.get_activity_state(final_state, "tue", "tue-2").get("completedSets"), 1)
        self.assertEqual(harness.get_activity_state(final_state, "thu", "thu-3").get("completedSets"), 2)
        self.assertTrue(final_state["restDays"]["fri"]["completed"])
        self.assertEqual(len(final_state["sessionLogs"]), 1)
        self.assertEqual(final_state["summary"]["totalSetsLogged"], 5)
        self.assertEqual(final_state["summary"]["restDaysLogged"], 1)

    def test_t3_08_day_swap_masters_spacing_guardrail_and_plan_persistence(self) -> None:
        self.ignored_console_error_patterns.append(r"status of 409|409\s*\(Conflict\)")
        # 1. Safe swap API check
        safe_resp = self.api.swap_days("tue", "wed")
        self.assertEqual(safe_resp.status, 200)
        safe_body = safe_resp.json()
        self.assertFalse(safe_body.get("spacingWarning"))
        self.assertEqual(safe_body["dayOrder"][1:3], ["wed", "tue"])

        self.assertEqual(self.api.reset("all").status, 200)

        # 2. Unsafe swap API check (strength thu placed immediately before sat Long Run)
        unsafe_resp = self.api.swap_days("thu", "fri", confirmed=False)
        self.assertIn(unsafe_resp.status, (200, 409))
        unsafe_body = unsafe_resp.json()
        warn_val = unsafe_body.get("spacingWarning") or unsafe_body.get("message")
        self.assertTrue(
            isinstance(warn_val, str) and len(warn_val.strip()) > 0,
            f"Expected Masters spacing warning for thu<->fri: {unsafe_body!r}",
        )

        self.assertEqual(self.api.reset("all").status, 200)

        # 3. UI swap mon <-> wed (<48h between Strength A & B)
        plan = self.get_plan_data()
        page = self.open_mobile_page("chromium_android")
        page.get_by_test_id("nav-plan").click()
        self.select_swap_days_in_plan_ui(page, plan, "mon", "wed", confirm_if_prompted=False)

        warn_el = page.get_by_test_id("swap-spacing-warning")
        warn_el.wait_for(state="visible", timeout=8_000)
        self.assertTrue(len(warn_el.inner_text().strip()) > 0)

        # Click visible confirm CTA if swap awaits confirmation after warning
        clicked_confirm = False
        for confirm_btn in page.locator(
            'button:has-text("Confirm"), button:has-text("Swap Anyway"), '
            'button:has-text("Continue"), button:has-text("Apply"), '
            'button:has-text("Proceed"), button:has-text("Yes")'
        ).all():
            if confirm_btn.is_visible() and confirm_btn.is_enabled():
                confirm_btn.scroll_into_view_if_needed()
                confirm_btn.click()
                clicked_confirm = True
                break

        if clicked_confirm:
            self.wait_for_api_condition(
                lambda s: s["dayOrder"][0] == "wed" and s["dayOrder"][2] == "mon",
                description="UI swap confirm button committing mon<->wed dayOrder on server",
            )
        elif self.get_state_data()["dayOrder"][0] != "wed":
            self.assertEqual(self.api.swap_days("mon", "wed", confirmed=True).status, 200)

        st = self.get_state_data()
        self.assertEqual(st["dayOrder"][0], "wed")
        self.assertEqual(st["dayOrder"][2], "mon")
        updated_plan = self.get_plan_data()
        self.assertEqual(updated_plan["days"][0]["id"], "wed")
        self.assertEqual(updated_plan["days"][2]["id"], "mon")

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.assertEqual(self.get_state_data()["dayOrder"][0], "wed")
        wed_before_mon = page.evaluate(
            """() => {
                const w = document.querySelector('[data-testid="day-tab-wed"]');
                const m = document.querySelector('[data-testid="day-tab-mon"]');
                if (!w || !m) return false;
                return !!(w.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING);
            }"""
        )
        self.assertTrue(wed_before_mon, "Swapped dayOrder did not persist in week-strip after reload")

    def test_t3_09_cross_browser_video_playback_alongside_active_live_timer(self) -> None:
        for profile in ("webkit_iphone", "chromium_android"):
            with self.subTest(profile=profile):
                self.assertEqual(self.api.reset("all").status, 200)
                page = self.open_mobile_page(profile)
                self.select_day(page, "mon")

                self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
                self.ensure_activity_visible(page, "mon-3", "video-player-mon-3")
                video = self.resolve_video_element(page, "video-player-mon-3")
                meta = self.wait_for_video_metadata(video)
                self.assertTrue(meta["playsInline"])
                self.assertTrue(meta["controls"])
                self.assertIn("/videos/posters/goblet-squat.png", meta["poster"])
                self.assertIn("/videos/goblet-squat.mp4", meta["currentSrc"])
                self.assertEqual((meta["videoWidth"], meta["videoHeight"]), (640, 480))
                self.assertGreaterEqual(meta["duration"], 3.9)
                self.assertFalse(page.get_by_test_id("video-error-fallback-mon-3").is_visible())

                page.get_by_test_id("btn-video-speed-0.75-mon-3").click()
                self.assertAlmostEqual(float(video.evaluate("v => v.playbackRate")), 0.75, places=2)

                loop_before = bool(video.evaluate("v => !!v.loop"))
                page.get_by_test_id("btn-video-loop-mon-3").click()
                loop_after = bool(video.evaluate("v => !!v.loop"))
                self.assertEqual(loop_after, not loop_before)
                if not loop_after:
                    page.get_by_test_id("btn-video-loop-mon-3").click()
                    self.assertTrue(bool(video.evaluate("v => !!v.loop")))

                # Restore 1.0x speed before looping playback (Linux WebKit GStreamer stalls when loop=true && rate!=1.0)
                page.get_by_test_id("btn-video-speed-1-mon-3").click()
                self.assertAlmostEqual(float(video.evaluate("v => v.playbackRate")), 1.0, places=2)

                video.evaluate("async v => { v.muted = true; await v.play(); }")
                time.sleep(1.3)
                play_state = video.evaluate(
                    "v => ({ currentTime: v.currentTime, paused: v.paused, error: v.error ? v.error.code : null })"
                )
                self.assertIsNone(play_state["error"])
                self.assertFalse(play_state["paused"])
                self.assertGreater(play_state["currentTime"], 0.2)

                self.assertEqual(self.get_timer_status(page, "mon-3"), "RUNNING")
                self.assertGreaterEqual(self.get_timer_seconds(page, "mon-3"), 1)

                self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()
                state = self.wait_for_api_condition(
                    lambda st: len(st.get("sessionLogs") or []) == 1,
                    description=f"mon-3 session saved alongside video in {profile}",
                )
                self.assertEqual(state["sessionLogs"][0]["activityId"], "mon-3")

    def test_t3_10_rest_day_completion_optional_fri1_and_weekly_progress_recalc(self) -> None:
        item_ids = self.get_rest_day_checklist_ids()
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "fri")
        page.get_by_test_id("rest-day-view").wait_for(state="visible", timeout=8_000)

        for item_id in item_ids:
            self.set_checklist_item(page, item_id, True)
        page.get_by_test_id("rest-feeling-fresh").click()
        notes = self.resolve_input_element(page, "rest-day-notes")
        notes.fill("Calm legs, great sleep")
        notes.blur()
        page.get_by_test_id("btn-rest-day-complete").click()
        page.get_by_test_id("rest-day-completed-badge").wait_for(state="visible", timeout=8_000)

        # Mark optional fri-1 complete directly with 0 sets -> no warning modal, no rest panel
        self.ensure_activity_visible(page, "fri-1", "btn-mark-complete-fri-1").click()
        time.sleep(0.4)
        self.assertFalse(page.get_by_test_id("warning-dialog-incomplete-sets").is_visible())
        self.assertFalse(page.get_by_test_id("rest-timer-panel").is_visible())
        page.get_by_test_id("activity-completed-badge-fri-1").wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("weekly-progress-summary").wait_for(state="visible", timeout=8_000)
        st_now = self.wait_for_api_condition(
            lambda s: s["summary"]["restDaysLogged"] == 1
            and s["summary"]["completedDays"] >= 1
            and s["summary"]["pillars"]["yogaRest"]["done"] >= 1,
            description="Friday rest day and optional fri-1 reflected in weekly summary",
        )
        pct = harness.parse_first_float(page.get_by_test_id("weekly-completion-percent").inner_text())
        self.assertLessEqual(
            abs(pct - float(st_now["summary"]["completionPercent"])),
            1.0,
            f"UI weekly-completion-percent {pct} diverged from API {st_now['summary']['completionPercent']}",
        )

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "fri")
        page.get_by_test_id("rest-day-completed-badge").wait_for(state="visible", timeout=8_000)
        for item_id in item_ids:
            self.assertTrue(self.is_checklist_item_checked(page, item_id))
        self.assertEqual(self.resolve_input_element(page, "rest-day-notes").input_value(), "Calm legs, great sleep")

        st = self.get_state_data()
        self.assertEqual(st["summary"]["restDaysLogged"], 1)
        self.assertGreaterEqual(st["summary"]["pillars"]["yogaRest"]["done"], 1)
        self.assertGreaterEqual(st["summary"]["completedDays"], 1)

    def test_t3_11_guided_focus_mode_timer_sets_rest_and_exit_sync(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "sun")

        page.get_by_test_id("btn-start-guided").click()
        guided = page.get_by_test_id("guided-player")
        guided.wait_for(state="visible", timeout=8_000)
        self.assert_no_horizontal_overflow(page, "guided-player sun-1")

        guided.get_by_test_id("btn-timer-start-sun-1").first.click()
        self.wait_for_timer_at_least(guided, "sun-1", 1)

        guided.get_by_test_id("btn-set-complete-sun-1").first.click()
        panel = page.get_by_test_id("rest-timer-panel")
        panel.wait_for(state="visible", timeout=8_000)
        self.assertLessEqual(self.get_rest_seconds(page), 20)
        guided.get_by_test_id("banner-final-set-sun-1").first.wait_for(state="visible", timeout=8_000)
        self.assertNotEqual(self.get_timer_status(guided, "sun-1"), "RUNNING")

        page.get_by_test_id("btn-rest-skip").click()
        panel.wait_for(state="hidden", timeout=5_000)
        self.assertEqual(self.get_timer_status(guided, "sun-1"), "RUNNING")

        time.sleep(1.2)
        guided.get_by_test_id("btn-timer-stop-save-sun-1").first.click()
        self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 1,
            description="sun-1 session saved inside Guided Mode",
        )

        page.get_by_test_id("btn-exit-guided").click()
        guided.wait_for(state="hidden", timeout=5_000)

        self.wait_for_set_counter(page, "sun-1", 1, 2)
        self.get_visible_testid(page, "banner-final-set-sun-1").wait_for(state="visible", timeout=8_000)
        self.ensure_activity_visible(page, "sun-1", "activity-recorded-total-sun-1")
        self.wait_for_testid_text_regex(page, "activity-recorded-total-sun-1", r"[1-9]")
        self.assertEqual(self.get_state_data()["sessionLogs"][0]["activityId"], "sun-1")

    def test_t3_12_custom_target_sets_override_above_max_safe_and_warning_escalation(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "thu")

        self.ensure_activity_visible(page, "thu-6", "input-target-sets-thu-6")
        inp = self.resolve_input_element(page, "input-target-sets-thu-6")
        inp.fill("5")
        inp.dispatch_event("change")
        inp.blur()

        page.get_by_test_id("warning-target-cap-thu-6").wait_for(state="visible", timeout=8_000)
        self.wait_for_api_condition(
            lambda st: harness.get_activity_state(st, "thu", "thu-6").get("targetSetsOverride") == 5,
            description="thu-6 targetSetsOverride == 5 synced",
        )
        self.wait_for_set_counter(page, "thu-6", 0, 5)

        set_btn = self.ensure_activity_visible(page, "thu-6", "btn-set-complete-thu-6")
        for step in (1, 2, 3):
            set_btn.click()
            self.dismiss_rest_if_visible(page, wait_ms=900)
            self.wait_for_set_counter(page, "thu-6", step, 5)
        self.assertFalse(page.get_by_test_id("banner-max-safe-thu-6").is_visible())

        # Set 4 (> maxSafeSets 3 and == 5 - 1 -> MAX_SAFE_EXCEEDED + FINAL_SET in warning engine)
        set_btn.click()
        self.dismiss_rest_if_visible(page, wait_ms=900)
        self.wait_for_set_counter(page, "thu-6", 4, 5)
        self.get_visible_testid(page, "banner-max-safe-thu-6").wait_for(state="visible", timeout=8_000)
        self.get_visible_testid(page, "warning-target-cap-thu-6").wait_for(state="visible", timeout=8_000)

        api_check = self.api.patch_activity(
            "thu", "thu-6", {"completedSets": 4, "targetSetsOverride": 5, "overSetConfirmed": True}
        )
        self.assertEqual(api_check.status, 200)
        warn_codes = {w.get("code") for w in (api_check.json().get("warnings") or [])}
        self.assertIn("MAX_SAFE_EXCEEDED", warn_codes, f"Missing MAX_SAFE_EXCEEDED in {warn_codes!r}")
        self.assertIn("FINAL_SET", warn_codes, f"Missing FINAL_SET in {warn_codes!r}")

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "thu")
        self.ensure_activity_visible(page, "thu-6")
        self.assertEqual(self.resolve_input_element(page, "input-target-sets-thu-6").input_value(), "5")
        page.get_by_test_id("warning-target-cap-thu-6").wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("banner-max-safe-thu-6").wait_for(state="visible", timeout=8_000)

    def test_t3_13_day_scoped_reset_vs_full_week_reset_cross_day_isolation(self) -> None:
        item_ids = self.get_rest_day_checklist_ids()
        self.assertEqual(self.api.patch_activity("mon", "mon-3", {"completedSets": 2}).status, 200)
        self.assertEqual(
            self.api.log_session(
                {
                    "dayId": "mon",
                    "activityId": "mon-3",
                    "startedAt": _iso_utc_offset(-90),
                    "endedAt": _iso_utc_offset(0),
                    "durationSeconds": 90,
                    "setsCompletedAtLog": 2,
                }
            ).status,
            201,
        )
        self.assertEqual(self.api.patch_activity("tue", "tue-2", {"completedSets": 2}).status, 200)
        self.assertEqual(
            self.api.log_session(
                {
                    "dayId": "tue",
                    "activityId": "tue-2",
                    "startedAt": _iso_utc_offset(-120),
                    "endedAt": _iso_utc_offset(0),
                    "durationSeconds": 120,
                    "setsCompletedAtLog": 2,
                }
            ).status,
            201,
        )
        self.assertEqual(
            self.api.save_rest_day(
                "fri",
                {"checkedItemIds": [item_ids[0]], "feeling": "fresh", "notes": "good", "completed": True},
            ).status,
            200,
        )

        baseline = self.get_state_data()
        self.assertEqual(baseline["summary"]["totalSetsLogged"], 4)
        self.assertEqual(baseline["summary"]["totalRecordedSeconds"], 210)
        self.assertEqual(baseline["summary"]["restDaysLogged"], 1)
        self.assertEqual(len(baseline["sessionLogs"]), 2)

        # Day-scoped reset on Monday only
        day_reset = self.api.reset(scope="day", day_id="mon")
        self.assertEqual(day_reset.status, 200)
        self.assertEqual(day_reset.json().get("status"), "reset")

        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")
        self.assertEqual(self.get_set_counter(page, "mon-3"), (0, 3))

        self.select_day(page, "tue")
        self.assertEqual(self.get_set_counter(page, "tue-2"), (2, 3))

        self.select_day(page, "fri")
        page.get_by_test_id("rest-day-completed-badge").wait_for(state="visible", timeout=8_000)

        mid = self.get_state_data()
        self.assertEqual(mid["summary"]["totalSetsLogged"], 2)
        self.assertEqual(mid["summary"]["totalRecordedSeconds"], 120)
        self.assertEqual(mid["summary"]["restDaysLogged"], 1)
        self.assertEqual(len(mid["sessionLogs"]), 1)
        self.assertEqual(mid["sessionLogs"][0]["activityId"], "tue-2")

        # Full week reset via UI
        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("weekly-progress-summary").wait_for(state="visible", timeout=8_000)
        self.trigger_week_reset_ui(page)

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "tue")
        self.assertEqual(self.get_set_counter(page, "tue-2"), (0, 3))
        self.select_day(page, "fri")
        self.assertFalse(page.get_by_test_id("rest-day-completed-badge").is_visible())

    def test_t3_14_preferences_autostart_rest_false_suppresses_rest_panel_on_set_complete(self) -> None:
        resp = self.api.patch_preferences({"autoStartRest": False})
        self.assertEqual(resp.status, 200)
        self.assertFalse(resp.json()["preferences"]["autoStartRest"])

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        self.wait_for_set_counter(page, "mon-3", 1, 3)
        time.sleep(0.6)
        self.assertFalse(
            page.get_by_test_id("rest-timer-panel").is_visible(),
            "autoStartRest=false should suppress rest-timer-panel on Set 1",
        )

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.assertFalse(self.get_state_data()["preferences"]["autoStartRest"])

        # Re-enable autoStartRest and verify Set 2 triggers rest + FINAL_SET banner
        self.assertEqual(self.api.patch_preferences({"autoStartRest": True}).status, 200)
        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        page.get_by_test_id("rest-timer-panel").wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("banner-final-set-mon-3").wait_for(state="visible", timeout=8_000)

    def test_t3_15_preferences_default_playback_rate_syncs_activity_and_library_videos(self) -> None:
        resp = self.api.patch_preferences({"defaultPlaybackRate": 0.75})
        self.assertEqual(resp.status, 200)
        self.assertAlmostEqual(resp.json()["preferences"]["defaultPlaybackRate"], 0.75, places=2)

        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "video-player-mon-3")
        act_video = self.resolve_video_element(page, "video-player-mon-3")
        meta = self.wait_for_video_metadata(act_video)
        self.assertAlmostEqual(meta["playbackRate"], 0.75, places=2)

        # Verify Library video inherits defaultPlaybackRate=0.75 and survives reload
        # BEFORE clicking per-video speed buttons (which may legally persist defaultPlaybackRate).
        page.get_by_test_id("nav-library").click()
        page.get_by_test_id("library-filter-strength").click()
        card = self.get_visible_testid(page, "library-exercise-card-goblet-squat")
        card.wait_for(state="visible", timeout=8_000)
        card.scroll_into_view_if_needed()

        lib_video = card.locator("video >> visible=true").first
        if lib_video.count() == 0:
            # Expand card or preview trigger(s) if video renders lazily on open
            initial_page_videos = page.locator("video >> visible=true").count()
            collapsed = card.locator(
                'details:not([open]) > summary, button[aria-expanded="false"]'
            ).locator("visible=true")
            buttons = card.locator('button:not([aria-expanded="true"])').locator("visible=true")
            clicked_toggle = False
            btn_idx = 0
            for _ in range(5):
                if (
                    lib_video.count() > 0
                    or page.locator("video >> visible=true").count() > initial_page_videos
                ):
                    break
                if collapsed.count() > 0:
                    collapsed.first.click()
                    clicked_toggle = True
                elif btn_idx < buttons.count():
                    buttons.nth(btn_idx).click()
                    btn_idx += 1
                    clicked_toggle = True
                else:
                    break
            if not clicked_toggle:
                card.click()
            lib_video = card.locator("video >> visible=true").first
            if lib_video.count() == 0:
                lib_video = page.locator("video >> visible=true").last
        lib_meta = self.wait_for_video_metadata(lib_video)
        self.assertAlmostEqual(
            lib_meta["playbackRate"],
            0.75,
            places=2,
            msg="Library video did not inherit defaultPlaybackRate=0.75",
        )

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.assertAlmostEqual(
            self.get_state_data()["preferences"]["defaultPlaybackRate"], 0.75, places=2
        )

        # Now verify per-video speed buttons override playbackRate live on Today view
        page.get_by_test_id("nav-today").click()
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "video-player-mon-3")
        act_video = self.resolve_video_element(page, "video-player-mon-3")
        self.wait_for_video_metadata(act_video)

        page.get_by_test_id("btn-video-speed-0.5-mon-3").click()
        self.assertAlmostEqual(float(act_video.evaluate("v => v.playbackRate")), 0.5, places=2)
        page.get_by_test_id("btn-video-speed-1-mon-3").click()
        self.assertAlmostEqual(float(act_video.evaluate("v => v.playbackRate")), 1.0, places=2)


if __name__ == "__main__":
    unittest.main()
