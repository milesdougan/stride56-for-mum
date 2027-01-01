"""Tier 5 White-Box Adversarial Hardening E2E Tests (23 Tests).

Permanent regression coverage for every white-box frontend, PWA, Service Worker,
CSS geometry, concurrency, API, store, security, and CLI/launcher edge case
uncovered during Milestone M5 Phase 2 Adversarial Hardening:
- TestTier5FrontendAdversarial (17 tests: test_t5_01 .. test_t5_16, test_t5_23)
- TestTier5BackendAdversarial  (6 tests:  test_t5_17 .. test_t5_22)
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import http.client
import http.server
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import socketserver
import sys
import tempfile
import threading
import time
import unittest
from typing import Any, Callable
from urllib.parse import urlparse

_E2E_DIR = str(Path(__file__).resolve().parent)
if _E2E_DIR not in sys.path:
    sys.path.insert(0, _E2E_DIR)

import harness  # noqa: E402


# ---------------------------------------------------------------------------
# Internal Non-Blocking Threaded Delay / Fault HTTP Proxy (Stdlib Only)
# ---------------------------------------------------------------------------

_HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailers",
        "transfer-encoding",
        "upgrade",
    }
)


class _ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128


class _FaultDelayProxy:
    """Non-blocking threaded reverse proxy for deterministic async race/fault tests.

    Executes optional per-request delays or injected JSON fault responses in
    worker threads so Playwright's synchronous driver never stalls inside
    page.route() callbacks.
    """

    def __init__(
        self,
        upstream_base_url: str,
        rule_fn: Callable[[str, str, int], dict[str, Any] | None],
    ) -> None:
        parsed = urlparse(upstream_base_url)
        self.upstream_host = parsed.hostname or "127.0.0.1"
        self.upstream_port = parsed.port or 80
        self.rule_fn = rule_fn
        self._lock = threading.Lock()
        self._call_counts: dict[tuple[str, str], int] = {}
        self.recorded_requests: list[tuple[str, str, int]] = []
        self._server: _ThreadedHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def base_url(self) -> str:
        assert self._server is not None
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}"

    def start(self) -> str:
        proxy = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def _handle(self) -> None:
                method = self.command.upper()
                req_path = self.path
                path_no_qs = req_path.split("?", 1)[0]

                content_length = int(self.headers.get("Content-Length") or "0")
                req_body = self.rfile.read(content_length) if content_length > 0 else b""

                with proxy._lock:
                    key = (method, path_no_qs)
                    call_idx = proxy._call_counts.get(key, 0) + 1
                    proxy._call_counts[key] = call_idx
                    proxy.recorded_requests.append((method, path_no_qs, call_idx))

                rule = proxy.rule_fn(method, path_no_qs, call_idx) or {}
                delay = float(rule.get("delay", 0.0) or 0.0)
                if delay > 0:
                    time.sleep(delay)

                if "status" in rule:
                    status = int(rule["status"])
                    body_bytes = json.dumps(rule.get("json_body", {})).encode("utf-8")
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Content-Length", str(len(body_bytes)))
                    self.send_header("Connection", "close")
                    try:
                        self.end_headers()
                        if method != "HEAD":
                            self.wfile.write(body_bytes)
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                    return

                fwd_headers: dict[str, str] = {"Connection": "close"}
                for k, v in self.headers.items():
                    kl = k.lower()
                    if kl in _HOP_BY_HOP_HEADERS or kl == "host":
                        continue
                    fwd_headers[k] = v

                conn = http.client.HTTPConnection(
                    proxy.upstream_host, proxy.upstream_port, timeout=15.0
                )
                try:
                    conn.request(
                        method,
                        req_path,
                        body=req_body if content_length > 0 else None,
                        headers=fwd_headers,
                    )
                    resp = conn.getresponse()
                    resp_body = resp.read() if method != "HEAD" else b""
                    self.send_response(resp.status, resp.reason)
                    has_cl = False
                    for hk, hv in resp.getheaders():
                        hkl = hk.lower()
                        if hkl in _HOP_BY_HOP_HEADERS:
                            continue
                        if hkl == "content-length":
                            has_cl = True
                            self.send_header("Content-Length", hv if method == "HEAD" else str(len(resp_body)))
                        else:
                            self.send_header(hk, hv)
                    if not has_cl:
                        self.send_header("Content-Length", str(len(resp_body)))
                    self.send_header("Connection", "close")
                    try:
                        self.end_headers()
                        if method != "HEAD" and resp_body:
                            self.wfile.write(resp_body)
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                finally:
                    conn.close()

            do_GET = _handle
            do_HEAD = _handle
            do_POST = _handle
            do_PATCH = _handle
            do_DELETE = _handle
            do_PUT = _handle
            do_OPTIONS = _handle

        self._server = _ThreadedHTTPServer(("127.0.0.1", 0), _Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self.base_url

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=3.0)
            self._thread = None


# ---------------------------------------------------------------------------
# Frontend / PWA / Browser Adversarial Suite (17 Tests: test_t5_01..16, 23)
# ---------------------------------------------------------------------------

class TestTier5FrontendAdversarial(harness.E2ETestCase):
    """17 white-box adversarial browser/PWA tests covering T5-FE-01..T5-FE-15 & C2-FE-01..03."""

    def test_t5_01_qr_svg_sanitizer_blocks_css_escapes_comments_and_external_fetches(self) -> None:
        """T5-FE-01: SVG attribute sanitizer strips CSS escapes, comments, data:, image-set, expression()."""
        for profile in ("chromium_android", "webkit_iphone"):
            outbound_leaks: list[str] = []
            hostile_svg = (
                f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" '
                f'onload="window.__svgXss=true">'
                f"<script>window.__svgXss=true;</script>"
                f'<rect width="5" height="5" fill="\\75rl({self.base_url}/svg-leak-hex)"/>'
                f'<rect width="5" height="5" fill="u/**/rl({self.base_url}/svg-leak-comment1)"/>'
                f'<rect width="5" height="5" fill="url/**/({self.base_url}/svg-leak-comment2)"/>'
                f'<rect width="5" height="5" stroke="image-set(url({self.base_url}/svg-leak-imgset) 1x)"/>'
                f'<rect width="5" height="5" stroke="-webkit-image-set(url({self.base_url}/svg-leak-wk) 1x)"/>'
                f'<rect width="5" height="5" fill="expression(alert(1))"/>'
                f'<rect width="5" height="5" fill="data:image/svg+xml;base64,PHN2Zz4="/>'
                f'<rect width="5" height="5" fill="vbscript:msgbox(1)"/>'
                f'<rect width="5" height="5" fill="url({self.base_url}/svg-leak-ctrl)"/>'
                f'<path fill="#1C1917" d="M0 0h10v10H0z"/>'
                f"</svg>"
            )

            def setup_routes(page: Any, svg_markup: str = hostile_svg, leaks: list[str] = outbound_leaks) -> None:
                def handle_leak(route: Any) -> None:
                    leaks.append(route.request.url)
                    route.fulfill(status=204, body="")

                def handle_net(route: Any) -> None:
                    route.fulfill(
                        status=200,
                        content_type="application/json; charset=utf-8",
                        body=json.dumps(
                            {
                                "port": 3000,
                                "host": "0.0.0.0",
                                "localhostUrl": self.base_url,
                                "lanUrls": [self.base_url],
                                "primaryMobileUrl": self.base_url,
                                "qrSvg": svg_markup,
                                "interfaces": [],
                            }
                        ),
                    )

                page.route("**/svg-leak-*", handle_leak)
                page.route("**/api/network-info", handle_net)

            page = self.open_mobile_page(profile, route_setup=setup_routes)
            self.get_visible_testid(page, "btn-phone-qr").click()
            self.get_visible_testid(page, "modal-phone-qr").wait_for(state="visible", timeout=8_000)
            svg = self.resolve_svg_element(page, "qr-code-svg")
            svg.wait_for(state="visible", timeout=8_000)
            time.sleep(0.25)

            audit = page.evaluate(
                """() => {
                    const svg = document.querySelector('[data-testid="qr-code-svg"] svg');
                    const rects = Array.from(svg.querySelectorAll('rect')).map(r => ({
                        fill: r.getAttribute('fill'),
                        stroke: r.getAttribute('stroke'),
                    }));
                    const path = svg.querySelector('path');
                    return {
                        xss: Boolean(window.__svgXss),
                        scripts: svg.querySelectorAll('script').length,
                        onload: svg.getAttribute('onload'),
                        rects,
                        pathFill: path ? path.getAttribute('fill') : null,
                        pathD: path ? path.getAttribute('d') : null,
                    };
                }"""
            )
            self.assertEqual(outbound_leaks, [], f"{profile}: outbound SVG leak triggered: {outbound_leaks}")
            self.assertFalse(audit["xss"], f"{profile}: SVG script/onload executed")
            self.assertEqual(audit["scripts"], 0, f"{profile}: <script> survived SVG sanitization")
            self.assertIsNone(audit["onload"], f"{profile}: onload attribute survived")
            self.assertEqual(len(audit["rects"]), 9, f"{profile}: expected 9 sanitized <rect> nodes")
            for idx, r in enumerate(audit["rects"]):
                self.assertIsNone(r["fill"], f"{profile}: hostile fill survived on rect[{idx}]: {r}")
                self.assertIsNone(r["stroke"], f"{profile}: hostile stroke survived on rect[{idx}]: {r}")
            self.assertEqual(audit["pathFill"], "#1C1917")
            self.assertEqual(audit["pathD"], "M0 0h10v10H0z")
            self.dismiss_qr_modal(page)

    def test_t5_02_rest_day_notes_survive_throttled_feeling_then_complete_race(self) -> None:
        """T5-FE-02: Rapid Feeling -> Notes -> Log Rest Day Complete never wipes notes under throttled POST."""
        proxy = _FaultDelayProxy(
            self.base_url,
            lambda method, path, idx: {"delay": 0.55} if (method == "POST" and path == "/api/rest-day/fri" and idx == 1) else None,
        )
        proxy_url = proxy.start()
        self.addCleanup(proxy.stop)

        note_text = "8h sleep, Achilles calm, hydration ready"
        page = self.open_mobile_page("webkit_iphone", url_override=f"{proxy_url}/")
        self.select_day(page, "fri")

        # 1. Trigger slow POST #1 (feeling)
        self.get_visible_testid(page, "rest-feeling-fresh").click()

        # 2. Immediately fill notes & blur while POST #1 is still in flight
        notes_el = self.resolve_input_element(page, "rest-day-notes")
        notes_el.fill(note_text)
        notes_el.evaluate("el => el.blur()")

        # Wait for both feeling and notes to persist on server
        self.wait_for_api_condition(
            lambda st: st["restDays"]["fri"]["feeling"] == "fresh"
            and st["restDays"]["fri"]["notes"] == note_text,
            timeout=6.0,
            description="feeling and notes saved to server after throttled POST #1",
        )
        time.sleep(0.15)
        self.assertEqual(notes_el.input_value(), note_text, "DOM rest-day-notes was wiped by stale POST #1")

        # 3. Click Log Rest Day Complete (without touching optional fri-1)
        self.get_visible_testid(page, "btn-rest-day-complete").click()
        self.get_visible_testid(page, "rest-day-completed-badge").wait_for(state="visible", timeout=6_000)

        self.wait_for_api_condition(
            lambda st: st["restDays"]["fri"]["completed"] is True,
            timeout=6.0,
            description="Friday rest day marked completed on server",
        )

        # 4. Reload and verify both DOM and API retain notes + feeling + completed
        page.reload(wait_until="load", timeout=15_000)
        self.get_visible_testid(page, "week-strip").wait_for(state="visible", timeout=8_000)
        if self.get_visible_testid(page, "rest-day-view").count() == 0:
            self.select_day(page, "fri")

        reloaded_notes = self.resolve_input_element(page, "rest-day-notes").input_value()
        self.assertEqual(reloaded_notes, note_text)
        self.assertTrue(self.is_feeling_selected(page, "fresh"))
        self.assertTrue(self.get_visible_testid(page, "rest-day-completed-badge").is_visible())

        final_fri = self.get_state_data()["restDays"]["fri"]
        self.assertTrue(final_fri["completed"])
        self.assertEqual(final_fri["feeling"], "fresh")
        self.assertEqual(final_fri["notes"], note_text)

    def test_t5_03_slow_lan_cross_activity_stop_save_preserves_both_sessions(self) -> None:
        """T5-FE-03: Per-activity Stop & Save lock allows cross-activity save while blocking same-activity double-tap."""
        def rule(method: str, path: str, idx: int) -> dict[str, Any] | None:
            if method == "POST" and path == "/api/sessions/log":
                if idx == 1:
                    return {"delay": 1.6}
                if idx == 3:
                    return {"delay": 0.6}
            return None

        proxy = _FaultDelayProxy(self.base_url, rule)
        proxy_url = proxy.start()
        self.addCleanup(proxy.stop)

        page = self.open_mobile_page("chromium_android", url_override=f"{proxy_url}/")
        self.select_day(page, "mon")

        # 1. Start mon-3 -> >=1s -> Stop & Save (enters 1.6s slow POST #1)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 1)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()

        # 2. Immediately start mon-4 -> >=1s -> Stop & Save while POST #1 is still in flight
        self.ensure_activity_visible(page, "mon-4", "btn-timer-start-mon-4").click()
        self.wait_for_timer_at_least(page, "mon-4", 1)
        self.ensure_activity_visible(page, "mon-4", "btn-timer-stop-save-mon-4").click()

        st = self.wait_for_api_condition(
            lambda s: len(s["sessionLogs"]) == 2,
            timeout=8.0,
            description="both mon-3 and mon-4 session logs saved",
        )
        saved_ids = {entry["activityId"] for entry in st["sessionLogs"]}
        self.assertEqual(saved_ids, {"mon-3", "mon-4"})
        self.assertGreaterEqual(st["summary"]["totalRecordedSeconds"], 2)

        # Wait for UI to reconcile both cards to Ready (IDLE) 00:00
        self.wait_for_testid_text_regex(page, "timer-status-mon-3", r"Ready")
        self.wait_for_testid_text_regex(page, "timer-status-mon-4", r"Ready")
        self.assertEqual(self.get_timer_seconds(page, "mon-3"), 0)
        self.assertEqual(self.get_timer_seconds(page, "mon-4"), 0)

        # 3. Same-activity double-tap guard on mon-5 during slow POST #3 still creates exactly 1 log
        self.ensure_activity_visible(page, "mon-5", "btn-timer-start-mon-5").click()
        self.wait_for_timer_at_least(page, "mon-5", 1)
        stop_btn_5 = self.ensure_activity_visible(page, "mon-5", "btn-timer-stop-save-mon-5")
        stop_btn_5.click()
        # Rapid second click on the same activity while POST #3 is in flight
        if stop_btn_5.is_visible():
            stop_btn_5.click()

        self.wait_for_api_condition(
            lambda s: len(s["sessionLogs"]) == 3,
            timeout=6.0,
            description="mon-5 session log saved once",
        )
        time.sleep(0.5)
        final_logs = self.get_state_data()["sessionLogs"]
        self.assertEqual(len(final_logs), 3, "Double-tapping Stop & Save on same activity created duplicate log")
        self.assertEqual([l["activityId"] for l in final_logs].count("mon-5"), 1)

    def test_t5_04_stop_save_preserves_mark_complete_button_identity_and_rapid_click(self) -> None:
        """T5-FE-04: Stop & Save uses timer-only patch so btn-mark-complete-<id> DOM node survives and rapid clicks land."""
        self.assertEqual(self.api.patch_preferences({"autoStartRest": False}).status, 200)

        proxy = _FaultDelayProxy(
            self.base_url,
            lambda method, path, idx: {"delay": 0.25} if (method == "POST" and path == "/api/sessions/log") else None,
        )
        proxy_url = proxy.start()
        self.addCleanup(proxy.stop)

        page = self.open_mobile_page("webkit_iphone", url_override=f"{proxy_url}/")
        self.select_day(page, "mon")

        # Step 1: Verify exact DOM node identity of btn-mark-complete-mon-3 across Stop & Save resolution
        for expected_set in (1, 2, 3):
            self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
            self.wait_for_set_counter(page, "mon-3", expected_set, 3)

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 1)

        page.evaluate(
            """() => {
                window.__markBtnBefore = document.querySelector('[data-testid="btn-mark-complete-mon-3"]');
            }"""
        )
        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()

        self.wait_for_api_condition(
            lambda s: len(s["sessionLogs"]) == 1,
            timeout=6.0,
            description="mon-3 Stop & Save resolved",
        )
        self.wait_for_testid_text_regex(page, "timer-status-mon-3", r"Ready")

        identity = page.evaluate(
            """() => {
                const after = document.querySelector('[data-testid="btn-mark-complete-mon-3"]');
                return {
                    sameNode: after === window.__markBtnBefore,
                    stillConnected: Boolean(window.__markBtnBefore && window.__markBtnBefore.isConnected),
                };
            }"""
        )
        self.assertTrue(identity["sameNode"], f"btn-mark-complete-mon-3 was destroyed/recreated on Stop & Save: {identity}")
        self.assertTrue(identity["stillConnected"])

        # Step 2: Rapid Stop & Save -> immediate Mark Complete on mon-4 under 250ms delayed log POST
        for expected_set in (1, 2, 3):
            self.ensure_activity_visible(page, "mon-4", "btn-set-complete-mon-4").click()
            self.wait_for_set_counter(page, "mon-4", expected_set, 3)

        self.ensure_activity_visible(page, "mon-4", "btn-timer-start-mon-4").click()
        self.wait_for_timer_at_least(page, "mon-4", 1)

        stop_btn_4 = self.ensure_activity_visible(page, "mon-4", "btn-timer-stop-save-mon-4")
        mark_btn_4 = self.ensure_activity_visible(page, "mon-4", "btn-mark-complete-mon-4")
        stop_btn_4.click()
        mark_btn_4.click()

        self.wait_for_api_condition(
            lambda s: len(s["sessionLogs"]) == 2
            and harness.get_activity_state(s, "mon", "mon-4").get("completed") is True,
            timeout=6.0,
            description="rapid Stop & Save + Mark Complete both committed on mon-4",
        )
        self.get_visible_testid(page, "activity-completed-badge-mon-4").wait_for(
            state="visible", timeout=5_000
        )

    def test_t5_05_mid_rest_reload_clears_orphaned_paused_by_rest_and_prevents_spurious_resume(self) -> None:
        """T5-FE-05: Reloading mid-rest clears orphaned pausedByRest so card says 'Paused' and skipping another rest never resumes sat-3."""
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "sat")

        # 1. Start sat-3 live timer and trigger 60s hydration rest
        self.ensure_activity_visible(page, "sat-3", "btn-timer-start-sat-3").click()
        self.wait_for_timer_at_least(page, "sat-3", 1)
        self.ensure_activity_visible(page, "sat-3", "btn-set-complete-sat-3").click()
        self.get_visible_testid(page, "rest-timer-panel").wait_for(state="visible", timeout=6_000)

        pre_reload_status = self.get_visible_testid(page, "timer-status-sat-3").inner_text().strip()
        self.assertEqual(pre_reload_status, "Paused (Rest)")

        # 2. Reload page mid-rest
        page.reload(wait_until="load", timeout=15_000)
        self.get_visible_testid(page, "week-strip").wait_for(state="visible", timeout=8_000)
        if self.get_visible_testid(page, "activity-card-sat-3").count() == 0:
            self.select_day(page, "sat")

        self.assertEqual(self.get_visible_testid(page, "rest-timer-panel").count(), 0)
        post_reload_status = self.get_visible_testid(page, "timer-status-sat-3").inner_text().strip()
        self.assertEqual(post_reload_status, "Paused", "Orphaned 'Paused (Rest)' leaked after reload")
        mini_text = self.get_visible_testid(page, "mini-active-timer").inner_text()
        self.assertIn("Paused", mini_text)
        self.assertNotIn("Resting", mini_text)

        # 3. Complete Set 1 on a DIFFERENT activity (sat-2) and skip its rest -> sat-3 must STAY Paused
        self.ensure_activity_visible(page, "sat-2", "btn-set-complete-sat-2").click()
        self.get_visible_testid(page, "rest-timer-panel").wait_for(state="visible", timeout=6_000)
        self.get_visible_testid(page, "btn-rest-skip").click()
        self.get_visible_testid(page, "rest-timer-panel").wait_for(state="hidden", timeout=5_000)

        after_skip_status = self.get_visible_testid(page, "timer-status-sat-3").inner_text().strip()
        self.assertEqual(after_skip_status, "Paused", "Skipping sat-2 rest spuriously resumed sat-3")

        # 4. Manual Resume on sat-3 still works cleanly and preserves pre-reload elapsed time
        pre_resume_sec = self.get_timer_seconds(page, "sat-3")
        self.assertGreaterEqual(pre_resume_sec, 1)
        self.ensure_activity_visible(page, "sat-3", "btn-timer-resume-sat-3").click()
        self.wait_for_testid_text_regex(page, "timer-status-sat-3", r"Recording")
        self.wait_for_timer_at_least(page, "sat-3", pre_resume_sec + 1)

    def test_t5_06_default_playback_rate_125_applies_to_today_and_library_videos(self) -> None:
        """T5-FE-06: Contract 3 defaultPlaybackRate: 1.25 applies cleanly in both Today and Library without false aria-pressed."""
        resp = self.api.patch_preferences({"defaultPlaybackRate": 1.25})
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.json()["preferences"]["defaultPlaybackRate"], 1.25)

        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        video = self.resolve_video_element(page, "video-player-mon-3")
        self.wait_for_video_metadata(video)
        rates_today = video.evaluate("v => ({ rate: v.playbackRate, def: v.defaultPlaybackRate })")
        self.assertAlmostEqual(rates_today["rate"], 1.25, places=2)
        self.assertAlmostEqual(rates_today["def"], 1.25, places=2)
        for spd in ("0.5", "0.75", "1"):
            self.assertEqual(
                self.get_visible_testid(page, f"btn-video-speed-{spd}-mon-3").get_attribute("aria-pressed"),
                "false",
                f"Speed button {spd}x falsely marked aria-pressed='true' when rate is 1.25",
            )

        # Switch to Library and verify 1.25x applies there too
        self.get_visible_testid(page, "nav-library").click()
        lib_card = self.get_visible_testid(page, "library-exercise-card-goblet-squat")
        lib_card.wait_for(state="visible", timeout=8_000)
        lib_video = self.resolve_video_element(page, "library-video-goblet-squat")
        self.wait_for_video_metadata(lib_video)
        rates_lib = lib_video.evaluate("v => ({ rate: v.playbackRate, def: v.defaultPlaybackRate })")
        self.assertAlmostEqual(rates_lib["rate"], 1.25, places=2)
        self.assertAlmostEqual(rates_lib["def"], 1.25, places=2)

        lib_speed_pressed = lib_card.evaluate(
            """card => Array.from(card.querySelectorAll('.video-ctrl-btn'))
                .filter(b => b.textContent.includes('×'))
                .map(b => b.getAttribute('aria-pressed'))"""
        )
        self.assertEqual(lib_speed_pressed, ["false", "false", "false"])

        # Reload and confirm 1.25 persists
        page.reload(wait_until="load", timeout=15_000)
        self.select_day(page, "mon")
        reloaded_vid = self.resolve_video_element(page, "video-player-mon-3")
        self.wait_for_video_metadata(reloaded_vid)
        self.assertAlmostEqual(reloaded_vid.evaluate("v => v.playbackRate"), 1.25, places=2)

    def test_t5_07_modal_focus_trap_and_qr_cannot_clobber_active_safety_dialog(self) -> None:
        """T5-FE-07: Keyboard Tab/Shift+Tab stay trapped inside modal-root and btn-phone-qr cannot clobber open alertdialog."""
        self.assertEqual(self.api.patch_activity("mon", "mon-3", {"completedSets": 3}).status, 200)

        for profile in ("chromium_android", "webkit_iphone"):
            page = self.open_mobile_page(profile)
            self.select_day(page, "mon")

            trigger_btn = self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3")
            trigger_btn.focus()
            trigger_btn.click()

            dlg = self.get_visible_testid(page, "warning-dialog-over-set")
            dlg.wait_for(state="visible", timeout=6_000)

            visited_testids: set[str] = set()
            for step in range(6):
                page.keyboard.press("Tab")
                inside, active_tid = page.evaluate(
                    """() => {
                        const root = document.getElementById('modal-root');
                        const a = document.activeElement;
                        return [Boolean(root && a && root.contains(a)), a ? (a.getAttribute('data-testid') || a.tagName) : 'NONE'];
                    }"""
                )
                self.assertTrue(inside, f"{profile}: Tab #{step + 1} escaped modal-root onto {active_tid}")
                visited_testids.add(active_tid)

            for step in range(4):
                page.keyboard.press("Shift+Tab")
                inside, active_tid = page.evaluate(
                    """() => {
                        const root = document.getElementById('modal-root');
                        const a = document.activeElement;
                        return [Boolean(root && a && root.contains(a)), a ? (a.getAttribute('data-testid') || a.tagName) : 'NONE'];
                    }"""
                )
                self.assertTrue(inside, f"{profile}: Shift+Tab #{step + 1} escaped modal-root onto {active_tid}")
                visited_testids.add(active_tid)

            self.assertGreaterEqual(
                len(visited_testids),
                2,
                f"{profile}: Focus trap did not cycle across dialog buttons: {visited_testids}",
            )

            # Programmatically clicking btn-phone-qr while safety dialog is open MUST NOT clobber dialog
            page.evaluate("() => document.querySelector('[data-testid=\"btn-phone-qr\"]').click()")
            time.sleep(0.2)
            self.assertTrue(dlg.is_visible(), f"{profile}: Over-set dialog was clobbered by btn-phone-qr")
            self.assertEqual(
                self.get_visible_testid(page, "modal-phone-qr").count(),
                0,
                f"{profile}: Phone QR modal opened on top of active safety alertdialog",
            )

            # Escape closes dialog and restores focus to trigger button
            page.keyboard.press("Escape")
            dlg.wait_for(state="hidden", timeout=5_000)
            restored_tid = page.evaluate(
                "() => document.activeElement ? document.activeElement.getAttribute('data-testid') : null"
            )
            self.assertEqual(restored_tid, "btn-set-complete-mon-3")

    def test_t5_08_blank_target_sets_blur_restores_current_target_without_mutating_server(self) -> None:
        """T5-FE-08: Clearing input-target-sets-<id> to '' and blurring restores current target without mutating server."""
        page = self.open_mobile_page("chromium_iphone_se")
        self.select_day(page, "mon")

        inp = self.resolve_input_element(page, "input-target-sets-mon-3")
        self.assertEqual(inp.input_value(), "3")

        # 1. Clear to empty and blur -> restores "3", zero server mutation
        inp.fill("")
        inp.evaluate("el => el.blur()")
        time.sleep(0.3)

        self.assertEqual(inp.input_value(), "3")
        self.assertEqual(self.get_set_counter(page, "mon-3"), (0, 3))
        st1 = self.get_state_data()
        self.assertIsNone(harness.get_activity_state(st1, "mon", "mon-3").get("targetSetsOverride"))

        # 2. Explicit out-of-range "99" + blur -> clamps to 10 & shows warning-target-cap-mon-3
        inp.fill("99")
        inp.evaluate("el => el.blur()")
        self.wait_for_set_counter(page, "mon-3", 0, 10)
        self.assertEqual(inp.input_value(), "10")
        self.get_visible_testid(page, "warning-target-cap-mon-3").wait_for(state="visible", timeout=5_000)
        st2 = self.get_state_data()
        self.assertEqual(harness.get_activity_state(st2, "mon", "mon-3").get("targetSetsOverride"), 10)

        # 3. Clear to empty again when effective target is 10 -> restores "10" (not 1 or 3)
        inp.fill("")
        inp.evaluate("el => el.blur()")
        time.sleep(0.3)
        self.assertEqual(inp.input_value(), "10")
        st3 = self.get_state_data()
        self.assertEqual(harness.get_activity_state(st3, "mon", "mon-3").get("targetSetsOverride"), 10)

    def test_t5_09_exiting_guided_mode_dismisses_guided_transition_rest(self) -> None:
        """T5-FE-09: Exiting Guided Mode dismisses Guided-triggered transition rest without disturbing non-guided Today rest."""
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "wed")

        # Enter Guided Focus Mode on wed (starts on wed-1, targetSets=1, postActivityRestSeconds > 0)
        self.get_visible_testid(page, "btn-start-guided").click()
        guided = self.get_visible_testid(page, "guided-player")
        guided.wait_for(state="visible", timeout=8_000)

        self.ensure_activity_visible(guided, "wed-1", "btn-set-complete-wed-1").click()
        self.wait_for_set_counter(guided, "wed-1", 1, 1)
        self.ensure_activity_visible(guided, "wed-1", "btn-mark-complete-wed-1").click()

        rest_panel = self.get_visible_testid(page, "rest-timer-panel")
        rest_panel.wait_for(state="visible", timeout=6_000)
        self.assertIn("transition rest", rest_panel.inner_text().lower())

        # Exiting Guided Mode dismisses the Guided transition rest cleanly
        self.get_visible_testid(page, "btn-exit-guided").click()
        guided.wait_for(state="hidden", timeout=5_000)
        rest_panel.wait_for(state="hidden", timeout=5_000)

        # Manual non-guided post-activity rest on Today view MUST NOT be auto-dismissed on tab switch
        post_btn = self.ensure_activity_visible(page, "wed-1", "btn-post-activity-rest-wed-1")
        post_btn.click()
        rest_panel.wait_for(state="visible", timeout=6_000)
        self.get_visible_testid(page, "nav-plan").click()
        time.sleep(0.25)
        self.assertTrue(rest_panel.is_visible(), "Non-guided Today transition rest was wrongly dismissed on tab switch")
        self.get_visible_testid(page, "btn-rest-skip").click()
        rest_panel.wait_for(state="hidden", timeout=5_000)

    def test_t5_10_qr_modal_ignores_stale_failed_network_info_response(self) -> None:
        """T5-FE-10: Stale slow 500 on /api/network-info cannot overwrite a freshly reopened rendered QR modal."""
        self.ignored_console_error_patterns.append(r"500|Internal Server Error|Failed to load resource")

        def rule(method: str, path: str, idx: int) -> dict[str, Any] | None:
            if method == "GET" and path == "/api/network-info" and idx == 1:
                return {
                    "delay": 0.55,
                    "status": 500,
                    "json_body": {"error": "STALE_NET_ERR", "message": "Injected slow lookup failure"},
                }
            return None

        proxy = _FaultDelayProxy(self.base_url, rule)
        proxy_url = proxy.start()
        self.addCleanup(proxy.stop)

        page = self.open_mobile_page("chromium_android", url_override=f"{proxy_url}/")

        # 1. Open QR (req #1 enters 550ms delayed 500) -> Escape -> immediately reopen (req #2 returns 200)
        qr_btn = self.get_visible_testid(page, "btn-phone-qr")
        qr_btn.click()
        self.get_visible_testid(page, "modal-phone-qr").wait_for(state="visible", timeout=5_000)
        time.sleep(0.08)
        page.keyboard.press("Escape")
        self.get_visible_testid(page, "modal-phone-qr").wait_for(state="hidden", timeout=5_000)

        qr_btn.click()
        svg = self.resolve_svg_element(page, "qr-code-svg")
        svg.wait_for(state="visible", timeout=5_000)

        # Wait past req #1's 550ms delay so its rejection resolves in-browser
        time.sleep(0.65)

        self.assertTrue(svg.is_visible(), "Stale /api/network-info error wiped freshly rendered QR SVG")
        err_banners = page.locator('[data-testid="modal-phone-qr"] .warning-banner--danger')
        self.assertEqual(err_banners.count(), 0)
        self.dismiss_qr_modal(page)

    def test_t5_11_network_500_fault_injection_rolls_back_sound_and_recovers_via_retry_sync(self) -> None:
        """T5-FE-11: HTTP 500 shows connection banner, rolls back optimistic sound, preserves paused timer, and recovers on Retry Sync."""
        self.ignored_console_error_patterns.append(r"500|Internal Server Error|Failed to load resource")
        inject_500 = [True]

        def setup_routes(page: Any) -> None:
            def maybe_fail(route: Any) -> None:
                if inject_500[0]:
                    route.fulfill(
                        status=500,
                        content_type="application/json; charset=utf-8",
                        body=json.dumps(
                            {"error": "INJECTED_500", "message": "Simulated backend fault"}
                        ),
                    )
                else:
                    route.continue_()

            page.route("**/api/preferences", maybe_fail)
            page.route("**/api/activities/mon/mon-3", maybe_fail)
            page.route("**/api/sessions/log", maybe_fail)

        page = self.open_mobile_page("chromium_android", route_setup=setup_routes)
        self.select_day(page, "mon")
        banner = page.locator(".connection-banner")

        # 1. Sound toggle under 500 -> rolls back to true AND shows connection banner
        sound_btn = self.get_visible_testid(page, "btn-sound-toggle")
        self.assertEqual(sound_btn.get_attribute("aria-pressed"), "true")
        sound_btn.click()
        banner.wait_for(state="visible", timeout=5_000)
        self.assertEqual(sound_btn.get_attribute("aria-pressed"), "true")

        # 2. Set completion under 500 -> stays 0 / 3 and banner remains visible
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        time.sleep(0.25)
        self.assertEqual(self.get_set_counter(page, "mon-3"), (0, 3))
        self.assertTrue(banner.is_visible())

        # 3. Live timer Stop & Save under 500 -> stays safely PAUSED >= 1s (zero data loss)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 1)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()
        time.sleep(0.25)
        self.assertEqual(self.get_timer_status(page, "mon-3"), "PAUSED")
        self.assertGreaterEqual(self.get_timer_seconds(page, "mon-3"), 1)
        self.assertTrue(banner.is_visible())

        # 4. Lift fault injection, click Retry Sync -> banner disappears, save & set mutation succeed
        inject_500[0] = False
        banner.locator('button:has-text("Retry Sync")').click()
        banner.wait_for(state="hidden", timeout=6_000)

        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()
        self.wait_for_api_condition(
            lambda s: len(s["sessionLogs"]) == 1,
            timeout=6.0,
            description="paused timer saved after Retry Sync",
        )
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        self.wait_for_set_counter(page, "mon-3", 1, 3)
        self.dismiss_rest_if_visible(page)

    def test_t5_12_hostile_corrupt_localstorage_and_sessionstorage_hydration_scrubs_invalid_drafts(self) -> None:
        """T5-FE-12: Corrupt/prototype-polluting storage hydrates safely and scrubs unknown/malformed draft keys."""
        # Part A: Malformed JSON + __proto__ selected-day in sessionStorage (one-shot via sessionStorage marker)
        init_malformed = """
            if (!sessionStorage.getItem('__t5_12_seeded_a')) {
                sessionStorage.setItem('__t5_12_seeded_a', '1');
                localStorage.setItem('stride50:active-timer:v1', '{broken-json');
                sessionStorage.setItem('stride50:selected-day:v1', '__proto__');
            }
        """
        page = self.open_mobile_page("chromium_android", init_script=init_malformed)
        self.assertIsNone(page.evaluate("() => localStorage.getItem('stride50:active-timer:v1')"))
        self.assertIsNone(page.evaluate("() => ({}).polluted || null"))

        # Part B: Negative timestamps and unknown active dayId/activityId are discarded cleanly
        for hostile_raw in (
            '{"schemaVersion":1,"dayId":"mon","activityId":"mon-3","status":"RUNNING","startedAtMs":-5000,"accumulatedMs":-100,"firstStartedAtIso":null,"pausedByRest":false,"drafts":{}}',
            '{"schemaVersion":1,"dayId":"bogus","activityId":"hack-1","status":"PAUSED","startedAtMs":null,"accumulatedMs":5000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z","pausedByRest":false,"drafts":{}}',
        ):
            page.evaluate(
                "(raw) => localStorage.setItem('stride50:active-timer:v1', raw)",
                hostile_raw,
            )
            page.reload(wait_until="load", timeout=15_000)
            self.get_visible_testid(page, "week-strip").wait_for(state="visible", timeout=8_000)
            self.assertIsNone(page.evaluate("() => localStorage.getItem('stride50:active-timer:v1')"))

        # Part C: Valid paused mon-3 + valid mon::mon-4 draft alongside __proto__, bogus::hack-999, no-separator
        mixed_payload = (
            '{"schemaVersion":1,"dayId":"mon","activityId":"mon-3","status":"PAUSED",'
            '"startedAtMs":null,"accumulatedMs":5000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z",'
            '"pausedByRest":false,"drafts":{'
            '"__proto__":{"accumulatedMs":9000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z","polluted":true},'
            '"constructor":{"accumulatedMs":9000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z"},'
            '"bogus::hack-999":{"accumulatedMs":4000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z"},'
            '"mon::extra::sep":{"accumulatedMs":4000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z"},'
            '"no-separator":{"accumulatedMs":4000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z"},'
            '"mon::mon-4":{"accumulatedMs":3000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z"}'
            "}}"
        )
        page.evaluate(
            "(raw) => localStorage.setItem('stride50:active-timer:v1', raw)",
            mixed_payload,
        )
        page.reload(wait_until="load", timeout=15_000)
        self.select_day(page, "mon")

        self.assertIsNone(page.evaluate("() => ({}).polluted || null"))
        self.assertEqual(self.get_timer_status(page, "mon-3"), "PAUSED")
        self.assertEqual(self.get_timer_seconds(page, "mon-3"), 5)
        self.assertEqual(self.get_timer_seconds(page, "mon-4"), 3)

        scrubbed = json.loads(page.evaluate("() => localStorage.getItem('stride50:active-timer:v1')"))
        self.assertEqual(list(scrubbed["drafts"].keys()), ["mon::mon-4"])

        # Part C2 (C2-FE-03): Valid paused mon-3 + mon::mon-4 + ONLY __proto__ & constructor (NO bogus::hack-999)
        proto_only_payload = (
            '{"schemaVersion":1,"dayId":"mon","activityId":"mon-3","status":"PAUSED",'
            '"startedAtMs":null,"accumulatedMs":5000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z",'
            '"pausedByRest":false,"drafts":{'
            '"__proto__":{"accumulatedMs":9000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z","polluted":true},'
            '"constructor":{"accumulatedMs":9000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z"},'
            '"mon::mon-4":{"accumulatedMs":3000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z"}'
            "}}"
        )
        page.evaluate(
            "(raw) => localStorage.setItem('stride50:active-timer:v1', raw)",
            proto_only_payload,
        )
        page.reload(wait_until="load", timeout=15_000)
        self.select_day(page, "mon")

        self.assertIsNone(page.evaluate("() => ({}).polluted || null"))
        raw_after_c2 = page.evaluate("() => localStorage.getItem('stride50:active-timer:v1')")
        self.assertIsNotNone(raw_after_c2)
        self.assertNotIn("__proto__", raw_after_c2)
        self.assertNotIn("constructor", raw_after_c2)
        scrubbed_c2 = json.loads(raw_after_c2)
        self.assertEqual(list(scrubbed_c2["drafts"].keys()), ["mon::mon-4"])

        # Part D: IDLE + ONLY bogus drafts -> localStorage cleared completely to null
        bogus_only_idle = (
            '{"schemaVersion":1,"dayId":null,"activityId":null,"status":"IDLE",'
            '"startedAtMs":null,"accumulatedMs":0,"firstStartedAtIso":null,"pausedByRest":false,'
            '"drafts":{'
            '"bogus::hack-999":{"accumulatedMs":4000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z"},'
            '"no-separator":{"accumulatedMs":4000,"firstStartedAtIso":"2026-12-30T10:00:00.000Z"}'
            "}}"
        )
        page.evaluate(
            "(raw) => localStorage.setItem('stride50:active-timer:v1', raw)",
            bogus_only_idle,
        )
        page.reload(wait_until="load", timeout=15_000)
        self.get_visible_testid(page, "week-strip").wait_for(state="visible", timeout=8_000)
        self.assertIsNone(
            page.evaluate("() => localStorage.getItem('stride50:active-timer:v1')"),
            "IDLE snapshot containing only bogus draft keys was not cleared from localStorage",
        )

    def test_t5_13_week_reset_clears_video_ui_overrides_and_library_preserves_card_controls_across_filters(self) -> None:
        """T5-FE-13: Week Reset clears video UI overrides in Today & Library; Library preserves per-card loop/speed across filter switches."""
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        # 1. Toggle Today video loop Off -> Reset Week -> verify reset back to On
        loop_btn = self.ensure_activity_visible(page, "mon-3", "btn-video-loop-mon-3")
        loop_btn.click()
        self.assertEqual(loop_btn.get_attribute("aria-pressed"), "false")

        self.get_visible_testid(page, "nav-history").click()
        self.trigger_week_reset_ui(page)

        self.get_visible_testid(page, "nav-today").click()
        self.select_day(page, "mon")
        self.assertEqual(
            self.ensure_activity_visible(page, "mon-3", "btn-video-loop-mon-3").get_attribute("aria-pressed"),
            "true",
            "Today video loop override survived Week Reset",
        )

        # 2. In Library, set goblet-squat to 0.5x & Loop: Off without mutating server defaultPlaybackRate
        self.get_visible_testid(page, "nav-library").click()
        card = self.get_visible_testid(page, "library-exercise-card-goblet-squat")
        card.wait_for(state="visible", timeout=8_000)
        card.locator('button:has-text("0.5×")').click()
        card.locator('button:has-text("Loop: On")').click()

        vid = self.resolve_video_element(page, "library-video-goblet-squat")
        self.assertAlmostEqual(vid.evaluate("v => v.playbackRate"), 0.5, places=2)
        self.assertFalse(vid.evaluate("v => v.loop"))
        self.assertEqual(self.get_state_data()["preferences"]["defaultPlaybackRate"], 1)

        # 3. Switch category filter to Strength -> Back to All -> controls MUST survive
        self.get_visible_testid(page, "library-filter-strength").click()
        card_str = self.get_visible_testid(page, "library-exercise-card-goblet-squat")
        card_str.wait_for(state="visible", timeout=6_000)
        vid_str = self.resolve_video_element(page, "library-video-goblet-squat")
        self.assertAlmostEqual(vid_str.evaluate("v => v.playbackRate"), 0.5, places=2)
        self.assertFalse(vid_str.evaluate("v => v.loop"))
        self.assertEqual(card_str.locator('button:has-text("0.5×")').get_attribute("aria-pressed"), "true")
        self.assertEqual(card_str.locator('button:has-text("Loop: Off")').get_attribute("aria-pressed"), "false")

        self.get_visible_testid(page, "library-filter-all").click()
        vid_all = self.resolve_video_element(page, "library-video-goblet-squat")
        self.assertAlmostEqual(vid_all.evaluate("v => v.playbackRate"), 0.5, places=2)
        self.assertFalse(vid_all.evaluate("v => v.loop"))

        # 4. Reset Week -> Library card controls reset cleanly to 1x & Loop: On
        self.get_visible_testid(page, "nav-history").click()
        self.trigger_week_reset_ui(page)
        self.get_visible_testid(page, "nav-library").click()
        vid_reset = self.resolve_video_element(page, "library-video-goblet-squat")
        self.assertAlmostEqual(vid_reset.evaluate("v => v.playbackRate"), 1.0, places=2)
        self.assertTrue(vid_reset.evaluate("v => v.loop"))

    def test_t5_14_compact_375x812_and_landscape_rest_overlay_and_timer_geometry(self) -> None:
        """T5-FE-14: Zero Stop-&-Save wrap jump at 375px, clean gap above mini-timer, and zero header overlap at 375x640 & 667x375."""
        page = self.open_mobile_page("chromium_iphone_se")
        self.select_day(page, "mon")

        # 1. Measure Start vs Stop & Save button height at 375x812
        start_btn = self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3")
        start_box = start_btn.bounding_box()
        self.assertIsNotNone(start_box)
        assert start_box is not None
        start_h = start_box["height"]

        start_btn.click()
        stop_save_btn = self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3")
        stop_box = stop_save_btn.bounding_box()
        self.assertIsNotNone(stop_box)
        assert stop_box is not None
        self.assertLessEqual(
            abs(stop_box["height"] - start_h),
            1.0,
            f"Stop & Save wrapped at 375px: start={start_h}px vs stop_save={stop_box['height']}px",
        )

        # 2. Trigger inter-set rest while live timer (and mini-active-timer) are active
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        self.get_visible_testid(page, "rest-timer-panel").wait_for(state="visible", timeout=6_000)
        self.get_visible_testid(page, "mini-active-timer").wait_for(state="visible", timeout=6_000)

        for vp_w, vp_h in ((375, 812), (375, 640), (667, 375)):
            page.set_viewport_size({"width": vp_w, "height": vp_h})
            time.sleep(0.12)
            label = f"t5_14 {vp_w}x{vp_h}"

            self.assert_no_horizontal_overflow(page, label)
            geom = page.evaluate(
                """() => {
                    const hdr = document.querySelector('.app-header').getBoundingClientRect();
                    const rest = document.querySelector('[data-testid="rest-timer-panel"]').getBoundingClientRect();
                    const mini = document.querySelector('[data-testid="mini-active-timer"]').getBoundingClientRect();
                    const svg = document.querySelector('.rest-ring-svg').getBoundingClientRect();
                    const disp = document.querySelector('[data-testid="rest-timer-display"]');
                    const dispRect = disp.getBoundingClientRect();
                    const dispFont = parseFloat(getComputedStyle(disp).fontSize);
                    const btnRects = [
                        'btn-rest-minus-15',
                        'btn-rest-plus-15',
                        'btn-rest-pause',
                        'btn-rest-skip',
                        'btn-rest-mute-toggle',
                    ].map(tid => {
                        const el = document.querySelector(`[data-testid="${tid}"]`);
                        const r = el.getBoundingClientRect();
                        return { tid, w: r.width, h: r.height };
                    });
                    return {
                        headerBottom: hdr.bottom,
                        restTop: rest.top,
                        restBottom: rest.bottom,
                        miniTop: mini.top,
                        svgWidth: svg.width,
                        svgLeft: svg.left,
                        svgRight: svg.right,
                        dispWidth: dispRect.width,
                        dispLeft: dispRect.left,
                        dispRight: dispRect.right,
                        dispText: (disp.textContent || '').trim(),
                        dispFont,
                        btnRects,
                    };
                }"""
            )
            self.assertGreaterEqual(
                geom["restTop"],
                geom["headerBottom"] - 0.5,
                f"{label}: rest-panel top ({geom['restTop']}) overlaps header bottom ({geom['headerBottom']})",
            )
            self.assertGreaterEqual(
                geom["miniTop"] - geom["restBottom"],
                4.0,
                f"{label}: insufficient gap between rest-panel ({geom['restBottom']}) and mini-timer ({geom['miniTop']})",
            )
            self.assertGreaterEqual(
                geom["dispFont"],
                48.0,
                f"{label}: rest-timer-display fontSize {geom['dispFont']}px < 48px",
            )
            inner_diameter = geom["svgWidth"] * (178.0 / 212.0)
            self.assertLessEqual(
                geom["dispWidth"],
                inner_diameter - 8.0,
                f"{label}: rest digits '{geom['dispText']}' width {geom['dispWidth']:.2f}px violates inner ring diameter {inner_diameter:.2f}px (min 8px clearance)",
            )
            inner_inset = geom["svgWidth"] * (17.0 / 212.0)
            left_clearance = geom["dispLeft"] - (geom["svgLeft"] + inner_inset)
            right_clearance = (geom["svgRight"] - inner_inset) - geom["dispRight"]
            self.assertGreaterEqual(
                left_clearance,
                4.0,
                f"{label}: left inner ring clearance {left_clearance:.2f}px < 4px for '{geom['dispText']}'",
            )
            self.assertGreaterEqual(
                right_clearance,
                4.0,
                f"{label}: right inner ring clearance {right_clearance:.2f}px < 4px for '{geom['dispText']}'",
            )
            for br in geom["btnRects"]:
                self.assertGreaterEqual(br["w"], 43.5, f"{label}: {br['tid']} width {br['w']}px < 44px")
                self.assertGreaterEqual(br["h"], 43.5, f"{label}: {br['tid']} height {br['h']}px < 44px")

        # 3. Also verify max 10:00 rest countdown clears the compact 188px ring cleanly at 375x640
        page.set_viewport_size({"width": 375, "height": 640})
        time.sleep(0.12)
        self.get_visible_testid(page, "btn-rest-pause").click()
        plus_btn = self.get_visible_testid(page, "btn-rest-plus-15")
        for _ in range(36):
            if (self.get_visible_testid(page, "rest-timer-display").text_content() or "").strip() == "10:00":
                break
            plus_btn.click()
        max_geom = page.evaluate(
            """() => {
                const svg = document.querySelector('.rest-ring-svg').getBoundingClientRect();
                const disp = document.querySelector('[data-testid="rest-timer-display"]');
                const dispRect = disp.getBoundingClientRect();
                return {
                    svgWidth: svg.width,
                    svgLeft: svg.left,
                    svgRight: svg.right,
                    dispWidth: dispRect.width,
                    dispLeft: dispRect.left,
                    dispRight: dispRect.right,
                    dispFont: parseFloat(getComputedStyle(disp).fontSize),
                    dispText: (disp.textContent || '').trim(),
                };
            }"""
        )
        self.assertEqual(max_geom["dispText"], "10:00")
        self.assertGreaterEqual(max_geom["dispFont"], 48.0)
        max_inner_diameter = max_geom["svgWidth"] * (178.0 / 212.0)
        self.assertLessEqual(
            max_geom["dispWidth"],
            max_inner_diameter - 8.0,
            f"t5_14 375x640 max 10:00: width {max_geom['dispWidth']:.2f}px violates inner ring diameter {max_inner_diameter:.2f}px",
        )
        max_inner_inset = max_geom["svgWidth"] * (17.0 / 212.0)
        self.assertGreaterEqual(max_geom["dispLeft"] - (max_geom["svgLeft"] + max_inner_inset), 4.0)
        self.assertGreaterEqual((max_geom["svgRight"] - max_inner_inset) - max_geom["dispRight"], 4.0)

        self.get_visible_testid(page, "btn-rest-skip").click()
        self.get_visible_testid(page, "rest-timer-panel").wait_for(state="hidden", timeout=5_000)

    def test_t5_15_live_chromium_service_worker_range_passthrough_and_offline_recovery(self) -> None:
        """T5-FE-15A: Live Chromium SW caches shell only (zero /api or .mp4), passes Range 206, handles 503 OFFLINE & online recovery."""
        self.ignored_console_error_patterns.append(
            r"ERR_INTERNET_DISCONNECTED|Failed to load resource|503|Service Unavailable|Offline|network"
        )

        page = self.open_mobile_page(
            "chromium_android",
            extra_context_options={"service_workers": "allow"},
        )

        # Wait for Service Worker registration & activation
        sw_ready = page.evaluate(
            """async () => {
                const reg = await navigator.serviceWorker.ready;
                return Boolean(reg && reg.active && reg.active.state === 'activated');
            }"""
        )
        self.assertTrue(sw_ready, "Service Worker failed to activate on Chromium localhost")

        # Reload so SW actively controls the page
        page.reload(wait_until="load", timeout=15_000)
        self.get_visible_testid(page, "week-strip").wait_for(state="visible", timeout=8_000)
        has_controller = page.evaluate("() => Boolean(navigator.serviceWorker.controller)")
        self.assertTrue(has_controller, "Reloaded page is not controlled by active Service Worker")

        # Verify stride50-shell-v1 caches shell assets ONLY (zero /api/*, zero .mp4)
        cached_urls = page.evaluate(
            """async () => {
                const cache = await caches.open('stride50-shell-v1');
                const keys = await cache.keys();
                return keys.map(req => new URL(req.url).pathname);
            }"""
        )
        self.assertGreater(len(cached_urls), 0)
        self.assertEqual([u for u in cached_urls if u.startswith("/api/")], [])
        self.assertEqual([u for u in cached_urls if u.endswith(".mp4")], [])

        # Verify Range passthrough through controlled SW returns 206 with exact 1024 bytes
        range_res = page.evaluate(
            """async () => {
                const res = await fetch('/videos/goblet-squat.mp4', { headers: { Range: 'bytes=0-1023' } });
                const buf = await res.arrayBuffer();
                return { status: res.status, bytes: buf.byteLength };
            }"""
        )
        self.assertEqual(range_res["status"], 206)
        self.assertEqual(range_res["bytes"], 1024)

        # Verify direct top-level navigation to /api/health returns 200 (never hijacked to index.html)
        health_page = page.context.new_page()
        try:
            nav_resp = health_page.goto(f"{self.base_url}/api/health", wait_until="load", timeout=10_000)
            self.assertIsNotNone(nav_resp)
            assert nav_resp is not None
            self.assertEqual(nav_resp.status, 200)
            health_json = json.loads(health_page.inner_text("body"))
            self.assertEqual(health_json["status"], "ok")
        finally:
            health_page.close()

        # Go offline: /api/state returns SW's 503 OFFLINE JSON, and reloading / serves cached shell + Retry button
        page.context.set_offline(True)
        try:
            offline_api = page.evaluate(
                """async () => {
                    const res = await fetch('/api/state');
                    const data = await res.json();
                    return { status: res.status, error: data.error };
                }"""
            )
            self.assertEqual(offline_api["status"], 503)
            self.assertEqual(offline_api["error"], "OFFLINE")

            page.reload(wait_until="load", timeout=15_000)
            retry_boot = page.locator('button:has-text("Retry Loading Dashboard")')
            retry_boot.wait_for(state="visible", timeout=8_000)
        finally:
            page.context.set_offline(False)

        # Online recovery via Retry Loading Dashboard restores full live app
        page.locator('button:has-text("Retry Loading Dashboard")').click()
        self.get_visible_testid(page, "week-strip").wait_for(state="visible", timeout=10_000)
        self.assertEqual(self.page_errors, [])

    def test_t5_16_multi_device_cross_reset_and_same_activity_concurrent_contention(self) -> None:
        """T5-FE-15B: Cross-device Week Reset during live timer & concurrent same-activity edits reconcile identically."""
        # Part A: Device A (WebKit) resets week while Device B (Chromium) holds an active timer
        page_a = self.open_mobile_page("webkit_iphone")
        page_b = self.open_mobile_page("chromium_android")
        self.select_day(page_a, "mon")
        self.select_day(page_b, "mon")

        bad_responses_b: list[tuple[int, str]] = []
        page_b.on(
            "response",
            lambda r: bad_responses_b.append((r.status, r.url)) if r.status >= 400 else None,
        )

        self.ensure_activity_visible(page_b, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page_b, "mon-3", 1)

        self.get_visible_testid(page_a, "nav-history").click()
        self.trigger_week_reset_ui(page_a)

        self.ensure_activity_visible(page_b, "mon-3", "btn-timer-stop-save-mon-3").click()
        st_after_a = self.wait_for_api_condition(
            lambda s: len(s["sessionLogs"]) == 1,
            timeout=6.0,
            description="Device B session saved cleanly after Device A week reset",
        )
        self.assertEqual(bad_responses_b, [])
        self.assertEqual(page_b.locator(".connection-banner").count(), 0)
        expected_sec = st_after_a["activities"]["mon"]["mon-3"]["recordedSeconds"]
        self.assertGreaterEqual(expected_sec, 1)

        page_a.reload(wait_until="load", timeout=15_000)
        self.select_day(page_a, "mon")
        rec_el_a = self.ensure_activity_visible(page_a, "mon-3", "activity-recorded-total-mon-3")
        self.assertEqual(int(rec_el_a.get_attribute("data-recorded-seconds") or "0"), expected_sec)

        # Part B: Same-activity concurrent contention across Device A & Device B without reload
        self.assertEqual(self.api.patch_preferences({"autoStartRest": False}).status, 200)
        page_a.reload(wait_until="load", timeout=15_000)
        page_b.reload(wait_until="load", timeout=15_000)
        self.select_day(page_a, "mon")
        self.select_day(page_b, "mon")

        # Device A updates targetSets -> 4 and completes a set
        inp_a = self.resolve_input_element(page_a, "input-target-sets-mon-3")
        inp_a.fill("4")
        inp_a.evaluate("el => el.blur()")
        self.ensure_activity_visible(page_a, "mon-3", "btn-set-complete-mon-3").click()

        # Device B starts & saves a new session log and completes a set
        self.ensure_activity_visible(page_b, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page_b, "mon-3", 1)
        self.ensure_activity_visible(page_b, "mon-3", "btn-timer-stop-save-mon-3").click()
        self.ensure_activity_visible(page_b, "mon-3", "btn-set-complete-mon-3").click()

        st_final = self.wait_for_api_condition(
            lambda s: len(s["sessionLogs"]) == 2
            and harness.get_activity_state(s, "mon", "mon-3").get("targetSetsOverride") == 4
            and harness.get_activity_state(s, "mon", "mon-3").get("completedSets", 0) >= 1,
            timeout=8.0,
            description="multi-device mutations on mon-3 settled on server",
        )
        time.sleep(0.25)
        st_final = self.get_state_data()
        act_srv = harness.get_activity_state(st_final, "mon", "mon-3")

        # Reload both devices and assert 100% identical reconciled DOM matching server
        for dev_name, pg in (("device_a", page_a), ("device_b", page_b)):
            pg.reload(wait_until="load", timeout=15_000)
            self.select_day(pg, "mon")
            self.assertEqual(
                self.get_set_counter(pg, "mon-3"),
                (act_srv["completedSets"], 4),
                f"{dev_name}: set counter diverged from server",
            )
            self.assertEqual(
                self.resolve_input_element(pg, "input-target-sets-mon-3").input_value(),
                "4",
                f"{dev_name}: target input diverged from server",
            )
            rec_dom = int(
                self.ensure_activity_visible(pg, "mon-3", "activity-recorded-total-mon-3").get_attribute(
                    "data-recorded-seconds"
                )
                or "0"
            )
            self.assertEqual(
                rec_dom,
                act_srv["recordedSeconds"],
                f"{dev_name}: recordedSeconds diverged from server",
            )

    def test_t5_23_rest_day_notes_500_error_dedup_blur_and_unmounted_reset_guard(self) -> None:
        """C2-FE-01: Single POST on blur, 500 preserves unsaved notes across checklist taps & Complete persists them, and unmounted debounce cannot ghost-write after Week Reset."""
        self.ignored_console_error_patterns.append(r"500|Internal Server Error|Failed to load resource")

        proxy = _FaultDelayProxy(
            self.base_url,
            lambda method, path, idx: (
                {
                    "status": 500,
                    "json_body": {"error": "SIMULATED_500", "message": "Transient rest-day save failure"},
                }
                if (method == "POST" and path == "/api/rest-day/fri" and idx == 1)
                else None
            ),
        )
        proxy_url = proxy.start()
        self.addCleanup(proxy.stop)

        note_text = "My critical Achilles check-in note"
        page = self.open_mobile_page("webkit_iphone", url_override=f"{proxy_url}/")
        self.select_day(page, "fri")

        # Part A: Fill notes and blur -> 500 on call #1, deduplicated (exact 1 POST), note preserved across checklist tap, persisted on Complete
        notes_el = self.resolve_input_element(page, "rest-day-notes")
        notes_el.fill(note_text)
        notes_el.evaluate("el => el.blur()")
        time.sleep(0.45)

        rest_posts_after_blur = [
            req for req in proxy.recorded_requests if req[0] == "POST" and req[1] == "/api/rest-day/fri"
        ]
        self.assertEqual(
            len(rest_posts_after_blur),
            1,
            f"Expected exact 1 deduplicated POST on blur (no change+blur double-POST), got {rest_posts_after_blur}",
        )

        banner = page.locator(".connection-banner")
        banner.wait_for(state="visible", timeout=5_000)
        self.assertEqual(
            notes_el.input_value(),
            note_text,
            "Unsaved rest-day note disappeared immediately after HTTP 500",
        )

        # Tap first recovery checklist item (200 OK) -> checklist updates AND unsaved note MUST NOT be wiped
        first_checklist = page.locator('[data-testid^="rest-checklist-item-"]').first
        first_testid = first_checklist.get_attribute("data-testid")
        assert first_testid is not None
        first_item_id = first_testid.removeprefix("rest-checklist-item-")
        first_checklist.click()

        self.wait_for_api_condition(
            lambda st: first_item_id in st["restDays"]["fri"]["checkedItemIds"],
            timeout=6.0,
            description="first recovery checklist item persisted on server",
        )
        page.locator(f'[data-testid="{first_testid}"][aria-checked="true"]').wait_for(
            state="visible", timeout=6_000
        )
        self.assertEqual(first_checklist.get_attribute("aria-checked"), "true")
        self.assertEqual(
            notes_el.input_value(),
            note_text,
            "Unsaved rest-day note was silently wiped to empty after checklist tap following HTTP 500",
        )

        # Tap Log Rest Day Complete (200 OK) -> persists completed=True, checked item, AND unsaved note
        self.get_visible_testid(page, "btn-rest-day-complete").click()
        self.get_visible_testid(page, "rest-day-completed-badge").wait_for(state="visible", timeout=6_000)

        self.wait_for_api_condition(
            lambda st: st["restDays"]["fri"]["completed"] is True
            and first_item_id in st["restDays"]["fri"]["checkedItemIds"]
            and st["restDays"]["fri"]["notes"] == note_text,
            timeout=6.0,
            description="Complete persisted rest-day completed flag, checklist item, and unsaved notes",
        )

        # Reload and confirm full persistence on both DOM and API
        page.reload(wait_until="load", timeout=15_000)
        self.get_visible_testid(page, "week-strip").wait_for(state="visible", timeout=8_000)
        if self.get_visible_testid(page, "rest-day-view").count() == 0:
            self.select_day(page, "fri")

        self.assertEqual(self.resolve_input_element(page, "rest-day-notes").input_value(), note_text)
        self.assertTrue(self.get_visible_testid(page, "rest-day-completed-badge").is_visible())
        self.assertEqual(
            self.get_visible_testid(page, first_testid).get_attribute("aria-checked"),
            "true",
        )

        # Part B: Unmounted 350ms debounce during Week Reset must NOT write ghost notes into freshly reset week
        notes_el_after = self.resolve_input_element(page, "rest-day-notes")
        notes_el_after.evaluate(
            """el => {
                el.value = "GHOST NOTE FROM BEFORE RESET";
                el.dispatchEvent(new Event("input", { bubbles: true }));
            }"""
        )
        self.get_visible_testid(page, "nav-history").click()
        self.get_visible_testid(page, "btn-reset-week").click()
        self.get_visible_testid(page, "btn-reset-week-confirm").click()

        self.wait_for_api_condition(
            lambda st: st["restDays"]["fri"]["completed"] is False
            and st["restDays"]["fri"]["notes"] == "",
            timeout=6.0,
            description="Week Reset completed cleanly on server",
        )
        # Wait past the 350ms debounce window to confirm detached timer did not ghost-write pre-reset note
        time.sleep(0.6)
        post_reset_fri = self.get_state_data()["restDays"]["fri"]
        self.assertEqual(
            post_reset_fri["notes"],
            "",
            f"Detached 350ms rest-day debounce wrote ghost note after Week Reset: {post_reset_fri}",
        )


# ---------------------------------------------------------------------------
# Backend / API / Store / Concurrency / CLI Adversarial Suite (6 Tests: 17..22)
# ---------------------------------------------------------------------------

class TestTier5BackendAdversarial(harness.E2ETestCase):
    """6 white-box adversarial backend, store, concurrency & CLI tests (GAP-B1..B6, B8)."""

    def test_t5_17_api_rejects_invalid_and_truncated_utf8_json_bodies(self) -> None:
        """GAP-B2 & GAP-C2-B1: Strict UTF-8 body decoding rejects invalid/truncated/overlong/surrogate bytes and accepts valid BOM & multi-byte UTF-8."""
        invalid_rest = b'{"notes":"bad \xff\xfe"}'
        trunc_rest = b'{"notes":"trunc \xe2\x80"}'
        trunc_bom = b'\xef\xbb{"notes":"bad"}'
        overlong_rest = b'{"notes":"over \xc0\xaf"}'
        lone_surrogate_rest = b'{"notes":"surr \xed\xa0\x80"}'
        for raw_payload in (
            invalid_rest,
            trunc_rest,
            trunc_bom,
            overlong_rest,
            lone_surrogate_rest,
        ):
            resp = self.api.post(
                "/api/rest-day/fri",
                raw_body=raw_payload,
                headers={"Content-Type": "application/json"},
            )
            err = self.assert_json_error_response(resp, 400, "invalid UTF-8 rest-day body")
            self.assertEqual(err["error"], "INVALID_JSON")

        invalid_session = (
            b'{"dayId":"mon","activityId":"mon-3",'
            b'"startedAt":"2026-12-30T10:00:00.000Z","endedAt":"2026-12-30T10:01:00.000Z",'
            b'"durationSeconds":60,"setsCompletedAtLog":1,"notes":"trunc \xe2\x80"}'
        )
        sess_resp = self.api.post(
            "/api/sessions/log",
            raw_body=invalid_session,
            headers={"Content-Type": "application/json"},
        )
        err_sess = self.assert_json_error_response(sess_resp, 400, "invalid UTF-8 session log body")
        self.assertEqual(err_sess["error"], "INVALID_JSON")

        # Shared decoder recovers immediately on valid multi-byte UTF-8 after TypeError rejections
        valid_utf8_note = "Run 🏃‍♀️🔥 半程马拉松 café"
        ok_utf8 = self.api.post("/api/rest-day/fri", json_body={"notes": valid_utf8_note})
        self.assertEqual(ok_utf8.status, 200)
        self.assertEqual(ok_utf8.json()["restDayState"]["notes"], valid_utf8_note)

        # GAP-C2-B1: Valid UTF-8 BOM JSON split across TCP chunks ([0..2] + [2..]) -> 200 & strips BOM
        parsed = urlparse(self.base_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 80
        bom_body = b"\xef\xbb\xbf" + '{"notes":"BOM split 🏃"}'.encode("utf-8")
        headers_raw = (
            f"POST /api/rest-day/fri HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: {len(bom_body)}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii")
        with socket.create_connection((host, port), timeout=5.0) as sock:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            sock.sendall(headers_raw)
            sock.sendall(bom_body[:2])
            time.sleep(0.01)
            sock.sendall(bom_body[2:])
            chunks: list[bytes] = []
            while True:
                part = sock.recv(4096)
                if not part:
                    break
                chunks.append(part)
        raw_bom_resp = b"".join(chunks)
        bom_status = raw_bom_resp.split(b"\r\n", 1)[0].decode("latin-1")
        self.assertIn("200", bom_status, f"Expected 200 for UTF-8 BOM JSON body, got {bom_status!r}")
        bom_json = json.loads(raw_bom_resp.split(b"\r\n\r\n", 1)[1].decode("utf-8"))
        self.assertEqual(bom_json["restDayState"]["notes"], "BOM split 🏃")

        state = self.get_state_data()
        self.assertEqual(state["restDays"]["fri"]["notes"], "BOM split 🏃")
        self.assertEqual(state["sessionLogs"], [])

    def test_t5_18_corrupt_datafile_startup_shapes_truncated_utf8_and_duplicate_log_ids(self) -> None:
        """GAP-B2, GAP-B3, GAP-C2-B1, GAP-C2-B3: Valid UTF-8 BOM DATA_FILE loads cleanly; corrupt shapes trigger recovery + .corrupt.* backup."""
        clean_state = self.get_state_data()
        sample_log = {
            "id": "dup-id-123",
            "dayId": "mon",
            "activityId": "mon-3",
            "activityTitle": "Dumbbell Goblet Squat",
            "category": "strength",
            "startedAt": "2026-12-30T10:00:00.000Z",
            "endedAt": "2026-12-30T10:01:00.000Z",
            "durationSeconds": 60,
            "setsCompletedAtLog": 1,
            "rpe": None,
            "notes": "",
            "loggedAt": "2026-12-30T10:01:00.000Z",
        }

        # GAP-C2-B1: Valid UTF-8 BOM DATA_FILE boots cleanly with 0 .corrupt.* backups and preserves preferences/notes
        bom_state = json.loads(json.dumps(clean_state))
        bom_state["preferences"]["soundEnabled"] = False
        bom_state["restDays"]["fri"]["notes"] = "Persisted BOM 🏃"
        bom_srv = harness.ServerProcess(host="127.0.0.1")
        try:
            bom_srv.data_file.parent.mkdir(parents=True, exist_ok=True)
            bom_srv.data_file.write_bytes(b"\xef\xbb\xbf" + json.dumps(bom_state).encode("utf-8"))
            bom_srv.start()
            bom_client = harness.ApiClient(bom_srv.base_url)
            bom_loaded = bom_client.state().json()
            self.assertFalse(bom_loaded["preferences"]["soundEnabled"])
            self.assertEqual(bom_loaded["restDays"]["fri"]["notes"], "Persisted BOM 🏃")
            bom_backups = [
                p.name
                for p in bom_srv.data_file.parent.iterdir()
                if p.name.startswith(f"{bom_srv.data_file.name}.corrupt.")
            ]
            self.assertEqual(bom_backups, [], f"Valid UTF-8 BOM DATA_FILE was wiped as corrupt: {bom_backups}")
        finally:
            bom_srv.stop()

        oversized_sets_state = json.loads(json.dumps(clean_state))
        oversized_sets_state["activities"]["mon"]["mon-3"]["completedSets"] = 999

        dup_logs_state = json.loads(json.dumps(clean_state))
        dup_logs_state["sessionLogs"] = [sample_log, dict(sample_log)]

        ws_id_state = json.loads(json.dumps(clean_state))
        ws_id_state["sessionLogs"] = [{**sample_log, "id": "   \t "}]

        non_str_id_state = json.loads(json.dumps(clean_state))
        non_str_id_state["sessionLogs"] = [{**sample_log, "id": 123}]

        trunc_template = json.loads(json.dumps(clean_state))
        trunc_template["restDays"]["fri"]["notes"] = "__UTF8_MARKER__"
        head, tail = json.dumps(trunc_template).split("__UTF8_MARKER__")
        trunc_utf8_bytes = head.encode("utf-8") + b"\xe2\x80" + tail.encode("utf-8")
        overlong_utf8_bytes = head.encode("utf-8") + b"\xc0\xaf" + tail.encode("utf-8")
        surrogate_utf8_bytes = head.encode("utf-8") + b"\xed\xa0\x80" + tail.encode("utf-8")
        trunc_bom_bytes = b"\xef\xbb" + json.dumps(clean_state).encode("utf-8")

        proto_log_raw = (
            '{"schemaVersion":1,"weekStartIso":"2026-12-28","updatedAt":"2026-12-30T00:00:00.000Z",'
            '"dayOrder":["mon","tue","wed","thu","fri","sat","sun"],"preferences":{},'
            '"activities":{},"restDays":{},"sessionLogs":[{"__proto__":{"pwn":true}}]}'
        ).encode("utf-8")

        hostile_cases: list[tuple[str, bytes]] = [
            ("json-null", b"null"),
            ("json-number", b"123"),
            ("bad-schema-version", json.dumps({"schemaVersion": 999}).encode("utf-8")),
            ("activities-null", json.dumps({**clean_state, "activities": None}).encode("utf-8")),
            ("session-logs-null-empty", json.dumps({**clean_state, "sessionLogs": [None, {}]}).encode("utf-8")),
            ("oversized-completed-sets", json.dumps(oversized_sets_state).encode("utf-8")),
            ("nested-proto-session-logs", proto_log_raw),
            ("truncated-utf8-in-notes", trunc_utf8_bytes),
            ("truncated-bom-datafile", trunc_bom_bytes),
            ("overlong-utf8-in-notes", overlong_utf8_bytes),
            ("lone-surrogate-in-notes", surrogate_utf8_bytes),
            ("duplicate-session-log-ids", json.dumps(dup_logs_state).encode("utf-8")),
            ("whitespace-log-id", json.dumps(ws_id_state).encode("utf-8")),
            ("non-string-log-id", json.dumps(non_str_id_state).encode("utf-8")),
        ]

        for label, payload_bytes in hostile_cases:
            srv = harness.ServerProcess(host="127.0.0.1")
            try:
                srv.data_file.parent.mkdir(parents=True, exist_ok=True)
                srv.data_file.write_bytes(payload_bytes)
                srv.start()

                client = harness.ApiClient(srv.base_url)
                h_resp = client.health()
                self.assertEqual(h_resp.status, 200, f"{label}: /api/health failed")
                self.assertEqual(h_resp.json()["status"], "ok")

                st = client.state().json()
                self.assertEqual(st["schemaVersion"], 1, f"{label}: schemaVersion mismatch")
                self.assertEqual(st["sessionLogs"], [], f"{label}: sessionLogs not reset cleanly")
                self.assertEqual(st["restDays"]["fri"]["notes"], "", f"{label}: notes not reset cleanly")

                backups = [
                    p.name
                    for p in srv.data_file.parent.iterdir()
                    if p.name.startswith(f"{srv.data_file.name}.corrupt.")
                ]
                self.assertEqual(len(backups), 1, f"{label}: expected 1 .corrupt.* backup, got {backups}")
            finally:
                srv.stop()

    def test_t5_19_same_activity_concurrent_contention_and_duplicate_delete_race(self) -> None:
        """20-way mixed PATCH/POST/DELETE contention on mon/mon-3 + 10-way parallel duplicate DELETE race."""
        seeded_ids: list[str] = []
        for _ in range(5):
            r = self.api.log_session(
                {
                    "dayId": "mon",
                    "activityId": "mon-3",
                    "startedAt": "2026-12-30T09:00:00.000Z",
                    "endedAt": "2026-12-30T09:00:15.000Z",
                    "durationSeconds": 15,
                    "setsCompletedAtLog": 1,
                }
            )
            self.assertEqual(r.status, 201)
            seeded_ids.append(harness.get_log_id(r.json()["entry"]))

        def run_patch(i: int) -> int:
            return harness.ApiClient(self.base_url).patch_activity(
                "mon", "mon-3", {"completedSets": (i % 3) + 1}
            ).status

        def run_post(_i: int) -> int:
            return harness.ApiClient(self.base_url).log_session(
                {
                    "dayId": "mon",
                    "activityId": "mon-3",
                    "startedAt": "2026-12-30T09:10:00.000Z",
                    "endedAt": "2026-12-30T09:10:20.000Z",
                    "durationSeconds": 20,
                    "setsCompletedAtLog": 2,
                }
            ).status

        def run_delete(log_id: str) -> int:
            return harness.ApiClient(self.base_url).delete_session(log_id).status

        with ThreadPoolExecutor(max_workers=12) as pool:
            futures = (
                [pool.submit(run_patch, i) for i in range(8)]
                + [pool.submit(run_post, i) for i in range(7)]
                + [pool.submit(run_delete, lid) for lid in seeded_ids]
            )
            statuses = [f.result() for f in futures]

        self.assertEqual(len(statuses), 20)
        for st_code in statuses:
            self.assertIn(st_code, (200, 201))

        state = self.get_state_data()
        self.assertEqual(len(state["sessionLogs"]), 7)
        sum_logs = sum(l["durationSeconds"] for l in state["sessionLogs"])
        self.assertEqual(sum_logs, 140)
        self.assertEqual(state["activities"]["mon"]["mon-3"]["recordedSeconds"], 140)
        self.assertEqual(state["summary"]["totalRecordedSeconds"], 140)

        # 10 parallel DELETE requests against the exact same logId -> exact 1x200 + 9x404
        extra = self.api.log_session(
            {
                "dayId": "mon",
                "activityId": "mon-3",
                "startedAt": "2026-12-30T09:20:00.000Z",
                "endedAt": "2026-12-30T09:20:30.000Z",
                "durationSeconds": 30,
                "setsCompletedAtLog": 2,
            }
        )
        self.assertEqual(extra.status, 201)
        dup_id = harness.get_log_id(extra.json()["entry"])

        with ThreadPoolExecutor(max_workers=10) as pool:
            del_statuses = [f.result() for f in [pool.submit(run_delete, dup_id) for _ in range(10)]]

        self.assertEqual(del_statuses.count(200), 1, f"Expected exact 1x200, got {del_statuses}")
        self.assertEqual(del_statuses.count(404), 9, f"Expected exact 9x404, got {del_statuses}")

        post_del = self.get_state_data()
        self.assertEqual(len(post_del["sessionLogs"]), 7)
        self.assertEqual(post_del["activities"]["mon"]["mon-3"]["recordedSeconds"], 140)
        self.assertEqual(post_del["summary"]["totalRecordedSeconds"], 140)

    def test_t5_20_cross_device_week_reset_race_with_stale_mutations(self) -> None:
        """Concurrent full/day resets racing with stale session logs & activity patches preserve exact store invariants."""
        def call_reset_all() -> int:
            return harness.ApiClient(self.base_url).reset(scope="all").status

        def call_reset_mon() -> int:
            return harness.ApiClient(self.base_url).reset(scope="day", day_id="mon").status

        def call_log(day_id: str, act_id: str, dur: int) -> int:
            return harness.ApiClient(self.base_url).log_session(
                {
                    "dayId": day_id,
                    "activityId": act_id,
                    "startedAt": "2026-12-30T09:30:00.000Z",
                    "endedAt": f"2026-12-30T09:30:{dur:02d}.000Z",
                    "durationSeconds": dur,
                    "setsCompletedAtLog": 1,
                }
            ).status

        def call_patch(sets: int) -> int:
            return harness.ApiClient(self.base_url).patch_activity(
                "mon", "mon-3", {"completedSets": sets}
            ).status

        with ThreadPoolExecutor(max_workers=10) as pool:
            futures = [
                pool.submit(call_reset_all),
                pool.submit(call_log, "mon", "mon-3", 25),
                pool.submit(call_patch, 2),
                pool.submit(call_reset_mon),
                pool.submit(call_log, "tue", "tue-3", 35),
                pool.submit(call_log, "mon", "mon-3", 15),
                pool.submit(call_patch, 3),
                pool.submit(call_reset_all),
                pool.submit(call_log, "tue", "tue-3", 20),
            ]
            statuses = [f.result() for f in futures]

        for code in statuses:
            self.assertIn(code, (200, 201), f"Unexpected status during reset race: {statuses}")

        state = self.get_state_data()
        sum_logs = sum(l["durationSeconds"] for l in state["sessionLogs"])
        sum_act_recorded = sum(
            act["recordedSeconds"]
            for day_acts in state["activities"].values()
            for act in day_acts.values()
        )
        sum_act_sets = sum(
            act["completedSets"]
            for day_acts in state["activities"].values()
            for act in day_acts.values()
        )
        self.assertEqual(sum_logs, state["summary"]["totalRecordedSeconds"])
        self.assertEqual(sum_act_recorded, state["summary"]["totalRecordedSeconds"])
        self.assertEqual(sum_act_sets, state["summary"]["totalSetsLogged"])

    def test_t5_21_hostile_http_methods_encoded_params_chunked_64kb_and_patch_flag_invariants(self) -> None:
        """GAP-B4 + HTTP methods, encoded params, chunked >64KB 413, session log validation & PATCH flag invariants."""
        # 1. HEAD/OPTIONS/PUT method matrix
        for get_path in ("/api/plan", "/api/state", "/api/network-info"):
            h_res = self.api.head(get_path)
            self.assertEqual(h_res.status, 200, f"HEAD {get_path} failed")
            self.assertEqual(h_res.body, b"")

        head_reset = self.api.head("/api/reset")
        self.assertEqual(head_reset.status, 405)
        self.assertEqual(head_reset.header("allow"), "POST")
        self.assertEqual(head_reset.body, b"")

        opt_health = self.api.request("OPTIONS", "/api/health")
        self.assertEqual(opt_health.status, 405)
        self.assertEqual(opt_health.header("allow"), "GET, HEAD")

        put_act = self.api.request("PUT", "/api/activities/mon/mon-3", json_body={"completedSets": 1})
        self.assertEqual(put_act.status, 405)
        self.assertEqual(put_act.header("allow"), "PATCH")

        # 2. Duplicate query params & percent-encoded path params
        dup_qs = self.api.get("/api/state?a=1&a=2")
        self.assertEqual(dup_qs.status, 200)
        self.assert_api_json_headers(dup_qs)

        r_dotdot = self.api.patch("/api/activities/mon/%2e%2e", json_body={"completedSets": 1})
        self.assert_json_error_response(r_dotdot, 404, "encoded .. param")

        r_slash = self.api.patch("/api/activities/mon/mon%2f3", json_body={"completedSets": 1})
        self.assert_json_error_response(r_slash, 400, "encoded slash param")

        r_bad_pct = self.api.patch("/api/activities/mon/%E0%A4%A", json_body={"completedSets": 1})
        self.assert_json_error_response(r_bad_pct, 400, "malformed percent encoding")

        # 3. Chunked >64KB upload without Content-Length -> 413 PAYLOAD_TOO_LARGE
        parsed = urlparse(self.base_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 80
        chunk_body = b'{"notes":"' + (b"x" * 70_000) + b'"}'
        chunk_frame = f"{len(chunk_body):x}\r\n".encode("ascii") + chunk_body + b"\r\n0\r\n\r\n"

        for chunk_path in ("/api/sessions/log", "/api/reset"):
            raw_req = (
                f"POST {chunk_path} HTTP/1.1\r\n"
                f"Host: {host}:{port}\r\n"
                f"Content-Type: application/json\r\n"
                f"Transfer-Encoding: chunked\r\n"
                f"Connection: close\r\n\r\n"
            ).encode("ascii") + chunk_frame
            raw_resp = harness.raw_socket_request(host, port, raw_req)
            status_line = raw_resp.split(b"\r\n", 1)[0].decode("latin-1")
            self.assertIn("413", status_line, f"Expected 413 for chunked >64KB on {chunk_path}, got {status_line!r}")
            body_part = raw_resp.split(b"\r\n\r\n", 1)[1]
            self.assertIn(b"PAYLOAD_TOO_LARGE", body_part)

        # 4. POST /api/sessions/log rejects endedAt < startedAt and stringified numbers
        bad_range = self.api.log_session(
            {
                "dayId": "mon",
                "activityId": "mon-3",
                "startedAt": "2026-12-30T10:05:00.000Z",
                "endedAt": "2026-12-30T10:00:00.000Z",
                "durationSeconds": 60,
                "setsCompletedAtLog": 1,
            }
        )
        err_range = self.assert_json_error_response(bad_range, 400, "endedAt < startedAt")
        self.assertEqual(err_range["error"], "INVALID_TIME_RANGE")

        for bad_dur in ("NaN", "Infinity", "12.5"):
            bad_num = self.api.log_session(
                {
                    "dayId": "mon",
                    "activityId": "mon-3",
                    "startedAt": "2026-12-30T10:00:00.000Z",
                    "endedAt": "2026-12-30T10:01:00.000Z",
                    "durationSeconds": bad_dur,
                    "setsCompletedAtLog": 1,
                }
            )
            err_num = self.assert_json_error_response(bad_num, 400, f"stringified {bad_dur}")
            self.assertEqual(err_num["error"], "VALIDATION_ERROR")

        # 5. GAP-B4: PATCH /api/activities/mon/mon-3 flag invariants
        r_over = self.api.patch_activity("mon", "mon-3", {"completedSets": 4, "overSetConfirmed": True})
        self.assertEqual(r_over.status, 200)
        self.assertTrue(r_over.json()["activityState"]["overSetConfirmed"])

        r_raise = self.api.patch_activity("mon", "mon-3", {"targetSetsOverride": 5})
        self.assertEqual(r_raise.status, 200)
        self.assertFalse(r_raise.json()["activityState"]["overSetConfirmed"])

        r_contra = self.api.patch_activity("mon", "mon-3", {"completed": False, "completedEarly": True})
        self.assertEqual(r_contra.status, 200)
        self.assertFalse(r_contra.json()["activityState"]["completed"])
        self.assertFalse(r_contra.json()["activityState"]["completedEarly"])

        r_early = self.api.patch_activity(
            "mon", "mon-3", {"completedSets": 1, "completed": True, "completedEarly": True}
        )
        self.assertEqual(r_early.status, 200)
        self.assertTrue(r_early.json()["activityState"]["completedEarly"])

        r_finish = self.api.patch_activity("mon", "mon-3", {"completedSets": 5})
        self.assertEqual(r_finish.status, 200)
        self.assertTrue(r_finish.json()["activityState"]["completed"])
        self.assertFalse(r_finish.json()["activityState"]["completedEarly"])

        # 6. GAP-C2-B2: Unconditional completedEarly & overSetConfirmed invariants (incl. 3/3 race, optional fri-1, disk load)
        self.assertEqual(self.api.reset(scope="all").status, 200)
        self.assertEqual(self.api.patch_activity("mon", "mon-3", {"completedSets": 3}).status, 200)
        r_late_early = self.api.patch_activity("mon", "mon-3", {"completed": True, "completedEarly": True})
        self.assertEqual(r_late_early.status, 200)
        self.assertTrue(r_late_early.json()["activityState"]["completed"])
        self.assertFalse(r_late_early.json()["activityState"]["completedEarly"])

        self.assertEqual(self.api.reset(scope="all").status, 200)
        self.assertEqual(
            self.api.patch_activity(
                "mon", "mon-3", {"completedSets": 1, "completed": True, "completedEarly": True}
            ).status,
            200,
        )
        r_both = self.api.patch_activity("mon", "mon-3", {"completedSets": 3, "completedEarly": True})
        self.assertEqual(r_both.status, 200)
        self.assertFalse(r_both.json()["activityState"]["completedEarly"])

        # Optional activity fri-1 never persists completedEarly: True
        r_opt = self.api.patch_activity("fri", "fri-1", {"completed": True, "completedEarly": True})
        self.assertEqual(r_opt.status, 200)
        self.assertTrue(r_opt.json()["activityState"]["completed"])
        self.assertFalse(r_opt.json()["activityState"]["completedEarly"])

        # Non-over-set overSetConfirmed forced False (with or without completedSets)
        self.assertEqual(self.api.reset(scope="all").status, 200)
        r_non_over_0 = self.api.patch_activity("mon", "mon-3", {"overSetConfirmed": True})
        self.assertEqual(r_non_over_0.status, 200)
        self.assertFalse(r_non_over_0.json()["activityState"]["overSetConfirmed"])

        r_non_over_1 = self.api.patch_activity("mon", "mon-3", {"completedSets": 1, "overSetConfirmed": True})
        self.assertEqual(r_non_over_1.status, 200)
        self.assertFalse(r_non_over_1.json()["activityState"]["overSetConfirmed"])

        # maxSafeSets boundary & targetSetsOverride: None reset
        r_max = self.api.patch_activity(
            "mon", "mon-3", {"completedSets": 5, "targetSetsOverride": 6, "overSetConfirmed": True}
        )
        self.assertEqual(r_max.status, 200)
        self.assertTrue(r_max.json()["activityState"]["overSetConfirmed"])
        r_max_dec = self.api.patch_activity("mon", "mon-3", {"completedSets": 4})
        self.assertEqual(r_max_dec.status, 200)
        self.assertFalse(r_max_dec.json()["activityState"]["overSetConfirmed"])

        # Persisted disk load normalizes contradictory flags cleanly with 0 .corrupt.* backups
        dirty_disk = json.loads(json.dumps(self.get_state_data()))
        dirty_disk["activities"]["mon"]["mon-3"].update(
            {"completed": False, "completedEarly": True, "completedSets": 0, "overSetConfirmed": True}
        )
        dirty_disk["activities"]["fri"]["fri-1"].update(
            {"completed": True, "completedEarly": True, "completedSets": 0}
        )
        norm_srv = harness.ServerProcess(host="127.0.0.1")
        try:
            norm_srv.data_file.parent.mkdir(parents=True, exist_ok=True)
            norm_srv.data_file.write_text(json.dumps(dirty_disk), encoding="utf-8")
            norm_srv.start()
            norm_st = harness.ApiClient(norm_srv.base_url).state().json()
            self.assertFalse(norm_st["activities"]["mon"]["mon-3"]["completedEarly"])
            self.assertFalse(norm_st["activities"]["mon"]["mon-3"]["overSetConfirmed"])
            self.assertFalse(norm_st["activities"]["fri"]["fri-1"]["completedEarly"])
            norm_backups = [
                p.name
                for p in norm_srv.data_file.parent.iterdir()
                if p.name.startswith(f"{norm_srv.data_file.name}.corrupt.")
            ]
            self.assertEqual(norm_backups, [])
        finally:
            norm_srv.stop()

    def test_t5_22_cli_sigint_shutdown_start_sh_whitespace_paths_and_manifest_dir_fallback(self) -> None:
        """GAP-B1, GAP-B6, GAP-C2-B3: SIGINT exits 0 with flushed state; start.sh handles outer/internal-space paths & /manifest.json skips dir."""
        # Part 1: SIGINT graceful shutdown on node server/index.js
        srv1 = harness.ServerProcess(host="127.0.0.1", keep_tmp=True)
        self.addCleanup(shutil.rmtree, srv1.tmp_dir, True)
        try:
            srv1.start()
            c1 = harness.ApiClient(srv1.base_url)
            pref_r = c1.patch_preferences({"soundEnabled": False})
            self.assertEqual(pref_r.status, 200)

            assert srv1.proc is not None
            os.killpg(srv1.proc.pid, signal.SIGINT)
            rc = srv1.proc.wait(timeout=5.0)
            self.assertEqual(rc, 0, f"Expected exit 0 on SIGINT, got {rc}\nstderr={srv1.read_stderr()}")

            persisted = json.loads(srv1.data_file.read_text(encoding="utf-8"))
            self.assertFalse(persisted["preferences"]["soundEnabled"])
        finally:
            srv1.stop()

        # Part 2: start.sh from /tmp with whitespace-padded PUBLIC_DIR & DATA_FILE + manifest.webmanifest directory
        work_dir = Path(tempfile.mkdtemp(prefix="stride50_t5_cli_"))
        self.addCleanup(shutil.rmtree, work_dir, True)

        pub_dir = work_dir / "custom-public"
        (pub_dir / "manifest.webmanifest").mkdir(parents=True)
        (pub_dir / "manifest.json").write_text('{"name":"FallbackManifest"}', encoding="utf-8")
        trimmed_data_file = work_dir / "state-out" / "user-state.json"

        srv2 = harness.ServerProcess(
            host="127.0.0.1",
            command=[str(harness.REPO_ROOT / "start.sh")],
            cwd=Path("/tmp"),
            data_file=trimmed_data_file,
            extra_env={
                "DATA_FILE": f"  {trimmed_data_file}  ",
                "PUBLIC_DIR": f"  {pub_dir}\t ",
            },
        )
        try:
            srv2.start()
            c2 = harness.ApiClient(srv2.base_url)

            man_json = c2.get("/manifest.json")
            self.assertEqual(man_json.status, 200)
            self.assertEqual(man_json.header("content-type"), "application/manifest+json; charset=utf-8")
            self.assertEqual(man_json.text(), '{"name":"FallbackManifest"}')

            man_web = c2.get("/manifest.webmanifest")
            self.assertEqual(man_web.status, 404)

            p2 = c2.patch_preferences({"hapticsEnabled": False})
            self.assertEqual(p2.status, 200)
        finally:
            exit_code = srv2.stop()

        self.assertEqual(exit_code, 0)
        self.assertTrue(trimmed_data_file.exists(), "Trimmed DATA_FILE was not written by start.sh")
        saved2 = json.loads(trimmed_data_file.read_text(encoding="utf-8"))
        self.assertFalse(saved2["preferences"]["hapticsEnabled"])
        self.assertFalse(Path("/tmp/  ").exists(), "start.sh corrupted leading-space absolute path into /tmp/  ")

        # Part 3 (GAP-C2-B3): start.sh with internal spaces + outer whitespace in absolute & relative DATA_FILE / PUBLIC_DIR
        abs_space_pub = work_dir / "my abs pub dir"
        abs_space_pub.mkdir(parents=True)
        (abs_space_pub / "index.html").write_text("SPACE_ABS_E2E_INDEX", encoding="utf-8")
        abs_space_data = work_dir / "my abs data dir" / "my state.json"

        srv3 = harness.ServerProcess(
            host="127.0.0.1",
            command=[str(harness.REPO_ROOT / "start.sh")],
            cwd=Path("/tmp"),
            data_file=abs_space_data,
            extra_env={
                "DATA_FILE": f"  {abs_space_data}  ",
                "PUBLIC_DIR": f"  {abs_space_pub}\t ",
            },
        )
        try:
            srv3.start()
            c3 = harness.ApiClient(srv3.base_url)
            self.assertEqual(c3.get("/").text(), "SPACE_ABS_E2E_INDEX")
            self.assertEqual(c3.patch_preferences({"autoStartRest": False}).status, 200)
        finally:
            rc3 = srv3.stop()

        self.assertEqual(rc3, 0)
        self.assertTrue(abs_space_data.exists(), "Internal-space absolute DATA_FILE was not created")
        self.assertFalse(json.loads(abs_space_data.read_text(encoding="utf-8"))["preferences"]["autoStartRest"])

        rel_caller = work_dir / "rel caller space"
        rel_space_pub = rel_caller / "rel pub with space"
        rel_space_pub.mkdir(parents=True)
        (rel_space_pub / "index.html").write_text("SPACE_REL_E2E_INDEX", encoding="utf-8")
        rel_space_data = rel_caller / "rel dir with space" / "my state.json"

        srv4 = harness.ServerProcess(
            host="127.0.0.1",
            command=[str(harness.REPO_ROOT / "start.sh")],
            cwd=rel_caller,
            data_file=rel_space_data,
            extra_env={
                "DATA_FILE": "  rel dir with space/my state.json  ",
                "PUBLIC_DIR": "\trel pub with space  ",
            },
        )
        try:
            srv4.start()
            c4 = harness.ApiClient(srv4.base_url)
            self.assertEqual(c4.get("/").text(), "SPACE_REL_E2E_INDEX")
            self.assertEqual(c4.patch_preferences({"soundEnabled": False}).status, 200)
        finally:
            rc4 = srv4.stop()

        self.assertEqual(rc4, 0)
        self.assertTrue(rel_space_data.exists(), "Internal-space relative DATA_FILE was not created")
        self.assertFalse(json.loads(rel_space_data.read_text(encoding="utf-8"))["preferences"]["soundEnabled"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
