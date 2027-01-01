"""Tier 2 Opaque-Box E2E Tests: Boundary, Negative, Security & Media Integrity (F1-F8, 48 Tests).

6 sharp boundary/negative/integrity tests per feature across 8 unittest.TestCase classes:
- TestF1ServerBoundaries (F1)
- TestF2PlanAndValidationBoundaries (F2)
- TestF3TimerBoundaries (F3)
- TestF4VideoAndMediaIntegrity (F4)
- TestF5RestTimerBoundaries (F5)
- TestF6SetWarningBoundaries (F6)
- TestF7RestDayBoundaries (F7)
- TestF8LayoutResponsiveAndSwapGuardrails (F8)
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import sys
import tempfile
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


def _valid_session_payload(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "dayId": "mon",
        "activityId": "mon-3",
        "startedAt": _iso_utc_offset(-60),
        "endedAt": _iso_utc_offset(0),
        "durationSeconds": 60,
        "setsCompletedAtLog": 2,
    }
    base.update(overrides)
    return base


# ===========================================================================
# Feature F1 Boundaries: Security, Payload Limits, Corrupt Recovery, SIGTERM (6)
# ===========================================================================

class TestF1ServerBoundaries(harness.E2ETestCase):
    """Tier 2 boundary/security tests for Feature F1."""

    def test_f1_b01_unknown_api_route_returns_404_json_no_store(self) -> None:
        for method, path in (("GET", "/api/does-not-exist"), ("POST", "/api/nonexistent")):
            with self.subTest(method=method, path=path):
                resp = self.api.request(method, path, json_body={} if method == "POST" else None)
                self.assert_json_error_response(resp, 404, f"{method} {path}")

    def test_f1_b02_oversized_body_over_64kb_returns_413(self) -> None:
        oversized_notes = "x" * 70_000
        raw_session = json.dumps(_valid_session_payload(notes=oversized_notes)).encode("utf-8")
        raw_rest = json.dumps(
            {"checkedItemIds": [], "feeling": "fresh", "notes": oversized_notes, "completed": True}
        ).encode("utf-8")
        self.assertGreater(len(raw_session), 65_536)
        self.assertGreater(len(raw_rest), 65_536)

        for path, body in (("/api/sessions/log", raw_session), ("/api/rest-day/fri", raw_rest)):
            with self.subTest(path=path):
                resp = self.api.post(
                    path,
                    raw_body=body,
                    headers={"Content-Type": "application/json"},
                )
                self.assert_json_error_response(resp, 413, f"oversized POST {path}")

        # Verify server remains responsive and healthy after 413 rejection
        health = self.api.health()
        self.assertEqual(health.status, 200)
        self.assertEqual(health.json().get("status"), "ok")

    def test_f1_b03_malformed_json_returns_400(self) -> None:
        bad_raw = b"{bad json!!"
        cases = (
            ("PATCH", "/api/activities/mon/mon-3"),
            ("POST", "/api/sessions/log"),
            ("POST", "/api/schedule/swap"),
        )
        for method, path in cases:
            with self.subTest(method=method, path=path):
                resp = self.api.request(
                    method,
                    path,
                    raw_body=bad_raw,
                    headers={"Content-Type": "application/json"},
                )
                self.assert_json_error_response(resp, 400, f"malformed JSON {method} {path}")

        state = self.get_state_data()
        self.assertEqual(len(state["sessionLogs"]), 0)
        self.assertEqual(state["dayOrder"], list(harness.EXPECTED_DAY_IDS))

    def test_f1_b04_path_traversal_encoded_and_raw_blocked(self) -> None:
        traversal_paths = (
            "/videos/..%2Fpackage.json",
            "/videos/..%2F..%2Fpackage.json",
            "/videos/../package.json",
            "/../package.json",
            "/videos/posters/..%2F..%2Fpackage.json",
        )
        for raw_path in traversal_paths:
            with self.subTest(path=raw_path):
                resp = self.api.get(raw_path)
                self.assertIn(
                    resp.status,
                    (400, 404),
                    f"Path traversal {raw_path} returned unsafe status {resp.status}",
                )
                self.assertNotIn(b"qrcode", resp.body.lower())
                self.assertNotIn(b'"dependencies"', resp.body.lower())

    def test_f1_b05_corrupt_data_file_auto_recovery(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stride50_corrupt_") as tmp:
            corrupt_path = Path(tmp) / "corrupt-state.json"
            corrupt_path.write_text("{corrupt:::not-json[[[", encoding="utf-8")

            with harness.ServerProcess(host="127.0.0.1", data_file=corrupt_path) as srv:
                client = harness.ApiClient(srv.base_url)
                h = client.health()
                self.assertEqual(h.status, 200)
                st = client.state()
                self.assertEqual(st.status, 200)
                self.assertEqual(st.json().get("schemaVersion"), 1)

                patch_resp = client.patch_preferences({"soundEnabled": False})
                self.assertEqual(patch_resp.status, 200)

            repaired = json.loads(corrupt_path.read_text(encoding="utf-8"))
            self.assertEqual(repaired.get("schemaVersion"), 1)
            self.assertFalse(repaired["preferences"]["soundEnabled"])

    def test_f1_b06_clean_sigterm_exit_zero_after_concurrent_writes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stride50_sigterm_") as tmp:
            state_path = Path(tmp) / "state.json"
            srv = harness.ServerProcess(host="127.0.0.1", data_file=state_path)
            srv.start()
            try:
                base = srv.base_url

                def _do_write(idx: int) -> int:
                    c = harness.ApiClient(base)
                    if idx < 4:
                        act_id = f"mon-{idx + 3}"
                        return c.patch_activity("mon", act_id, {"completedSets": 1}).status
                    return c.log_session(_valid_session_payload(durationSeconds=45)).status

                with ThreadPoolExecutor(max_workers=5) as pool:
                    statuses = list(pool.map(_do_write, range(5)))
                self.assertEqual(statuses[:4], [200, 200, 200, 200])
                self.assertEqual(statuses[4], 201)
            finally:
                rc = srv.stop(timeout=5.0)

            self.assertEqual(rc, 0, f"Expected clean SIGTERM exit 0, got {rc}")
            self.assertTrue(state_path.exists(), "DATA_FILE was not written before SIGTERM exit")
            persisted = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertEqual(persisted.get("schemaVersion"), 1)
            self.assertEqual(len(persisted.get("sessionLogs") or []), 1)
            for idx in range(4):
                act_state = harness.get_activity_state(persisted, "mon", f"mon-{idx + 3}")
                self.assertEqual(act_state.get("completedSets"), 1)


# ===========================================================================
# Feature F2 Boundaries: Resource Validation, Bounds & Scoped Reset (6)
# ===========================================================================

class TestF2PlanAndValidationBoundaries(harness.E2ETestCase):
    """Tier 2 boundary/validation tests for Feature F2."""

    def test_f2_b01_invalid_day_and_activity_ids_return_404(self) -> None:
        patch_cases = (
            ("bogus", "mon-3"),
            ("mon", "mon-99"),
            ("mon", "thu-3"),
        )
        for day_id, act_id in patch_cases:
            with self.subTest(patch=(day_id, act_id)):
                resp = self.api.patch_activity(day_id, act_id, {"completedSets": 1})
                self.assert_json_error_response(resp, 404, f"PATCH {day_id}/{act_id}")

        for bad_log in (
            _valid_session_payload(dayId="bogus"),
            _valid_session_payload(activityId="mon-99"),
        ):
            with self.subTest(log=bad_log):
                resp = self.api.log_session(bad_log)
                self.assert_json_error_response(resp, (400, 404), f"POST log {bad_log}")

        self.assertEqual(len(self.get_state_data()["sessionLogs"]), 0)

    def test_f2_b02_session_duration_out_of_range_returns_400(self) -> None:
        for bad_dur in (0, -5, 43201, 12.5, "60"):
            with self.subTest(durationSeconds=bad_dur):
                resp = self.api.log_session(_valid_session_payload(durationSeconds=bad_dur))
                self.assert_json_error_response(resp, 400, f"durationSeconds={bad_dur!r}")
        self.assertEqual(len(self.get_state_data()["sessionLogs"]), 0)

    def test_f2_b03_session_notes_length_boundary_1000_vs_1001(self) -> None:
        bad_resp = self.api.log_session(_valid_session_payload(notes="a" * 1001))
        self.assert_json_error_response(bad_resp, 400, "notes len=1001")
        self.assertEqual(len(self.get_state_data()["sessionLogs"]), 0)

        ok_resp = self.api.log_session(_valid_session_payload(notes="a" * 1000))
        self.assertEqual(ok_resp.status, 201, f"Expected 201 for notes len=1000: {ok_resp.text()[:200]}")
        self.assertEqual(len(ok_resp.json()["entry"]["notes"]), 1000)

    def test_f2_b04_delete_nonexistent_log_returns_404(self) -> None:
        missing = self.api.delete_session("no-such-log-id")
        self.assert_json_error_response(missing, 404, "DELETE missing log")

        created = self.api.log_session(_valid_session_payload(durationSeconds=30))
        self.assertEqual(created.status, 201)
        log_id = harness.get_log_id(created.json()["entry"])

        first_del = self.api.delete_session(log_id)
        self.assertEqual(first_del.status, 200)
        self.assertEqual(first_del.json()["deletedId"], log_id)

        second_del = self.api.delete_session(log_id)
        self.assert_json_error_response(second_del, 404, "second DELETE of same log")

    def test_f2_b05_reset_day_scope_isolation_and_invalid_day(self) -> None:
        self.assertEqual(self.api.patch_activity("mon", "mon-3", {"completedSets": 2}).status, 200)
        self.assertEqual(self.api.patch_activity("thu", "thu-3", {"completedSets": 2}).status, 200)

        bad_reset = self.api.reset(scope="day", day_id="bogus")
        self.assert_json_error_response(bad_reset, (400, 404), "reset invalid dayId")

        state_before = self.get_state_data()
        self.assertEqual(harness.get_activity_state(state_before, "mon", "mon-3").get("completedSets"), 2)
        self.assertEqual(harness.get_activity_state(state_before, "thu", "thu-3").get("completedSets"), 2)

        ok_reset = self.api.reset(scope="day", day_id="mon")
        self.assertEqual(ok_reset.status, 200)
        state_after = self.get_state_data()
        self.assertEqual(harness.get_activity_state(state_after, "mon", "mon-3").get("completedSets", 0), 0)
        self.assertEqual(harness.get_activity_state(state_after, "thu", "thu-3").get("completedSets"), 2)

    def test_f2_b06_session_duration_inclusive_bounds_1_and_43200(self) -> None:
        r1 = self.api.log_session(_valid_session_payload(durationSeconds=1))
        self.assertEqual(r1.status, 201, f"durationSeconds=1 failed: {r1.text()[:200]}")

        r2 = self.api.log_session(_valid_session_payload(durationSeconds=43200))
        self.assertEqual(r2.status, 201, f"durationSeconds=43200 failed: {r2.text()[:200]}")

        self.assertEqual(self.get_state_data()["summary"]["totalRecordedSeconds"], 43201)


# ===========================================================================
# Feature F3 Boundaries: Sub-1s Guard, Reset, Monotonicity, 24h Cap (6)
# ===========================================================================

class TestF3TimerBoundaries(harness.E2ETestCase):
    """Tier 2 boundary tests for Feature F3."""

    def test_f3_b01_sub_one_second_stop_triggers_timer_guard_notice(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        start_btn = self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3")
        stop_btn = page.get_by_test_id("btn-timer-stop-save-mon-3")
        start_btn.click()
        stop_btn.click()

        notice = page.get_by_test_id("timer-guard-notice")
        notice.wait_for(state="visible", timeout=5_000)
        self.assertTrue(len(notice.inner_text().strip()) > 0)

        state = self.get_state_data()
        self.assertEqual(len(state["sessionLogs"]), 0)
        self.assertEqual(state["summary"]["totalRecordedSeconds"], 0)

    def test_f3_b02_reset_cleanliness_from_paused_and_re_start(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 1)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-pause-mon-3").click()
        self.ensure_activity_visible(page, "mon-3", "btn-timer-reset-mon-3").click()

        time.sleep(0.2)
        self.assertEqual(self.get_timer_seconds(page, "mon-3"), 0)
        self.assertFalse(page.get_by_test_id("mini-active-timer").is_visible())
        self.assertEqual(len(self.get_state_data()["sessionLogs"]), 0)

        # Restart and immediately verify zero leaked draft time
        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        immediate = self.get_timer_seconds(page, "mon-3")
        self.assertLessEqual(immediate, 1, f"Reset leaked prior draft time on restart: {immediate}s")

    def test_f3_b03_negative_or_invalid_sets_completed_at_log_returns_400(self) -> None:
        for bad_sets in (-1, 1.5, "2"):
            with self.subTest(setsCompletedAtLog=bad_sets):
                resp = self.api.log_session(_valid_session_payload(setsCompletedAtLog=bad_sets))
                self.assert_json_error_response(resp, 400, f"setsCompletedAtLog={bad_sets!r}")
        self.assertEqual(len(self.get_state_data()["sessionLogs"]), 0)

    def test_f3_b04_monotonic_elapsed_across_multiple_pause_resume_cycles(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        time.sleep(0.7)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-pause-mon-3").click()
        p1_a = self.get_timer_seconds(page, "mon-3")
        time.sleep(0.7)
        p1_b = self.get_timer_seconds(page, "mon-3")
        self.assertEqual(p1_b, p1_a, "Timer advanced during pause cycle 1")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-resume-mon-3").click()
        time.sleep(0.7)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-pause-mon-3").click()
        p2_a = self.get_timer_seconds(page, "mon-3")
        self.assertGreaterEqual(p2_a, p1_b)
        time.sleep(0.7)
        p2_b = self.get_timer_seconds(page, "mon-3")
        self.assertEqual(p2_b, p2_a, "Timer advanced during pause cycle 2")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-resume-mon-3").click()
        time.sleep(0.8)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()

        state = self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 1,
            description="multi-cycle session log saved",
        )
        saved_dur = state["sessionLogs"][0]["durationSeconds"]
        self.assertGreaterEqual(saved_dur, 1)
        self.assertLessEqual(saved_dur, 4, f"Paused windows appear counted in saved duration: {saved_dur}s")

    def test_f3_b05_stale_24h_localstorage_snapshot_capped_on_reload(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 1)

        mutated = page.evaluate(
            """() => {
                const shiftMs = 30 * 3600 * 1000;
                const patchObj = (obj) => {
                    let changed = false;
                    if (!obj || typeof obj !== 'object') return false;
                    for (const [k, v] of Object.entries(obj)) {
                        if (typeof v === 'number' && v > 1_600_000_000_000 && /start|stamp|time|at/i.test(k)) {
                            obj[k] = v - shiftMs;
                            changed = true;
                        } else if (v && typeof v === 'object') {
                            if (patchObj(v)) changed = true;
                        }
                    }
                    return changed;
                };
                for (let i = 0; i < localStorage.length; i++) {
                    const key = localStorage.key(i);
                    const raw = localStorage.getItem(key);
                    if (!raw || !raw.includes('mon-3')) continue;
                    try {
                        const parsed = JSON.parse(raw);
                        if (patchObj(parsed)) {
                            localStorage.setItem(key, JSON.stringify(parsed));
                            return true;
                        }
                    } catch (_) {}
                }
                return false;
            }"""
        )
        self.assertTrue(mutated, "Could not locate active timer localStorage snapshot for mon-3")

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "mon")
        secs = self.get_timer_seconds(page, "mon-3")
        self.assertGreaterEqual(secs, 0)
        self.assertLessEqual(
            secs,
            86_400,
            f"Stale 30h localStorage snapshot was not capped at <= 24h (86400s): got {secs}s",
        )

    def test_f3_b06_session_log_missing_required_fields_returns_400(self) -> None:
        bad_payloads: list[object] = [
            {},
            {
                "dayId": "mon",
                "activityId": "mon-3",
                "startedAt": _iso_utc_offset(-30),
                "endedAt": _iso_utc_offset(0),
                "setsCompletedAtLog": 1,
            },
            {
                "dayId": "mon",
                "activityId": "mon-3",
                "startedAt": _iso_utc_offset(-30),
                "endedAt": _iso_utc_offset(0),
                "durationSeconds": 30,
            },
            [],
        ]
        for payload in bad_payloads:
            with self.subTest(payload=payload):
                resp = self.api.log_session(payload)
                self.assert_json_error_response(resp, 400, f"missing fields {payload!r}")
        self.assertEqual(len(self.get_state_data()["sessionLogs"]), 0)


# ===========================================================================
# Feature F4 Boundaries: 416 Range, PyAV All-24 Integrity & Motion, Fallback (6)
# ===========================================================================

class TestF4VideoAndMediaIntegrity(harness.E2ETestCase):
    """Tier 2 media integrity and error-handling tests for Feature F4."""

    def test_f4_b01_invalid_ranges_return_416_with_content_range(self) -> None:
        path = "/videos/goblet-squat.mp4"
        head = self.api.head(path)
        self.assertEqual(head.status, 200)
        file_size = int(head.header("content-length") or "0")
        self.assertGreater(file_size, 1000)

        for bad_range in ("bytes=999999999-", "bytes=500-100", "bytes=abc-def"):
            with self.subTest(range_header=bad_range):
                resp = self.api.get(path, headers={"Range": bad_range})
                self.assertEqual(
                    resp.status,
                    416,
                    f"Range {bad_range!r} expected 416, got {resp.status}",
                )
                self.assertEqual(resp.header("content-range"), f"bytes */{file_size}")

    def test_f4_b02_nonexistent_and_illegal_slug_videos_return_404_or_400(self) -> None:
        bad_paths = (
            "/videos/nonexistent-move.mp4",
            "/videos/posters/nonexistent-move.png",
            "/videos/UPPER_CASE.mp4",
            "/videos/bad%20name.mp4",
        )
        for path in bad_paths:
            with self.subTest(path=path):
                resp = self.api.get(path)
                self.assertIn(resp.status, (400, 404), f"GET {path} returned unexpected {resp.status}")

    def test_f4_b03_pyav_all_24_mp4s_codec_profile_yuv420p_640x480_24fps_faststart(self) -> None:
        for slug in harness.EXPECTED_SLUGS:
            with self.subTest(slug=slug):
                resp = self.api.get(f"/videos/{slug}.mp4")
                self.assertEqual(resp.status, 200)
                insp = harness.inspect_mp4_bytes(resp.body, sample_count=4)
                self.assertTrue(
                    insp.faststart,
                    f"{slug}.mp4 lacks +faststart (moov before mdat); atoms={insp.atoms}",
                )
                self.assertEqual(insp.video_stream_count, 1)
                self.assertEqual(insp.audio_stream_count, 0)
                self.assertEqual(insp.codec_name, "h264")
                self.assertIn(
                    "baseline",
                    insp.profile.lower(),
                    f"{slug}.mp4 unexpected H.264 profile: {insp.profile!r}",
                )
                self.assertEqual(insp.pix_fmt, "yuv420p")
                self.assertEqual((insp.width, insp.height), (640, 480))
                self.assertGreaterEqual(insp.fps, 23.5)
                self.assertLessEqual(insp.fps, 24.5)
                self.assertGreaterEqual(insp.duration_seconds, 3.9)
                self.assertLessEqual(insp.duration_seconds, 6.2)

    def test_f4_b04_pyav_all_24_mp4s_non_static_motion_and_24_distinct_sha256(self) -> None:
        hashes: dict[str, str] = {}
        for slug in harness.EXPECTED_SLUGS:
            with self.subTest(slug=slug):
                resp = self.api.get(f"/videos/{slug}.mp4")
                self.assertEqual(resp.status, 200)
                insp = harness.inspect_mp4_bytes(resp.body, sample_count=6)
                hashes[slug] = insp.sha256
                self.assertGreaterEqual(
                    insp.decoded_frame_count,
                    90,
                    f"{slug}.mp4 decoded too few frames: {insp.decoded_frame_count}",
                )
                self.assertGreater(
                    insp.max_changed_pixel_ratio,
                    0.005,
                    f"{slug}.mp4 appears static/frozen "
                    f"(max_changed_pixel_ratio={insp.max_changed_pixel_ratio:.5f} <= 0.005)",
                )
                self.assertGreater(
                    insp.pframe_max_delta,
                    0.25,
                    f"{slug}.mp4 lacks real P-frame motion "
                    f"(pframe_max_delta={insp.pframe_max_delta:.4f}, max_frame_delta={insp.max_frame_delta:.4f})",
                )
        self.assertEqual(
            len(set(hashes.values())),
            24,
            f"Expected 24 distinct MP4 SHA-256 digests, found {len(set(hashes.values()))}",
        )

    def test_f4_b05_all_24_posters_distinct_sha256_and_non_blank(self) -> None:
        hashes: dict[str, str] = {}
        for slug in harness.EXPECTED_SLUGS:
            with self.subTest(slug=slug):
                resp = self.api.get(f"/videos/posters/{slug}.png")
                self.assertEqual(resp.status, 200)
                hashes[slug] = hashlib.sha256(resp.body).hexdigest()
                w, h, _, max_stddev = harness.inspect_png_bytes(resp.body)
                self.assertEqual((w, h), (640, 480))
                self.assertGreater(
                    max_stddev,
                    5.0,
                    f"Poster {slug}.png appears blank/monochrome (max_stddev={max_stddev:.2f})",
                )
        self.assertEqual(
            len(set(hashes.values())),
            24,
            f"Expected 24 distinct poster SHA-256 digests, found {len(set(hashes.values()))}",
        )

    def test_f4_b06_video_error_fallback_ui_on_aborted_stream(self) -> None:
        # Aborted network stream logs a browser resource console error by design;
        # still assert zero uncaught pageerror exceptions!
        self.allow_console_errors = True

        def _abort_video(page: object) -> None:
            page.route("**/videos/goblet-squat.mp4", lambda route: route.abort("failed"))  # type: ignore[attr-defined]

        page = self.open_mobile_page(
            "chromium_android",
            route_setup=_abort_video,
            extra_context_options={"service_workers": "block"},
        )
        self.select_day(page, "mon")
        fallback = self.ensure_activity_visible(
            page, "mon-3", "video-error-fallback-mon-3", timeout_ms=10_000
        )
        self.assertTrue(len(fallback.inner_text().strip()) > 0)


# ===========================================================================
# Feature F5 Boundaries: Clamp 0, Cap 600s, Zero-Rest Guard, Bounds (6)
# ===========================================================================

class TestF5RestTimerBoundaries(harness.E2ETestCase):
    """Tier 2 boundary tests for Feature F5."""

    def test_f5_b01_minus_15_clamps_at_zero_never_negative(self) -> None:
        self.assertEqual(self.api.patch_activity("mon", "mon-3", {"restSecondsOverride": 10}).status, 200)
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        panel = page.get_by_test_id("rest-timer-panel")
        panel.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-rest-minus-15").click()
        time.sleep(0.3)

        display = page.get_by_test_id("rest-timer-display")
        if display.is_visible():
            disp_text = display.inner_text()
            self.assertNotIn("-", disp_text, f"Negative rest timer displayed: {disp_text!r}")
            self.assertEqual(harness.parse_timer_seconds(disp_text), 0)
        else:
            # Either rest-complete-banner is shown or panel cleanly dismissed
            self.assertTrue(
                page.get_by_test_id("rest-complete-banner").is_visible() or not panel.is_visible(),
                "Expected rest to clamp at 00:00, show completion banner, or dismiss cleanly",
            )

    def test_f5_b02_plus_15_caps_at_600_seconds(self) -> None:
        self.assertEqual(
            self.api.patch_activity("mon", "mon-3", {"restSecondsOverride": 595}).status, 200
        )
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        page.get_by_test_id("rest-timer-panel").wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-rest-pause").click()
        page.get_by_test_id("btn-rest-plus-15").click()
        page.get_by_test_id("btn-rest-plus-15").click()
        time.sleep(0.2)

        secs = self.get_rest_seconds(page)
        self.assertLessEqual(secs, 600, f"Rest timer exceeded 600s cap: {secs}s")
        self.assertGreaterEqual(secs, 595)

    def test_f5_b03_zero_rest_guard_never_opens_panel(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        # Part A: tue-3 easy-base-run has default restSeconds == 0
        self.select_day(page, "tue")
        self.ensure_activity_visible(page, "tue-3", "btn-set-complete-tue-3").click()
        time.sleep(0.5)
        self.assertFalse(
            page.get_by_test_id("rest-timer-panel").is_visible(),
            "Zero-rest activity tue-3 must never open rest-timer-panel",
        )

        # Part B: mon-3 overridden to restSecondsOverride: 0
        self.assertEqual(self.api.patch_activity("mon", "mon-3", {"restSecondsOverride": 0}).status, 200)
        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        time.sleep(0.5)
        self.assertFalse(
            page.get_by_test_id("rest-timer-panel").is_visible(),
            "Activity with restSecondsOverride=0 must never open rest-timer-panel",
        )

    def test_f5_b04_rest_seconds_override_bounds_400_vs_200(self) -> None:
        for bad_rest in (-1, 601, 30.5, "60"):
            with self.subTest(restSecondsOverride=bad_rest):
                resp = self.api.patch_activity("mon", "mon-3", {"restSecondsOverride": bad_rest})
                self.assert_json_error_response(resp, 400, f"restSecondsOverride={bad_rest!r}")

        for good_rest in (0, 600):
            with self.subTest(restSecondsOverride=good_rest):
                resp = self.api.patch_activity("mon", "mon-3", {"restSecondsOverride": good_rest})
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.json()["activityState"].get("restSecondsOverride"), good_rest)

    def test_f5_b05_invalid_preferences_playback_rate_returns_400(self) -> None:
        before_prefs = self.get_state_data()["preferences"]
        invalid_payloads = (
            {"defaultPlaybackRate": 2.0},
            {"defaultPlaybackRate": 0},
            {"defaultPlaybackRate": -0.5},
            {"defaultPlaybackRate": "1"},
            {"soundEnabled": "yes"},
        )
        for payload in invalid_payloads:
            with self.subTest(payload=payload):
                resp = self.api.patch_preferences(payload)
                self.assert_json_error_response(resp, 400, f"PATCH /api/preferences {payload!r}")
        self.assertEqual(self.get_state_data()["preferences"], before_prefs)

    def test_f5_b06_final_set_of_last_activity_does_not_open_inter_set_rest(self) -> None:
        self.assertEqual(self.api.patch_activity("mon", "mon-7", {"completedSets": 1}).status, 200)
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-7", "btn-set-complete-mon-7").click()
        page.get_by_test_id("banner-target-reached-mon-7").wait_for(state="visible", timeout=8_000)
        time.sleep(0.5)
        self.assertFalse(
            page.get_by_test_id("rest-timer-panel").is_visible(),
            "Completing final set of last activity mon-7 must not trigger inter-set rest",
        )


# ===========================================================================
# Feature F6 Boundaries: Override Bounds, Target Cap, Zero Clamp, Double-Tap (6)
# ===========================================================================

class TestF6SetWarningBoundaries(harness.E2ETestCase):
    """Tier 2 boundary tests for Feature F6."""

    def test_f6_b01_target_sets_override_bounds_400_vs_200(self) -> None:
        for bad_target in (0, -1, 11, 2.5, "3"):
            with self.subTest(targetSetsOverride=bad_target):
                resp = self.api.patch_activity("mon", "mon-3", {"targetSetsOverride": bad_target})
                self.assert_json_error_response(resp, 400, f"targetSetsOverride={bad_target!r}")

        for ok_target in (1, 10):
            with self.subTest(targetSetsOverride=ok_target):
                resp = self.api.patch_activity("mon", "mon-3", {"targetSetsOverride": ok_target})
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.json()["activityState"].get("targetSetsOverride"), ok_target)

    def test_f6_b02_target_sets_override_above_max_safe_emits_target_above_safe(self) -> None:
        api_resp = self.api.patch_activity("mon", "mon-3", {"targetSetsOverride": 6})
        self.assertEqual(api_resp.status, 200)
        warnings = api_resp.json()["warnings"]
        cap_warns = [w for w in warnings if w.get("code") == "TARGET_ABOVE_SAFE"]
        self.assertEqual(len(cap_warns), 1, f"Expected TARGET_ABOVE_SAFE, got {warnings!r}")
        self.assertEqual(cap_warns[0].get("severity"), "warning")

        self.assertEqual(self.api.reset("all").status, 200)
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "input-target-sets-mon-3")
        inp = self.resolve_input_element(page, "input-target-sets-mon-3")
        inp.fill("6")
        inp.dispatch_event("change")
        inp.blur()

        page.get_by_test_id("warning-target-cap-mon-3").wait_for(state="visible", timeout=8_000)

    def test_f6_b03_decrement_at_zero_clamped_and_api_negative_400(self) -> None:
        resp = self.api.patch_activity("mon", "mon-3", {"completedSets": -1})
        self.assert_json_error_response(resp, 400, "completedSets=-1")

        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")
        dec_btn = self.ensure_activity_visible(page, "mon-3", "btn-set-decrement-mon-3")
        if not dec_btn.is_disabled():
            dec_btn.click()
            time.sleep(0.25)

        completed, _ = self.get_set_counter(page, "mon-3")
        self.assertEqual(completed, 0)
        self.assertEqual(
            harness.get_activity_state(self.get_state_data(), "mon", "mon-3").get("completedSets", 0),
            0,
        )

    def test_f6_b04_single_set_activity_skips_final_set_warning(self) -> None:
        api_resp = self.api.patch_activity("tue", "tue-3", {"completedSets": 0})
        self.assertEqual(api_resp.status, 200)
        codes = {w.get("code") for w in api_resp.json()["warnings"]}
        self.assertNotIn("FINAL_SET", codes)
        self.assertIn("SINGLE_SET", codes)

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "tue")
        self.ensure_activity_visible(page, "tue-3", "btn-set-complete-tue-3")
        self.assertFalse(page.get_by_test_id("banner-final-set-tue-3").is_visible())

        page.get_by_test_id("btn-set-complete-tue-3").click()
        page.get_by_test_id("banner-target-reached-tue-3").wait_for(state="visible", timeout=8_000)

    def test_f6_b05_rapid_double_tap_at_target_cannot_bypass_over_set_modal(self) -> None:
        self.assertEqual(self.api.patch_preferences({"autoStartRest": False}).status, 200)
        self.assertEqual(self.api.patch_activity("mon", "mon-3", {"completedSets": 3}).status, 200)

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")
        btn = self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3")

        # Fire two rapid taps 10ms apart directly on the button
        btn.evaluate(
            """el => {
                el.click();
                setTimeout(() => el.click(), 10);
            }"""
        )
        page.get_by_test_id("warning-dialog-over-set").wait_for(state="visible", timeout=8_000)
        time.sleep(0.4)

        completed, target = self.get_set_counter(page, "mon-3")
        self.assertEqual((completed, target), (3, 3), "Double-tap bypassed over-set modal!")
        self.assertEqual(
            harness.get_activity_state(self.get_state_data(), "mon", "mon-3").get("completedSets"),
            3,
        )

    def test_f6_b06_invalid_activity_patch_field_types_return_400(self) -> None:
        bad_patches = (
            {"completedSets": "3"},
            {"completedSets": 1.5},
            {"completed": "true"},
            {"overSetConfirmed": "yes"},
        )
        for payload in bad_patches:
            with self.subTest(payload=payload):
                resp = self.api.patch_activity("mon", "mon-3", payload)
                self.assert_json_error_response(resp, 400, f"invalid patch {payload!r}")
        act = harness.get_activity_state(self.get_state_data(), "mon", "mon-3")
        self.assertEqual(act.get("completedSets", 0), 0)
        self.assertFalse(bool(act.get("completed")))


# ===========================================================================
# Feature F7 Boundaries: Non-Rest Day Rejection, Invalid Feeling/Notes, Uncomplete (6)
# ===========================================================================

class TestF7RestDayBoundaries(harness.E2ETestCase):
    """Tier 2 boundary tests for Feature F7."""

    def test_f7_b01_post_rest_day_on_non_rest_days_returns_400_not_a_rest_day(self) -> None:
        payload = {"checkedItemIds": [], "feeling": "fresh", "notes": "test", "completed": True}
        for day_id in ("mon", "sat", "sun"):
            with self.subTest(day_id=day_id):
                resp = self.api.save_rest_day(day_id, payload)
                err = self.assert_json_error_response(resp, 400, f"POST /api/rest-day/{day_id}")
                self.assertEqual(err.get("error"), "NOT_A_REST_DAY")
        self.assertEqual(self.get_state_data()["summary"]["restDaysLogged"], 0)

    def test_f7_b02_invalid_feeling_returns_400(self) -> None:
        for bad_feeling in ("exhausted", "amazing", 123, True):
            with self.subTest(feeling=bad_feeling):
                resp = self.api.save_rest_day(
                    "fri",
                    {"checkedItemIds": [], "feeling": bad_feeling, "notes": "", "completed": False},
                )
                self.assert_json_error_response(resp, 400, f"invalid feeling={bad_feeling!r}")
        fri_state = (self.get_state_data().get("restDays") or {}).get("fri") or {}
        self.assertIsNone(fri_state.get("feeling"))

    def test_f7_b03_optional_fri1_zero_sets_never_shows_incomplete_sets_modal(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "fri")

        self.ensure_activity_visible(page, "fri-1", "btn-mark-complete-fri-1").click()
        page.get_by_test_id("activity-completed-badge-fri-1").wait_for(state="visible", timeout=8_000)
        self.assertFalse(page.get_by_test_id("warning-dialog-incomplete-sets").is_visible())

        state = self.wait_for_api_condition(
            lambda st: harness.get_activity_state(st, "fri", "fri-1").get("completed") is True,
            description="optional fri-1 completed with 0 sets",
        )
        self.assertTrue(harness.get_activity_state(state, "fri", "fri-1").get("completed"))

    def test_f7_b04_rest_day_invalid_notes_and_types_return_400(self) -> None:
        bad_cases: list[tuple[str, dict[str, object]]] = [
            ("fri", {"checkedItemIds": [], "feeling": "fresh", "notes": 12345, "completed": False}),
            ("fri", {"checkedItemIds": "not-a-list", "feeling": "fresh", "notes": "", "completed": False}),
            ("fri", {"checkedItemIds": [], "feeling": "fresh", "notes": "", "completed": "yes"}),
            ("bogus", {"checkedItemIds": [], "feeling": "fresh", "notes": "", "completed": True}),
        ]
        for day_id, payload in bad_cases:
            with self.subTest(day_id=day_id, payload=payload):
                resp = self.api.save_rest_day(day_id, payload)
                self.assert_json_error_response(resp, (400, 404), f"rest-day {day_id}")
        self.assertEqual(self.get_state_data()["summary"]["restDaysLogged"], 0)

    def test_f7_b05_rest_day_uncomplete_and_uncheck_decrements_summary(self) -> None:
        item_ids = self.get_rest_day_checklist_ids()
        r_on = self.api.save_rest_day(
            "fri",
            {"checkedItemIds": item_ids[:2], "feeling": "fresh", "notes": "rested", "completed": True},
        )
        self.assertEqual(r_on.status, 200)
        self.assertEqual(r_on.json()["summary"]["restDaysLogged"], 1)

        r_off = self.api.save_rest_day(
            "fri",
            {"checkedItemIds": [], "feeling": None, "notes": "", "completed": False},
        )
        self.assertEqual(r_off.status, 200)
        self.assertEqual(r_off.json()["summary"]["restDaysLogged"], 0)

        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "fri")
        self.assertFalse(page.get_by_test_id("rest-day-completed-badge").is_visible())

    def test_f7_b06_rest_day_duplicate_or_unknown_checklist_ids_safe(self) -> None:
        item_ids = self.get_rest_day_checklist_ids()
        dup_resp = self.api.save_rest_day(
            "fri",
            {"checkedItemIds": [item_ids[0], item_ids[0]], "feeling": "normal", "notes": "", "completed": False},
        )
        self.assertEqual(dup_resp.status, 200, f"Duplicate checklist IDs crashed: {dup_resp.text()[:200]}")
        saved_ids = dup_resp.json()["restDayState"]["checkedItemIds"]
        self.assertIsInstance(saved_ids, list)
        self.assertLessEqual(len(saved_ids), 2)

        bad_elem = self.api.save_rest_day(
            "fri",
            {"checkedItemIds": [123], "feeling": "normal", "notes": "", "completed": False},
        )
        self.assert_json_error_response(bad_elem, 400, "non-string checklist ID")

        unknown_resp = self.api.save_rest_day(
            "fri",
            {
                "checkedItemIds": ["nonexistent-checklist-item"],
                "feeling": "normal",
                "notes": "",
                "completed": False,
            },
        )
        self.assertIn(
            unknown_resp.status,
            (200, 400),
            f"Unknown checklist ID returned unsafe status {unknown_resp.status}: {unknown_resp.text()[:200]}",
        )
        self.assert_api_json_headers(unknown_resp, "unknown checklist ID")
        if unknown_resp.status == 400:
            self.assert_json_error_response(unknown_resp, 400, "unknown checklist ID")
        else:
            self.assertIsInstance(unknown_resp.json().get("restDayState"), dict)


# ===========================================================================
# Feature F8 Boundaries: Mobile Overflow, Tap/Font Minimums, Swap Guardrails (6)
# ===========================================================================

class TestF8LayoutResponsiveAndSwapGuardrails(harness.E2ETestCase):
    """Tier 2 layout, ergonomics, and day-swap guardrail tests for Feature F8."""

    def _audit_all_views_overflow(self, profile: str, extra_days: tuple[str, ...] = ()) -> None:
        page = self.open_mobile_page(profile)
        self.select_day(page, "mon")
        self.assert_no_horizontal_overflow(page, f"{profile} mon")

        for day_id in extra_days:
            self.select_day(page, day_id)
            self.assert_no_horizontal_overflow(page, f"{profile} {day_id}")

        self.select_day(page, "fri")
        self.assert_no_horizontal_overflow(page, f"{profile} fri")

        page.get_by_test_id("nav-plan").click()
        page.get_by_test_id("btn-swap-days-mode").wait_for(state="visible", timeout=8_000)
        self.assert_no_horizontal_overflow(page, f"{profile} nav-plan")

        page.get_by_test_id("nav-library").click()
        page.get_by_test_id("library-filter-all").wait_for(state="visible", timeout=8_000)
        self.assert_no_horizontal_overflow(page, f"{profile} nav-library")

        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("weekly-progress-summary").wait_for(state="visible", timeout=8_000)
        self.assert_no_horizontal_overflow(page, f"{profile} nav-history")

        page.get_by_test_id("btn-phone-qr").click()
        page.get_by_test_id("modal-phone-qr").wait_for(state="visible", timeout=8_000)
        self.assert_no_horizontal_overflow(page, f"{profile} modal-phone-qr")
        self.dismiss_qr_modal(page)

        page.get_by_test_id("nav-today").click()
        self.select_day(page, "mon")
        page.get_by_test_id("btn-start-guided").click()
        page.get_by_test_id("guided-player").wait_for(state="visible", timeout=8_000)
        self.assert_no_horizontal_overflow(page, f"{profile} guided-player")

    def test_f8_b01_zero_horizontal_overflow_375x812_chromium(self) -> None:
        self._audit_all_views_overflow("chromium_iphone_se")

    def test_f8_b02_zero_horizontal_overflow_390x844_webkit(self) -> None:
        self._audit_all_views_overflow("webkit_iphone", extra_days=("sat",))

    def test_f8_b03_mobile_tap_targets_and_typography_minimums(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        body_px = float(page.evaluate("() => parseFloat(getComputedStyle(document.body).fontSize)"))
        self.assertGreaterEqual(body_px, 16.0, f"Body fontSize {body_px}px < 16px")

        timer_el = self.ensure_activity_visible(page, "mon-3", "timer-display-mon-3")
        timer_px = float(timer_el.evaluate("el => parseFloat(getComputedStyle(el).fontSize)"))
        self.assertGreaterEqual(timer_px, 48.0, f"Activity timer fontSize {timer_px}px < 48px")

        for testid in (
            "nav-today",
            "nav-plan",
            "nav-library",
            "nav-history",
            "btn-phone-qr",
            "day-tab-mon",
            "btn-timer-start-mon-3",
            "btn-set-complete-mon-3",
        ):
            self.assert_min_tap_target(page.get_by_test_id(testid).first, min_px=44.0, label=testid)

        page.get_by_test_id("btn-set-complete-mon-3").click()
        rest_disp = page.get_by_test_id("rest-timer-display")
        rest_disp.wait_for(state="visible", timeout=8_000)
        rest_px = float(rest_disp.evaluate("el => parseFloat(getComputedStyle(el).fontSize)"))
        self.assertGreaterEqual(rest_px, 48.0, f"Rest timer fontSize {rest_px}px < 48px")

    def test_f8_b04_masters_spacing_guardrail_adjacent_strength_days(self) -> None:
        self.ignored_console_error_patterns.append(r"status of 409|409\s*\(Conflict\)")
        swap_resp = self.api.swap_days("thu", "tue", confirmed=True)
        self.assertEqual(swap_resp.status, 200)
        warning = swap_resp.json().get("spacingWarning")
        self.assertTrue(
            isinstance(warning, str) and len(warning.strip()) > 0,
            f"Expected non-empty spacingWarning for adjacent strength days mon & thu, got {warning!r}",
        )

        self.assertEqual(self.api.reset("all").status, 200)
        plan = self.get_plan_data()
        page = self.open_mobile_page("chromium_android")
        page.get_by_test_id("nav-plan").click()
        self.select_swap_days_in_plan_ui(page, plan, "thu", "tue", confirm_if_prompted=False)
        warn_el = page.get_by_test_id("swap-spacing-warning")
        warn_el.wait_for(state="visible", timeout=8_000)
        self.assertTrue(len(warn_el.inner_text().strip()) > 0)

    def test_f8_b05_masters_spacing_guardrail_strength_before_long_run(self) -> None:
        swap_resp = self.api.swap_days("thu", "fri", confirmed=True)
        self.assertEqual(swap_resp.status, 200)
        warning = swap_resp.json().get("spacingWarning")
        self.assertTrue(
            isinstance(warning, str) and len(warning.strip()) > 0,
            f"Expected non-empty spacingWarning for strength directly before sat Long Run, got {warning!r}",
        )

    def test_f8_b06_invalid_and_same_day_swap_returns_400(self) -> None:
        bad_swaps = (
            {"dayIdA": "mon", "dayIdB": "mon"},
            {"dayIdA": "mon", "dayIdB": "funday"},
            {"dayIdA": "mon"},
            {},
        )
        for body in bad_swaps:
            with self.subTest(body=body):
                resp = self.api.post("/api/schedule/swap", json_body=body)
                self.assert_json_error_response(resp, 400, f"invalid swap {body!r}")
        self.assertEqual(self.get_state_data()["dayOrder"], list(harness.EXPECTED_DAY_IDS))


if __name__ == "__main__":
    unittest.main()
