"""Tier 1 Opaque-Box E2E Tests: Isolated Feature Coverage (F1-F8, 48 Tests).

6 tests per feature across 8 unittest.TestCase classes:
- TestF1ServerLanQr (F1)
- TestF2RoutineCatalog (F2)
- TestF3LiveTimeRecording (F3)
- TestF4MovementVideos (F4)
- TestF5ScheduledRests (F5)
- TestF6SetWarnings (F6)
- TestF7RestDays (F7)
- TestF8UxSwapLibraryProgress (F8)
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
import re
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


def _has_terminal_qr_art(stdout_text: str) -> bool:
    """Detect multi-line terminal QR output from qrcode UTF-8 block or ANSI terminal modes."""
    qr_lines = 0
    for line in stdout_text.splitlines():
        has_utf8_blocks = any(ch in line for ch in ("█", "▀", "▄", "#", "▓", "▒", "░"))
        has_ansi_blocks = bool(re.search(r"\x1b\[(?:40|47|7|100|107)m", line))
        if has_utf8_blocks or has_ansi_blocks:
            qr_lines += 1
    return qr_lines >= 10


# ===========================================================================
# Feature F1: Local Mobile-Accessible Server & LAN/QR Access (6 Tests)
# ===========================================================================

class TestF1ServerLanQr(harness.E2ETestCase):
    """Tier 1 tests for Feature F1: Server CLI, LAN/QR, PWA manifest/icons, plain-HTTP guards."""

    def test_f1_01_cli_startup_banner_qr_and_health(self) -> None:
        srv = harness.ServerProcess(host="0.0.0.0", startup_timeout=5.0)
        try:
            srv.start()
            self.assertLessEqual(
                srv.startup_elapsed_seconds,
                3.0,
                f"Server took {srv.startup_elapsed_seconds:.2f}s (> 3.0s readiness SLA)",
            )
            client = harness.ApiClient(srv.base_url)
            resp = client.health()
            self.assertEqual(resp.status, 200)
            self.assert_api_json_headers(resp, "GET /api/health")
            data = resp.json()
            self.assertEqual(data.get("status"), "ok")
            self.assertEqual(data.get("version"), "1.0.0")
            self.assertEqual(data.get("videoCount"), 24)
            self.assertEqual(data.get("missingVideos"), 0)
            self.assertIsInstance(data.get("uptimeSeconds"), (int, float))
            self.assertGreaterEqual(data["uptimeSeconds"], 0)
            self.assertTrue(
                isinstance(data.get("timestamp"), str) and len(data["timestamp"]) >= 10,
                f"Expected ISO timestamp in /api/health, got {data!r}",
            )

            localhost_pat = rf"http://(?:localhost|127\.0\.0\.1):{srv.port}"
            ipv4_pat = rf"http://\d{{1,3}}(?:\.\d{{1,3}}){{3}}:{srv.port}"
            stdout = srv.read_stdout()
            banner_deadline = time.monotonic() + 2.5
            while time.monotonic() < banner_deadline:
                if (
                    re.search(localhost_pat, stdout)
                    and re.search(ipv4_pat, stdout)
                    and _has_terminal_qr_art(stdout)
                ):
                    break
                time.sleep(0.05)
                stdout = srv.read_stdout()

            self.assertRegex(
                stdout,
                localhost_pat,
                f"Startup stdout missing localhost URL on port {srv.port}:\n{stdout}",
            )
            self.assertRegex(
                stdout,
                ipv4_pat,
                f"Startup stdout missing IPv4 LAN URL on port {srv.port}:\n{stdout}",
            )
            self.assertTrue(
                _has_terminal_qr_art(stdout),
                f"Startup stdout missing multi-line terminal QR code art:\n{stdout}",
            )
        finally:
            rc = srv.stop(timeout=5.0)
        self.assertEqual(rc, 0, f"Expected clean SIGTERM exit code 0, got {rc}")

    def test_f1_02_network_info_and_public_host_override(self) -> None:
        resp = self.api.network_info()
        self.assertEqual(resp.status, 200)
        self.assert_api_json_headers(resp, "GET /api/network-info")
        info = resp.json()
        self.assertIsInstance(info.get("port"), int)
        self.assertIsInstance(info.get("host"), str)
        self.assertTrue(
            str(info.get("localhostUrl", "")).startswith(("http://localhost:", "http://127.0.0.1:")),
            f"Unexpected localhostUrl: {info!r}",
        )
        self.assertIsInstance(info.get("lanUrls"), list)
        self.assertRegex(
            str(info.get("primaryMobileUrl", "")),
            r"^http://[^/]+:\d+$",
            f"Unexpected primaryMobileUrl: {info!r}",
        )
        self.assertIsInstance(info.get("interfaces"), list)
        qr_svg = str(info.get("qrSvg", ""))
        self.assertIn("<svg", qr_svg.lower())
        self.assertIn("</svg>", qr_svg.lower())
        self.assertNotIn("<img", qr_svg.lower())
        self.assertNotIn("https://", qr_svg.lower())

        override_host = "192.168.50.77"
        with harness.ServerProcess(
            host="127.0.0.1", extra_env={"PUBLIC_HOST": override_host}
        ) as srv:
            ov_resp = harness.ApiClient(srv.base_url).network_info()
            self.assertEqual(ov_resp.status, 200)
            ov = ov_resp.json()
            expected_url = f"http://{override_host}:{srv.port}"
            self.assertEqual(ov.get("primaryMobileUrl"), expected_url)
            self.assertTrue(
                expected_url == ov.get("primaryMobileUrl") or expected_url in (ov.get("lanUrls") or []),
                f"Expected {expected_url} in primaryMobileUrl/lanUrls: {ov!r}",
            )
            ov_svg = str(ov.get("qrSvg", ""))
            self.assertIn("<svg", ov_svg.lower())
            self.assertIn("</svg>", ov_svg.lower())
            self.assertNotIn("https://", ov_svg.lower())
            self.assertNotEqual(ov_svg, qr_svg, "PUBLIC_HOST override QR SVG should differ from default")

    def test_f1_03_pwa_manifests_and_png_icons(self) -> None:
        for manifest_path in ("/manifest.webmanifest", "/manifest.json"):
            with self.subTest(manifest=manifest_path):
                resp = self.api.get(manifest_path)
                self.assertEqual(resp.status, 200, f"GET {manifest_path} failed: {resp.status}")
                ct = (resp.header("content-type") or "").lower()
                self.assertIn("application/manifest+json", ct)
                manifest = resp.json()
                self.assertTrue(manifest.get("name") or manifest.get("short_name"))
                self.assertIn(manifest.get("display"), {"standalone", "fullscreen", "minimal-ui"})
                self.assertTrue(manifest.get("start_url"))
                icons = manifest.get("icons") or []
                sizes = {str(ic.get("sizes", "")) for ic in icons if isinstance(ic, dict)}
                self.assertIn("192x192", sizes, f"Manifest missing 192x192 icon: {icons!r}")
                self.assertIn("512x512", sizes, f"Manifest missing 512x512 icon: {icons!r}")

        for icon_path, expected_dims in harness.PWA_ICON_SPECS.items():
            with self.subTest(icon=icon_path):
                resp = self.api.get(icon_path)
                self.assertEqual(resp.status, 200, f"GET {icon_path} failed: {resp.status}")
                ct = (resp.header("content-type") or "").lower()
                self.assertIn("image/png", ct)
                width, height, _, max_stddev = harness.inspect_png_bytes(resp.body)
                self.assertEqual((width, height), expected_dims)
                self.assertGreater(max_stddev, 1.0, f"Icon {icon_path} appears blank/flat")

    def test_f1_04_phone_qr_modal_ui_and_copy_action(self) -> None:
        info = self.api.network_info().json()
        expected_url = info["primaryMobileUrl"]

        page = self.open_mobile_page("webkit_iphone")
        page.get_by_test_id("btn-phone-qr").click()
        modal = page.get_by_test_id("modal-phone-qr")
        modal.wait_for(state="visible", timeout=8_000)

        url_text = page.get_by_test_id("lan-url-text").inner_text()
        self.assertIn(expected_url, url_text)

        svg = self.resolve_svg_element(page, "qr-code-svg")
        box = svg.bounding_box()
        self.assertIsNotNone(box)
        assert box is not None
        self.assertGreaterEqual(box["width"], 80.0)
        self.assertGreaterEqual(box["height"], 80.0)

        page.get_by_test_id("btn-copy-lan-url").click()
        time.sleep(0.2)
        self.assertEqual(self.page_errors, [])
        self.assertEqual(self.console_errors, [])

    def test_f1_05_plain_http_mobile_load_webkit_and_chromium(self) -> None:
        # Exercise a real non-loopback plain-HTTP LAN URL (window.isSecureContext === false)
        # when the host exposes a LAN IPv4 interface; otherwise verify with clipboard removed.
        lan_url: str | None = None
        lan_srv = harness.ServerProcess(host="0.0.0.0")
        self.addCleanup(lan_srv.stop)
        lan_srv.start()
        lan_info = harness.ApiClient(lan_srv.base_url).network_info().json()
        for candidate in [lan_info.get("primaryMobileUrl"), *(lan_info.get("lanUrls") or [])]:
            if isinstance(candidate, str) and candidate.startswith("http://"):
                if "127.0.0.1" not in candidate and "localhost" not in candidate:
                    lan_url = candidate
                    break

        target_url = lan_url or f"{self.base_url}/"
        init_script = (
            None
            if lan_url
            else "Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });"
        )

        for profile in ("webkit_iphone", "chromium_android"):
            with self.subTest(profile=profile, target_url=target_url):
                failed_responses: list[tuple[int, str]] = []
                ctx = harness.get_browser_pool().new_mobile_context(profile)
                self.addCleanup(ctx.close)
                if init_script:
                    ctx.add_init_script(init_script)
                page = ctx.new_page()
                page.on("pageerror", lambda exc: self.page_errors.append(str(exc)))
                page.on(
                    "console",
                    lambda msg: self.console_errors.append(msg.text) if msg.type == "error" else None,
                )
                page.on(
                    "response",
                    lambda r: failed_responses.append((r.status, r.url)) if r.status >= 400 else None,
                )

                page.goto(target_url, wait_until="load", timeout=15_000)
                page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)

                if lan_url:
                    is_secure = page.evaluate("() => window.isSecureContext")
                    self.assertFalse(
                        is_secure,
                        f"Expected non-secure plain-HTTP context on LAN URL {lan_url}",
                    )

                meta_viewport = page.evaluate(
                    "() => document.querySelector('meta[name=\"viewport\"]')?.getAttribute('content') || ''"
                )
                self.assertIn("width=device-width", meta_viewport)
                self.assertIn("viewport-fit=cover", meta_viewport)

                has_manifest = page.evaluate(
                    "() => !!document.querySelector('link[rel=\"manifest\"]')"
                )
                has_apple_icon = page.evaluate(
                    "() => !!document.querySelector('link[rel=\"apple-touch-icon\"]')"
                )
                self.assertTrue(has_manifest, "Missing <link rel='manifest'> in <head>")
                self.assertTrue(has_apple_icon, "Missing <link rel='apple-touch-icon'> in <head>")

                # Verify copy action succeeds on plain HTTP without navigator.clipboard
                page.get_by_test_id("btn-phone-qr").click()
                page.get_by_test_id("modal-phone-qr").wait_for(state="visible", timeout=8_000)
                page.get_by_test_id("btn-copy-lan-url").click()
                time.sleep(0.2)
                self.assertEqual(failed_responses, [], f"HTTP >=400 responses on load: {failed_responses}")

    def test_f1_06_service_worker_and_core_assets_served(self) -> None:
        checks = [
            ("/", "text/html"),
            ("/sw.js", "javascript"),
            ("/css/tokens.css", "text/css"),
            ("/css/app.css", "text/css"),
            ("/js/main.js", "javascript"),
        ]
        for path, expected_ct in checks:
            with self.subTest(asset=path):
                resp = self.api.get(path)
                self.assertEqual(resp.status, 200, f"GET {path} returned {resp.status}")
                ct = (resp.header("content-type") or "").lower()
                self.assertIn(expected_ct, ct, f"Unexpected Content-Type for {path}: {ct!r}")
                self.assertGreater(len(resp.body), 20, f"Empty/tiny body for {path}")
                if path == "/sw.js":
                    sw_text = resp.text().lower()
                    self.assertTrue(
                        "fetch" in sw_text and "cache" in sw_text,
                        "Expected /sw.js to implement fetch/cache handling",
                    )


# ===========================================================================
# Feature F2: 7-Day Masters Female Runner Routine (6 Tests)
# ===========================================================================

class TestF2RoutineCatalog(harness.E2ETestCase):
    """Tier 1 tests for Feature F2: Athlete profile, 7-day polarized plan, 24 movements, UI."""

    def test_f2_01_athlete_profile_masters_female_runner(self) -> None:
        plan = self.get_plan_data()
        profile = plan["profile"]
        self.assertEqual(profile.get("sex"), "female")
        goals = profile.get("goalDistances") or []
        self.assertIn("Half Marathon", goals)
        self.assertIn("Marathon", goals)
        pillars = profile.get("weeklyPillars") or []
        self.assertEqual(len(pillars), 6)
        for p in pillars:
            self.assertTrue(isinstance(p, str) and len(p.strip()) > 0)
        notes = profile.get("coachNotes") or []
        self.assertIsInstance(notes, list)
        self.assertGreaterEqual(len(notes), 1)
        for n in notes:
            self.assertTrue(isinstance(n, str) and len(n.strip()) > 0)

    def test_f2_02_seven_day_polarized_structure_and_spacing(self) -> None:
        plan = self.get_plan_data()
        days = plan["days"]
        self.assertEqual(len(days), 7)
        self.assertEqual([d["id"] for d in days], list(harness.EXPECTED_DAY_IDS))
        self.assertEqual([d["dayIndex"] for d in days], [0, 1, 2, 3, 4, 5, 6])

        by_id = {d["id"]: d for d in days}
        for day_id, expected_cat in harness.EXPECTED_DAY_PRIMARY_CATEGORIES.items():
            self.assertEqual(by_id[day_id].get("primaryCategory"), expected_cat)

        strength_indices = [d["dayIndex"] for d in days if d.get("primaryCategory") == "strength"]
        self.assertEqual(strength_indices, [0, 3])
        self.assertGreaterEqual(strength_indices[1] - strength_indices[0], 2)
        self.assertGreaterEqual(by_id["sat"]["dayIndex"] - by_id["thu"]["dayIndex"], 2)

        self.assertTrue(by_id["fri"]["isRestDay"])
        self.assertEqual(len(by_id["fri"]["restDayConfig"]["checklistItems"]), 5)
        self.assertFalse(by_id["sun"]["isRestDay"])
        self.assertTrue(by_id["sun"].get("isRecoveryDay"))

        balance_days = {
            d["id"]
            for d in days
            if any(a.get("category") == "balance" for a in d.get("activities", []))
        }
        self.assertGreaterEqual(
            len(balance_days),
            3,
            f"Expected balance touchpoints across >= 3 days, found {balance_days}",
        )

    def test_f2_03_24_movements_and_36_activities_slug_bijection(self) -> None:
        plan = self.get_plan_data()
        library = plan["exerciseLibrary"]
        days = plan["days"]

        self.assertEqual(len(library), 24)
        lib_slugs = {m["slug"] for m in library}
        self.assertEqual(lib_slugs, set(harness.EXPECTED_SLUGS))

        actual_counts = {d["id"]: len(d["activities"]) for d in days}
        self.assertEqual(actual_counts, harness.EXPECTED_DAY_ACTIVITY_COUNTS)
        all_activities = [a for d in days for a in d["activities"]]
        self.assertEqual(len(all_activities), 36)

        used_slugs = {a["slug"] for a in all_activities}
        self.assertEqual(used_slugs, lib_slugs, "Weekly activities and 24-movement catalog must be 1:1")

        for m in library:
            slug = m["slug"]
            self.assertEqual(m.get("category"), harness.EXPECTED_MOVEMENT_CATEGORIES[slug])
            self.assertTrue(isinstance(m.get("title"), str) and m["title"].strip())
            self.assertTrue(isinstance(m.get("targetMuscles"), str) and m["targetMuscles"].strip())
            self.assertTrue(isinstance(m.get("equipment"), str) and m["equipment"].strip())
            self.assertIsInstance(m.get("formCues"), list)
            self.assertGreaterEqual(len(m["formCues"]), 3)
            self.assertTrue(isinstance(m.get("jointFriendlyMod"), str) and m["jointFriendlyMod"].strip())
            self.assertTrue(isinstance(m.get("progression"), str) and m["progression"].strip())
            self.assertEqual(m.get("videoUrl"), f"/videos/{slug}.mp4")
            self.assertEqual(m.get("posterUrl"), f"/videos/posters/{slug}.png")
            self.assertGreaterEqual(m.get("loopSeconds", 0), 4.0)
            self.assertLessEqual(m.get("loopSeconds", 99), 6.0)

    def test_f2_04_every_activity_conforms_to_required_schema(self) -> None:
        plan = self.get_plan_data()
        by_id: dict[str, dict] = {}
        for day in plan["days"]:
            for act in day["activities"]:
                by_id[act["id"]] = act
                for str_field in (
                    "id",
                    "slug",
                    "title",
                    "category",
                    "repsOrDuration",
                    "runnerRationale",
                    "safetyNotes",
                    "jointFriendlyMod",
                    "progression",
                    "videoUrl",
                    "posterUrl",
                ):
                    val = act.get(str_field)
                    self.assertTrue(
                        isinstance(val, str) and len(val.strip()) > 0,
                        f"Activity {act.get('id')} invalid {str_field}: {val!r}",
                    )
                rpe_target = act.get("rpeTarget")
                self.assertTrue(
                    (isinstance(rpe_target, str) and len(rpe_target.strip()) > 0)
                    or (
                        isinstance(rpe_target, (int, float))
                        and not isinstance(rpe_target, bool)
                        and rpe_target > 0
                    ),
                    f"Activity {act.get('id')} invalid rpeTarget: {rpe_target!r}",
                )
                self.assertIn(act.get("setType"), ("sets", "continuous"))
                self.assertIsInstance(act.get("order"), int)
                self.assertIsInstance(act.get("targetSets"), int)
                self.assertGreaterEqual(act["targetSets"], 1)
                warn_at = act.get("warnAtSet")
                if act["targetSets"] >= 2:
                    self.assertTrue(
                        isinstance(warn_at, int) and not isinstance(warn_at, bool) and warn_at >= 0,
                        f"Activity {act.get('id')} invalid warnAtSet for targetSets>=2: {warn_at!r}",
                    )
                else:
                    self.assertTrue(
                        warn_at is None
                        or (isinstance(warn_at, int) and not isinstance(warn_at, bool) and warn_at >= 0),
                        f"Activity {act.get('id')} invalid warnAtSet for targetSets==1: {warn_at!r}",
                    )
                self.assertIsInstance(act.get("maxSafeSets"), int)
                self.assertGreaterEqual(act["maxSafeSets"], act["targetSets"])
                self.assertIsInstance(act.get("restSeconds"), int)
                self.assertGreaterEqual(act["restSeconds"], 0)
                self.assertIsInstance(act.get("postActivityRestSeconds"), int)
                self.assertGreaterEqual(act["postActivityRestSeconds"], 0)
                self.assertIsInstance(act.get("estimatedSeconds"), int)
                self.assertGreater(act["estimatedSeconds"], 0)
                self.assertIsInstance(act.get("formCues"), list)
                self.assertGreaterEqual(len(act["formCues"]), 1)
                self.assertIsInstance(act.get("optional"), bool)

        # Contract 1 pinned anchors
        mon3 = by_id["mon-3"]
        self.assertEqual(mon3["slug"], "goblet-squat")
        self.assertEqual(mon3["targetSets"], 3)
        self.assertEqual(mon3["maxSafeSets"], 4)
        self.assertEqual(mon3["restSeconds"], 90)
        self.assertFalse(mon3["optional"])

        tue3 = by_id["tue-3"]
        self.assertEqual(tue3["slug"], "easy-base-run")
        self.assertEqual(tue3["targetSets"], 1)
        self.assertEqual(tue3["maxSafeSets"], 1)
        self.assertEqual(tue3["restSeconds"], 0)

        sat3 = by_id["sat-3"]
        self.assertEqual(sat3["slug"], "long-run-endurance")
        self.assertEqual(sat3["targetSets"], 4)
        self.assertEqual(sat3["maxSafeSets"], 5)
        self.assertEqual(sat3["restSeconds"], 60)

        fri1 = by_id["fri-1"]
        self.assertEqual(fri1["slug"], "legs-up-wall")
        self.assertTrue(fri1["optional"])
        self.assertEqual(fri1["targetSets"], 1)
        self.assertEqual(fri1["maxSafeSets"], 2)
        self.assertEqual(fri1["restSeconds"], 0)

    def test_f2_05_today_ui_renders_7_day_tabs_cards_categories_and_rationale(self) -> None:
        mon3_plan = self.get_activity_plan("mon", "mon-3")
        page = self.open_mobile_page("webkit_iphone")
        for day_id in harness.EXPECTED_DAY_IDS:
            page.get_by_test_id(f"day-tab-{day_id}").wait_for(state="visible", timeout=8_000)

        self.select_day(page, "mon")
        for idx in range(1, 8):
            page.get_by_test_id(f"activity-card-mon-{idx}").wait_for(state="visible", timeout=8_000)

        cat_el = self.ensure_activity_visible(page, "mon-3", "activity-category-mon-3")
        self.assertTrue(len(cat_el.inner_text().strip()) > 0)
        rat_el = self.ensure_activity_visible(page, "mon-3", "activity-rationale-mon-3")
        rat_text = rat_el.inner_text().strip()
        self.assertTrue(len(rat_text) > 0)
        # Verify rationale reflects plan text (prefix or substring match)
        plan_rationale = mon3_plan["runnerRationale"].strip()
        self.assertTrue(
            plan_rationale[:24].lower() in rat_text.lower() or rat_text[:24].lower() in plan_rationale.lower(),
            f"UI rationale {rat_text!r} did not match plan rationale {plan_rationale!r}",
        )

        self.select_day(page, "sat")
        for idx in range(1, 5):
            page.get_by_test_id(f"activity-card-sat-{idx}").wait_for(state="visible", timeout=8_000)
        sat_rat = self.ensure_activity_visible(page, "sat-3", "activity-rationale-sat-3").inner_text().strip()
        self.assertTrue(len(sat_rat) > 0)

    def test_f2_06_week_plan_ui_displays_all_seven_days(self) -> None:
        plan = self.get_plan_data()
        page = self.open_mobile_page("chromium_android")
        page.get_by_test_id("nav-plan").click()
        page.get_by_test_id("btn-swap-days-mode").wait_for(state="visible", timeout=8_000)
        body_text = page.locator("body").inner_text().lower()
        for day in plan["days"]:
            title = day["title"].strip().lower()
            # Match full title or main prefix before colon
            title_head = title.split(":")[0].strip()
            self.assertTrue(
                title in body_text or title_head in body_text,
                f"Week Plan UI missing day {day['id']} title {day['title']!r}",
            )


# ===========================================================================
# Feature F3: Live Time Recording (6 Tests)
# ===========================================================================

class TestF3LiveTimeRecording(harness.E2ETestCase):
    """Tier 1 tests for Feature F3: Wall-clock live timer, single-active, mini-bar, logs, reload."""

    def test_f3_01_start_pause_resume_stop_save_persists_across_reload(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        time.sleep(1.3)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-pause-mon-3").click()

        t_paused = self.get_timer_seconds(page, "mon-3")
        self.assertGreaterEqual(t_paused, 1)
        time.sleep(0.9)
        t_paused_2 = self.get_timer_seconds(page, "mon-3")
        self.assertEqual(t_paused_2, t_paused, "Elapsed timer must stay frozen while paused")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-resume-mon-3").click()
        time.sleep(1.1)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()

        state = self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 1,
            description="session log persisted after Stop & Save",
        )
        entry = state["sessionLogs"][0]
        self.assertEqual(entry["dayId"], "mon")
        self.assertEqual(entry["activityId"], "mon-3")
        self.assertGreaterEqual(entry["durationSeconds"], 2)
        self.assertGreaterEqual(state["summary"]["totalRecordedSeconds"], 2)

        self.ensure_activity_visible(page, "mon-3", "activity-recorded-total-mon-3")
        self.wait_for_testid_text_regex(page, "activity-recorded-total-mon-3", r"[1-9]")

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "activity-recorded-total-mon-3")
        self.wait_for_testid_text_regex(page, "activity-recorded-total-mon-3", r"[1-9]")

    def test_f3_02_reset_timer_discards_unsaved_time_without_logging(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 1)
        self.ensure_activity_visible(page, "mon-3", "btn-timer-reset-mon-3").click()

        time.sleep(0.25)
        self.assertEqual(self.get_timer_seconds(page, "mon-3"), 0)
        state = self.get_state_data()
        self.assertEqual(len(state["sessionLogs"]), 0)
        self.assertEqual(state["summary"]["totalRecordedSeconds"], 0)

    def test_f3_03_single_active_timer_invariant_auto_pauses_previous(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 1)
        self.ensure_activity_visible(page, "mon-4", "btn-timer-start-mon-4").click()

        mon3_t1 = self.get_timer_seconds(page, "mon-3")
        mon4_t1 = self.get_timer_seconds(page, "mon-4")
        time.sleep(1.3)
        mon3_t2 = self.get_timer_seconds(page, "mon-3")
        mon4_t2 = self.get_timer_seconds(page, "mon-4")

        self.assertGreaterEqual(mon3_t1, 1)
        self.assertEqual(mon3_t2, mon3_t1, "Starting mon-4 must auto-pause mon-3 and preserve elapsed")
        self.assertGreater(mon4_t2, mon4_t1, "mon-4 must actively tick after starting")
        self.assertNotEqual(self.get_timer_status(page, "mon-3"), "RUNNING")
        self.assertEqual(self.get_timer_status(page, "mon-4"), "RUNNING")

    def test_f3_04_floating_mini_active_timer_visible_across_tabs(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 1)

        page.get_by_test_id("nav-plan").click()
        mini = page.get_by_test_id("mini-active-timer")
        mini.wait_for(state="visible", timeout=8_000)
        t_plan = harness.parse_timer_seconds(mini.inner_text())

        time.sleep(1.3)
        page.get_by_test_id("nav-library").click()
        mini.wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("nav-history").click()
        mini.wait_for(state="visible", timeout=8_000)
        t_hist = harness.parse_timer_seconds(mini.inner_text())
        self.assertGreater(t_hist, t_plan, "Floating mini-active-timer must continue ticking across tabs")

    def test_f3_05_session_log_post_history_ui_and_delete(self) -> None:
        payload = {
            "dayId": "mon",
            "activityId": "mon-3",
            "startedAt": _iso_utc_offset(-185),
            "endedAt": _iso_utc_offset(0),
            "durationSeconds": 185,
            "setsCompletedAtLog": 3,
            "rpe": 7,
            "notes": "Steady tempo squats",
        }
        post_resp = self.api.log_session(payload)
        self.assertEqual(post_resp.status, 201, f"POST /api/sessions/log failed: {post_resp.text()[:200]}")
        self.assert_api_json_headers(post_resp, "POST /api/sessions/log")
        created = post_resp.json()
        entry = created["entry"]
        log_id = harness.get_log_id(entry)
        self.assertEqual(entry["durationSeconds"], 185)
        self.assertEqual(created["summary"]["totalRecordedSeconds"], 185)

        page = self.open_mobile_page("webkit_iphone")
        page.get_by_test_id("nav-history").click()
        entries = page.get_by_test_id("history-log-entry")
        entries.first.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("history-log-list").wait_for(state="visible", timeout=8_000)
        self.assertGreaterEqual(entries.count(), 1)
        entry_text = entries.first.inner_text().lower()
        self.assertIn("goblet", entry_text)

        del_resp = self.api.delete_session(log_id)
        self.assertEqual(del_resp.status, 200)
        del_body = del_resp.json()
        self.assertEqual(del_body["deletedId"], log_id)
        self.assertEqual(del_body["summary"]["totalRecordedSeconds"], 0)

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("weekly-progress-summary").wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("history-log-list").wait_for(state="attached", timeout=8_000)
        self.assertEqual(page.get_by_test_id("history-log-entry").count(), 0)

    def test_f3_06_active_timer_hydrates_after_reload(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-start-mon-3").click()
        self.wait_for_timer_at_least(page, "mon-3", 1)

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "mon")
        time.sleep(0.5)

        recovered = self.get_timer_seconds(page, "mon-3")
        self.assertGreaterEqual(recovered, 1, "Active timer lost elapsed time after reload")

        self.ensure_activity_visible(page, "mon-3", "btn-timer-stop-save-mon-3").click()
        state = self.wait_for_api_condition(
            lambda st: len(st.get("sessionLogs") or []) == 1,
            description="hydrated timer saved session log",
        )
        self.assertGreaterEqual(state["sessionLogs"][0]["durationSeconds"], 1)


# ===========================================================================
# Feature F4: Genuine Local Movement Technique Videos (6 Tests)
# ===========================================================================

class TestF4MovementVideos(harness.E2ETestCase):
    """Tier 1 tests for Feature F4: 24 MP4s & posters, RFC 9110 Range, WebKit/Chromium inline video."""

    def test_f4_01_all_24_mp4s_and_posters_return_200_with_valid_headers(self) -> None:
        for slug in harness.EXPECTED_SLUGS:
            with self.subTest(slug=slug):
                v_resp = self.api.get(f"/videos/{slug}.mp4")
                self.assertEqual(v_resp.status, 200, f"GET /videos/{slug}.mp4 -> {v_resp.status}")
                self.assertTrue(
                    (v_resp.header("content-type") or "").lower().startswith("video/mp4"),
                    f"Wrong Content-Type for {slug}.mp4: {v_resp.header('content-type')!r}",
                )
                self.assertEqual((v_resp.header("accept-ranges") or "").lower(), "bytes")
                self.assertGreater(len(v_resp.body), 5000, f"Suspiciously small MP4 for {slug}")
                self.assertEqual(v_resp.body[4:8], b"ftyp", f"Missing ISO BMFF ftyp box for {slug}")

                p_resp = self.api.get(f"/videos/posters/{slug}.png")
                self.assertEqual(p_resp.status, 200, f"GET /videos/posters/{slug}.png -> {p_resp.status}")
                self.assertTrue(
                    (p_resp.header("content-type") or "").lower().startswith("image/png"),
                    f"Wrong Content-Type for {slug}.png: {p_resp.header('content-type')!r}",
                )
                w, h, _, _ = harness.inspect_png_bytes(p_resp.body)
                self.assertEqual((w, h), (640, 480))

    def test_f4_02_rfc9110_range_206_and_head_exact_slices(self) -> None:
        path = "/videos/goblet-squat.mp4"
        full = self.api.get(path)
        self.assertEqual(full.status, 200)
        full_bytes = full.body
        n = len(full_bytes)
        self.assertGreater(n, 2048)

        head = self.api.head(path)
        self.assertEqual(head.status, 200)
        self.assertEqual(len(head.body), 0)
        self.assertEqual((head.header("accept-ranges") or "").lower(), "bytes")
        self.assertEqual(int(head.header("content-length") or "-1"), n)
        self.assertTrue((head.header("content-type") or "").lower().startswith("video/mp4"))

        r1 = self.api.get(path, headers={"Range": "bytes=0-1023"})
        self.assertEqual(r1.status, 206)
        self.assertEqual(r1.header("content-range"), f"bytes 0-1023/{n}")
        self.assertEqual(r1.body, full_bytes[0:1024])

        r2 = self.api.get(path, headers={"Range": "bytes=1024-"})
        self.assertEqual(r2.status, 206)
        self.assertEqual(r2.header("content-range"), f"bytes 1024-{n - 1}/{n}")
        self.assertEqual(r2.body, full_bytes[1024:])

        r3 = self.api.get(path, headers={"Range": "bytes=-512"})
        self.assertEqual(r3.status, 206)
        self.assertEqual(r3.header("content-range"), f"bytes {n - 512}-{n - 1}/{n}")
        self.assertEqual(r3.body, full_bytes[-512:])

    def test_f4_03_inline_video_metadata_webkit_iphone(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "video-player-mon-3")
        video = self.resolve_video_element(page, "video-player-mon-3")
        meta = self.wait_for_video_metadata(video)
        self.assertTrue(meta["playsInline"], "WebKit video must have playsinline attribute")
        self.assertTrue(meta["controls"], "Video must have controls attribute")
        self.assertIn("/videos/posters/goblet-squat.png", meta["poster"])
        self.assertEqual((meta["videoWidth"], meta["videoHeight"]), (640, 480))
        self.assertGreaterEqual(meta["duration"], 3.9)
        self.assertLessEqual(meta["duration"], 6.2)

    def test_f4_04_inline_video_metadata_chromium_android(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "thu")
        self.ensure_activity_visible(page, "thu-3", "video-player-thu-3")
        video = self.resolve_video_element(page, "video-player-thu-3")
        meta = self.wait_for_video_metadata(video)
        self.assertTrue(meta["playsInline"], "Chromium video must have playsinline attribute")
        self.assertTrue(meta["controls"], "Video must have controls attribute")
        self.assertIn("/videos/posters/reverse-lunge-knee-drive.png", meta["poster"])
        self.assertEqual((meta["videoWidth"], meta["videoHeight"]), (640, 480))
        self.assertGreaterEqual(meta["duration"], 3.9)
        self.assertLessEqual(meta["duration"], 6.2)

    def test_f4_05_video_loop_toggle_and_playback_speed_buttons(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "video-player-mon-3")
        video = self.resolve_video_element(page, "video-player-mon-3")
        self.wait_for_video_metadata(video)

        loop0 = bool(video.evaluate("v => !!v.loop"))
        page.get_by_test_id("btn-video-loop-mon-3").click()
        loop1 = bool(video.evaluate("v => !!v.loop"))
        self.assertEqual(loop1, not loop0, "btn-video-loop must flip HTMLVideoElement.loop")
        page.get_by_test_id("btn-video-loop-mon-3").click()
        loop2 = bool(video.evaluate("v => !!v.loop"))
        self.assertEqual(loop2, loop0, "Second loop toggle must restore HTMLVideoElement.loop")

        for suffix, expected_rate in (("0.5", 0.5), ("0.75", 0.75), ("1", 1.0)):
            page.get_by_test_id(f"btn-video-speed-{suffix}-mon-3").click()
            actual_rate = float(video.evaluate("v => v.playbackRate"))
            self.assertAlmostEqual(
                actual_rate,
                expected_rate,
                places=2,
                msg=f"Speed button {suffix} failed to set playbackRate={expected_rate}",
            )

    def test_f4_06_form_cues_and_all_24_library_cards(self) -> None:
        mon3 = self.get_activity_plan("mon", "mon-3")
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        cues_el = self.ensure_activity_visible(page, "mon-3", "video-form-cues-mon-3")
        cues_text = cues_el.inner_text().strip().lower()
        self.assertTrue(len(cues_text) > 0)
        matched = any(cue[:16].lower() in cues_text for cue in mon3["formCues"] if len(cue) >= 8)
        self.assertTrue(matched, f"Form cues UI {cues_text!r} did not match plan cues {mon3['formCues']!r}")

        page.get_by_test_id("nav-library").click()
        page.get_by_test_id("library-filter-all").wait_for(state="visible", timeout=8_000)
        for slug in harness.EXPECTED_SLUGS:
            card = page.get_by_test_id(f"library-exercise-card-{slug}")
            self.assertEqual(card.count(), 1, f"Missing library card for {slug}")


# ===========================================================================
# Feature F5: Scheduled-In Rests (6 Tests)
# ===========================================================================

class TestF5ScheduledRests(harness.E2ETestCase):
    """Tier 1 tests for Feature F5: Auto inter-set rest, SVG ring, pause/resume, +/-15s, skip, mute."""

    def test_f5_01_completing_set1_auto_opens_rest_panel(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        page.get_by_test_id("rest-timer-panel").wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("rest-timer-progress-ring").wait_for(state="visible", timeout=5_000)
        next_label = page.get_by_test_id("rest-timer-next-label")
        next_label.wait_for(state="visible", timeout=5_000)
        self.assertTrue(len(next_label.inner_text().strip()) > 0)

        t0 = self.get_rest_seconds(page)
        self.assertGreaterEqual(t0, 85)
        self.assertLessEqual(t0, 90)
        time.sleep(1.3)
        t1 = self.get_rest_seconds(page)
        self.assertLess(t1, t0, "Rest countdown must tick downward")

    def test_f5_02_rest_pause_and_resume_control_countdown(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        page.get_by_test_id("rest-timer-panel").wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("btn-rest-pause").click()
        t_paused = self.get_rest_seconds(page)
        time.sleep(1.3)
        t_paused_2 = self.get_rest_seconds(page)
        self.assertEqual(t_paused_2, t_paused, "Paused rest timer must remain frozen")

        page.get_by_test_id("btn-rest-resume").click()
        time.sleep(1.3)
        t_resumed = self.get_rest_seconds(page)
        self.assertLess(t_resumed, t_paused, "Resumed rest timer must continue counting down")

    def test_f5_03_rest_plus_15_and_minus_15_adjust_accurately(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        page.get_by_test_id("rest-timer-panel").wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-rest-pause").click()

        t0 = self.get_rest_seconds(page)
        page.get_by_test_id("btn-rest-plus-15").click()
        time.sleep(0.15)
        t_plus = self.get_rest_seconds(page)
        self.assertLessEqual(abs(t_plus - (t0 + 15)), 1, f"+15s expected ~{t0 + 15}, got {t_plus}")

        page.get_by_test_id("btn-rest-minus-15").click()
        time.sleep(0.1)
        page.get_by_test_id("btn-rest-minus-15").click()
        time.sleep(0.15)
        t_minus = self.get_rest_seconds(page)
        self.assertLessEqual(abs(t_minus - (t0 - 15)), 1, f"Two -15s expected ~{t0 - 15}, got {t_minus}")

    def test_f5_04_rest_skip_dismisses_panel_cleanly(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")

        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        panel = page.get_by_test_id("rest-timer-panel")
        panel.wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("btn-rest-skip").click()
        panel.wait_for(state="hidden", timeout=2_000)

    def test_f5_05_mute_toggle_and_preferences_persist(self) -> None:
        pref_resp = self.api.patch_preferences(
            {
                "soundEnabled": False,
                "hapticsEnabled": False,
                "autoStartRest": True,
                "defaultPlaybackRate": 0.75,
            }
        )
        self.assertEqual(pref_resp.status, 200)
        prefs = pref_resp.json()["preferences"]
        self.assertFalse(prefs["soundEnabled"])
        self.assertFalse(prefs["hapticsEnabled"])
        self.assertTrue(prefs["autoStartRest"])
        self.assertAlmostEqual(prefs["defaultPlaybackRate"], 0.75)

        page = self.open_mobile_page("webkit_iphone")
        page.get_by_test_id("btn-sound-toggle").click()
        self.wait_for_api_condition(
            lambda st: st["preferences"].get("soundEnabled") is True,
            description="btn-sound-toggle enabling soundEnabled on server",
        )

        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        page.get_by_test_id("rest-timer-panel").wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-rest-mute-toggle").click()
        self.wait_for_api_condition(
            lambda st: st["preferences"].get("soundEnabled") is False,
            description="btn-rest-mute-toggle muting soundEnabled on server",
        )

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        state = self.get_state_data()
        self.assertFalse(state["preferences"]["soundEnabled"])

    def test_f5_06_rest_seconds_override_controls_countdown_duration(self) -> None:
        resp = self.api.patch_activity("mon", "mon-3", {"restSecondsOverride": 30})
        self.assertEqual(resp.status, 200)

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        page.get_by_test_id("rest-timer-panel").wait_for(state="visible", timeout=8_000)
        secs = self.get_rest_seconds(page)
        self.assertGreaterEqual(secs, 26)
        self.assertLessEqual(secs, 30)


# ===========================================================================
# Feature F6: Multi-Level Warning Engine on Number of Sets (6 Tests)
# ===========================================================================

class TestF6SetWarnings(harness.E2ETestCase):
    """Tier 1 tests for Feature F6: Final-set, target-reached, over-set, max-safe, incomplete modals."""

    def _disable_auto_rest(self) -> None:
        resp = self.api.patch_preferences({"autoStartRest": False})
        self.assertEqual(resp.status, 200)

    def test_f6_01_final_set_amber_warning_ui_and_api(self) -> None:
        api_resp = self.api.patch_activity("mon", "mon-3", {"completedSets": 2})
        self.assertEqual(api_resp.status, 200)
        warnings = api_resp.json()["warnings"]
        final_warns = [w for w in warnings if w.get("code") == "FINAL_SET"]
        self.assertEqual(len(final_warns), 1, f"Expected FINAL_SET warning, got {warnings!r}")
        self.assertEqual(final_warns[0].get("severity"), "caution")

        self.assertEqual(self.api.reset("all").status, 200)
        self._disable_auto_rest()

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")
        btn = self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3")
        btn.click()
        self.dismiss_rest_if_visible(page, wait_ms=250)
        btn.click()
        self.dismiss_rest_if_visible(page, wait_ms=250)

        self.wait_for_set_counter(page, "mon-3", 2, 3)
        banner = page.get_by_test_id("banner-final-set-mon-3")
        banner.wait_for(state="visible", timeout=8_000)
        self.assert_has_alert_role(banner, "banner-final-set-mon-3")

    def test_f6_02_target_reached_emerald_cue_ui_and_api(self) -> None:
        api_resp = self.api.patch_activity("mon", "mon-3", {"completedSets": 3})
        self.assertEqual(api_resp.status, 200)
        warnings = api_resp.json()["warnings"]
        codes = {w.get("code"): w.get("severity") for w in warnings}
        self.assertEqual(codes.get("TARGET_REACHED"), "success")
        self.assertNotIn("FINAL_SET", codes)

        self.assertEqual(self.api.reset("all").status, 200)
        self._disable_auto_rest()

        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")
        btn = self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3")
        for _ in range(3):
            btn.click()
            self.dismiss_rest_if_visible(page, wait_ms=250)

        page.get_by_test_id("banner-target-reached-mon-3").wait_for(state="visible", timeout=8_000)
        self.assertFalse(page.get_by_test_id("banner-final-set-mon-3").is_visible())

    def test_f6_03_over_set_modal_cancel_preserves_target_sets(self) -> None:
        self._disable_auto_rest()
        self.assertEqual(self.api.patch_activity("mon", "mon-3", {"completedSets": 3}).status, 200)

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()

        dialog = page.get_by_test_id("warning-dialog-over-set")
        dialog.wait_for(state="visible", timeout=8_000)
        self.assertTrue(len(dialog.inner_text().strip()) > 10)
        page.get_by_test_id("btn-over-set-cancel").click()
        dialog.wait_for(state="hidden", timeout=5_000)

        completed, target = self.get_set_counter(page, "mon-3")
        self.assertEqual((completed, target), (3, 3))
        self.assertFalse(page.get_by_test_id("banner-over-set-mon-3").is_visible())
        act_state = harness.get_activity_state(self.get_state_data(), "mon", "mon-3")
        self.assertEqual(act_state.get("completedSets"), 3)

    def test_f6_04_over_set_modal_confirm_increments_and_shows_over_set_banner(self) -> None:
        self._disable_auto_rest()
        self.assertEqual(self.api.patch_activity("mon", "mon-3", {"completedSets": 3}).status, 200)

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()

        dialog = page.get_by_test_id("warning-dialog-over-set")
        dialog.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-over-set-confirm").click()
        dialog.wait_for(state="hidden", timeout=5_000)

        self.wait_for_set_counter(page, "mon-3", 4, 3)
        banner = page.get_by_test_id("banner-over-set-mon-3")
        banner.wait_for(state="visible", timeout=8_000)
        self.assert_has_alert_role(banner, "banner-over-set-mon-3")

        self.wait_for_api_condition(
            lambda st: harness.get_activity_state(st, "mon", "mon-3").get("completedSets") == 4,
            description="mon-3 completedSets == 4 persisted",
        )

    def test_f6_05_max_safe_exceeded_danger_banner_at_set_5(self) -> None:
        api_resp = self.api.patch_activity(
            "mon", "mon-3", {"completedSets": 5, "overSetConfirmed": True}
        )
        self.assertEqual(api_resp.status, 200)
        warnings = api_resp.json()["warnings"]
        max_warns = [w for w in warnings if w.get("code") == "MAX_SAFE_EXCEEDED"]
        self.assertEqual(len(max_warns), 1, f"Expected MAX_SAFE_EXCEEDED warning, got {warnings!r}")
        self.assertEqual(max_warns[0].get("severity"), "danger")

        self.assertEqual(self.api.reset("all").status, 200)
        self._disable_auto_rest()
        self.assertEqual(
            self.api.patch_activity(
                "mon", "mon-3", {"completedSets": 4, "overSetConfirmed": True}
            ).status,
            200,
        )

        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "mon")
        self.ensure_activity_visible(page, "mon-3", "btn-set-complete-mon-3").click()
        dialog = page.get_by_test_id("warning-dialog-over-set")
        dialog.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-over-set-confirm").click()
        dialog.wait_for(state="hidden", timeout=5_000)

        self.wait_for_set_counter(page, "mon-3", 5, 3)
        banner = page.get_by_test_id("banner-max-safe-mon-3")
        banner.wait_for(state="visible", timeout=8_000)
        self.assert_has_alert_role(banner, "banner-max-safe-mon-3")
        self.assertTrue(len(banner.inner_text().strip()) > 10)

    def test_f6_06_incomplete_sets_modal_cancel_and_confirm_early_complete(self) -> None:
        self._disable_auto_rest()
        self.assertEqual(self.api.patch_activity("mon", "mon-3", {"completedSets": 1}).status, 200)

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "mon")
        mark_btn = self.ensure_activity_visible(page, "mon-3", "btn-mark-complete-mon-3")
        mark_btn.click()

        dialog = page.get_by_test_id("warning-dialog-incomplete-sets")
        dialog.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-incomplete-cancel").click()
        dialog.wait_for(state="hidden", timeout=5_000)

        self.assertFalse(page.get_by_test_id("activity-completed-badge-mon-3").is_visible())
        act_after_cancel = harness.get_activity_state(self.get_state_data(), "mon", "mon-3")
        self.assertFalse(bool(act_after_cancel.get("completed")))

        mark_btn.click()
        dialog.wait_for(state="visible", timeout=8_000)
        page.get_by_test_id("btn-incomplete-confirm").click()
        dialog.wait_for(state="hidden", timeout=5_000)

        page.get_by_test_id("activity-completed-badge-mon-3").wait_for(state="visible", timeout=8_000)
        state = self.wait_for_api_condition(
            lambda st: harness.get_activity_state(st, "mon", "mon-3").get("completed") is True,
            description="mon-3 early completion persisted",
        )
        act_after_confirm = harness.get_activity_state(state, "mon", "mon-3")
        self.assertTrue(act_after_confirm.get("completed"))
        self.assertTrue(act_after_confirm.get("completedEarly"))


# ===========================================================================
# Feature F7: Dedicated Rest Days & Recovery Mode (6 Tests)
# ===========================================================================

class TestF7RestDays(harness.E2ETestCase):
    """Tier 1 tests for Feature F7: Friday Rest Day view, checklist, feeling/notes, optional fri-1."""

    def test_f7_01_friday_renders_rest_day_view_botanical_styling_and_rationale(self) -> None:
        fri_plan = self.get_day_plan("fri")
        plan_rationale = fri_plan["restDayConfig"]["rationale"].strip()
        self.assertTrue(len(plan_rationale) > 10)

        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "fri")
        rest_view = page.get_by_test_id("rest-day-view")
        rest_view.wait_for(state="visible", timeout=8_000)
        view_text = rest_view.inner_text().strip()
        self.assertTrue(len(view_text) > 20)
        self.assertTrue(
            plan_rationale[:24].lower() in view_text.lower() or "recovery" in view_text.lower() or "tendon" in view_text.lower(),
            f"Rest day view missing rationale prose: {view_text!r}",
        )

        # Verify serene daylight/botanical background (not dark-mode / error theme)
        bg = page.evaluate("() => getComputedStyle(document.body).backgroundColor")
        r, g, b = harness.parse_rgb(bg)
        self.assertGreaterEqual(r, 210)
        self.assertGreaterEqual(g, 210)
        self.assertGreaterEqual(b, 200)

    def test_f7_02_five_item_recovery_checklist_persists_across_reload(self) -> None:
        item_ids = self.get_rest_day_checklist_ids()
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "fri")

        for item_id in item_ids:
            page.get_by_test_id(f"rest-checklist-item-{item_id}").wait_for(state="visible", timeout=8_000)

        target_checked = item_ids[:3]
        for item_id in target_checked:
            self.set_checklist_item(page, item_id, True)

        self.wait_for_api_condition(
            lambda st: set((st.get("restDays", {}).get("fri") or {}).get("checkedItemIds") or [])
            == set(target_checked),
            description="Friday checkedItemIds synced to server",
        )

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "fri")

        for item_id in target_checked:
            self.assertTrue(
                self.is_checklist_item_checked(page, item_id),
                f"Expected checklist item {item_id} to remain checked after reload",
            )
        for item_id in item_ids[3:]:
            self.assertFalse(
                self.is_checklist_item_checked(page, item_id),
                f"Expected checklist item {item_id} to remain unchecked after reload",
            )

    def test_f7_03_feeling_selector_and_notes_persist(self) -> None:
        note_text = "Achilles feels loose and ready for Saturday long run"
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "fri")

        for feeling in ("fresh", "normal", "sore", "fatigued"):
            page.get_by_test_id(f"rest-feeling-{feeling}").wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("rest-feeling-fresh").click()
        notes_input = self.resolve_input_element(page, "rest-day-notes")
        notes_input.fill(note_text)
        notes_input.blur()

        self.wait_for_api_condition(
            lambda st: (st.get("restDays", {}).get("fri") or {}).get("feeling") == "fresh"
            and (st.get("restDays", {}).get("fri") or {}).get("notes") == note_text,
            description="Friday feeling & notes persisted to server",
        )

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "fri")

        self.assertEqual(self.resolve_input_element(page, "rest-day-notes").input_value(), note_text)
        self.assertTrue(
            self.is_feeling_selected(page, "fresh"),
            "Expected rest-feeling-fresh to remain visually selected after reload",
        )

    def test_f7_04_log_rest_day_complete_badge_and_summary(self) -> None:
        page = self.open_mobile_page("chromium_android")
        self.select_day(page, "fri")

        page.get_by_test_id("btn-rest-day-complete").click()
        page.get_by_test_id("rest-day-completed-badge").wait_for(state="visible", timeout=8_000)

        state = self.wait_for_api_condition(
            lambda st: (st.get("restDays", {}).get("fri") or {}).get("completed") is True,
            description="Friday rest day completed on server",
        )
        self.assertEqual(state["summary"]["restDaysLogged"], 1)
        self.assertEqual(state["summary"]["totalRestDays"], 1)

        page.reload(wait_until="load")
        page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page, "fri")
        page.get_by_test_id("rest-day-completed-badge").wait_for(state="visible", timeout=8_000)

    def test_f7_05_optional_fri1_legs_up_wall_video_and_clean_completion(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        self.select_day(page, "fri")

        self.ensure_activity_visible(page, "fri-1", "video-player-fri-1")
        video = self.resolve_video_element(page, "video-player-fri-1")
        meta = self.wait_for_video_metadata(video)
        self.assertTrue(meta["playsInline"])
        self.assertTrue(meta["controls"])
        self.assertIn("legs-up-wall.png", meta["poster"])
        self.assertEqual((meta["videoWidth"], meta["videoHeight"]), (640, 480))

        self.ensure_activity_visible(page, "fri-1", "btn-mark-complete-fri-1").click()
        page.get_by_test_id("activity-completed-badge-fri-1").wait_for(state="visible", timeout=8_000)
        self.assertFalse(page.get_by_test_id("warning-dialog-incomplete-sets").is_visible())

    def test_f7_06_rest_day_api_roundtrip_all_feelings(self) -> None:
        item_ids = self.get_rest_day_checklist_ids()
        for feeling in ("fresh", "normal", "sore", "fatigued", None):
            with self.subTest(feeling=feeling):
                resp = self.api.save_rest_day(
                    "fri",
                    {
                        "checkedItemIds": item_ids[:2],
                        "feeling": feeling,
                        "notes": f"Check-in feeling={feeling}",
                        "completed": True,
                    },
                )
                self.assertEqual(resp.status, 200, f"POST /api/rest-day/fri failed: {resp.text()[:200]}")
                self.assert_api_json_headers(resp, "POST /api/rest-day/fri")
                body = resp.json()
                self.assertEqual(body["restDayState"]["feeling"], feeling)
                self.assertTrue(body["restDayState"]["completed"])
                self.assertEqual(body["summary"]["restDaysLogged"], 1)
                self.assertTrue(body.get("updatedAt"))


# ===========================================================================
# Feature F8: Runna-Inspired Mobile UX, Day Swap, Library, Progress & Sync (6 Tests)
# ===========================================================================

class TestF8UxSwapLibraryProgress(harness.E2ETestCase):
    """Tier 1 tests for Feature F8: Palette, 4-tab nav, Guided Mode, Library, Progress, Swap, Sync."""

    def test_f8_01_warm_daylight_palette_and_week_strip(self) -> None:
        page = self.open_mobile_page("webkit_iphone")
        colors = page.evaluate(
            """() => {
                const cs = getComputedStyle(document.body);
                return { bg: cs.backgroundColor, fg: cs.color };
            }"""
        )
        bg_r, bg_g, bg_b = harness.parse_rgb(colors["bg"])
        self.assertGreaterEqual(bg_r, 230, f"Expected warm daylight bg, got {colors['bg']}")
        self.assertGreaterEqual(bg_g, 225, f"Expected warm daylight bg, got {colors['bg']}")
        self.assertGreaterEqual(bg_b, 220, f"Expected warm daylight bg, got {colors['bg']}")
        self.assertGreaterEqual(bg_r, bg_b, f"Expected warm (not cool/purple) bg, got {colors['bg']}")

        fg_r, fg_g, fg_b = harness.parse_rgb(colors["fg"])
        self.assertLessEqual(fg_r, 80, f"Expected dark charcoal text, got {colors['fg']}")
        self.assertLessEqual(fg_g, 80, f"Expected dark charcoal text, got {colors['fg']}")
        self.assertLessEqual(fg_b, 80, f"Expected dark charcoal text, got {colors['fg']}")

        strip = page.get_by_test_id("week-strip")
        strip.wait_for(state="visible", timeout=8_000)
        for day_id in harness.EXPECTED_DAY_IDS:
            tab = strip.get_by_test_id(f"day-tab-{day_id}")
            tab.wait_for(state="visible", timeout=5_000)

    def test_f8_02_four_tab_bottom_nav_and_guided_focus_mode(self) -> None:
        page = self.open_mobile_page("chromium_android")
        for nav_id in ("nav-today", "nav-plan", "nav-library", "nav-history"):
            page.get_by_test_id(nav_id).wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("nav-plan").click()
        page.get_by_test_id("btn-swap-days-mode").wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("nav-library").click()
        page.get_by_test_id("library-filter-all").wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("weekly-progress-summary").wait_for(state="visible", timeout=8_000)

        page.get_by_test_id("nav-today").click()
        self.select_day(page, "mon")
        page.get_by_test_id("btn-start-guided").click()

        guided = page.get_by_test_id("guided-player")
        guided.wait_for(state="visible", timeout=8_000)
        self.assertTrue(
            guided.get_by_test_id("btn-timer-start-mon-1").is_visible()
            or guided.get_by_test_id("btn-set-complete-mon-1").is_visible(),
            "Guided Focus Mode should display active activity controls for mon-1",
        )

        page.get_by_test_id("btn-exit-guided").click()
        guided.wait_for(state="hidden", timeout=5_000)
        self.get_visible_testid(page, "activity-card-mon-1").wait_for(state="visible", timeout=8_000)

    def test_f8_03_library_filters_exact_category_subsets(self) -> None:
        plan = self.get_plan_data()
        slugs_by_cat: dict[str, set[str]] = {}
        for m in plan["exerciseLibrary"]:
            slugs_by_cat.setdefault(m["category"], set()).add(m["slug"])

        page = self.open_mobile_page("webkit_iphone")
        page.get_by_test_id("nav-library").click()
        page.get_by_test_id("library-filter-all").click()

        for slug in harness.EXPECTED_SLUGS:
            page.get_by_test_id(f"library-exercise-card-{slug}").wait_for(state="visible", timeout=5_000)

        primary_cats = ("running", "strength", "core", "balance", "yoga")
        for cat in primary_cats:
            with self.subTest(category=cat):
                page.get_by_test_id(f"library-filter-{cat}").click()
                for slug in slugs_by_cat[cat]:
                    page.get_by_test_id(f"library-exercise-card-{slug}").wait_for(
                        state="visible", timeout=5_000
                    )
                other_slugs = set().union(*(slugs_by_cat[c] for c in primary_cats if c != cat))
                for slug in other_slugs:
                    card = page.get_by_test_id(f"library-exercise-card-{slug}")
                    self.assertFalse(
                        card.count() > 0 and card.first.is_visible(),
                        f"Card {slug} should be hidden under filter {cat}",
                    )

    def test_f8_04_progress_view_metrics_and_week_reset(self) -> None:
        self.assertEqual(
            self.api.patch_activity("mon", "mon-3", {"completedSets": 3, "completed": True}).status,
            200,
        )
        self.assertEqual(
            self.api.log_session(
                {
                    "dayId": "mon",
                    "activityId": "mon-3",
                    "startedAt": _iso_utc_offset(-180),
                    "endedAt": _iso_utc_offset(0),
                    "durationSeconds": 180,
                    "setsCompletedAtLog": 3,
                }
            ).status,
            201,
        )
        item_ids = self.get_rest_day_checklist_ids()
        self.assertEqual(
            self.api.save_rest_day(
                "fri", {"checkedItemIds": item_ids[:2], "feeling": "fresh", "notes": "ok", "completed": True}
            ).status,
            200,
        )

        summary = self.get_state_data()["summary"]
        page = self.open_mobile_page("chromium_android")
        page.get_by_test_id("nav-history").click()
        page.get_by_test_id("weekly-progress-summary").wait_for(state="visible", timeout=8_000)

        pct_val = harness.parse_first_float(page.get_by_test_id("weekly-completion-percent").inner_text())
        min_val = harness.parse_first_int(page.get_by_test_id("weekly-recorded-minutes").inner_text())
        sets_val = harness.parse_first_int(page.get_by_test_id("weekly-sets-logged").inner_text())

        self.assertGreater(pct_val, 0.0)
        self.assertLessEqual(
            abs(pct_val - float(summary["completionPercent"])),
            1.0,
            f"UI weekly-completion-percent {pct_val} diverged from API {summary['completionPercent']}",
        )
        self.assertEqual(min_val, 3)
        self.assertEqual(sets_val, 3)

        self.trigger_week_reset_ui(page)
        reset_summary = self.get_state_data()["summary"]
        self.assertEqual(reset_summary["totalRecordedSeconds"], 0)
        self.assertEqual(reset_summary["totalSetsLogged"], 0)
        self.assertEqual(reset_summary["restDaysLogged"], 0)
        self.assertEqual(reset_summary["completedActivities"], 0)

    def test_f8_05_day_swap_reorders_plan_and_persists_across_reload(self) -> None:
        swap_resp = self.api.swap_days("tue", "wed", confirmed=True)
        self.assertEqual(swap_resp.status, 200)
        swap_body = swap_resp.json()
        self.assertFalse(swap_body.get("spacingWarning"), f"Safe swap emitted warning: {swap_body!r}")
        expected_order = ["mon", "wed", "tue", "thu", "fri", "sat", "sun"]
        self.assertEqual(swap_body["dayOrder"], expected_order)

        plan = self.get_plan_data()
        self.assertEqual([d["id"] for d in plan["days"]], expected_order)
        self.assertEqual(self.get_state_data()["dayOrder"], expected_order)

        page = self.open_mobile_page("webkit_iphone")
        for step in ("initial", "after_reload"):
            with self.subTest(step=step):
                positions = page.evaluate(
                    """() => {
                        const wed = document.querySelector('[data-testid="day-tab-wed"]');
                        const tue = document.querySelector('[data-testid="day-tab-tue"]');
                        if (!wed || !tue) return null;
                        const wedRect = wed.getBoundingClientRect();
                        const tueRect = tue.getBoundingClientRect();
                        const docOrder = !!(wed.compareDocumentPosition(tue) & Node.DOCUMENT_POSITION_FOLLOWING);
                        return { docOrder, wedX: wedRect.x, tueX: tueRect.x };
                    }"""
                )
                self.assertIsNotNone(positions)
                assert positions is not None
                self.assertTrue(
                    positions["docOrder"] or positions["wedX"] < positions["tueX"],
                    f"Expected day-tab-wed before day-tab-tue ({step}): {positions!r}",
                )
            if step == "initial":
                page.reload(wait_until="load")
                page.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)

        page.get_by_test_id("nav-plan").click()
        swap_toggle = page.get_by_test_id("btn-swap-days-mode")
        swap_toggle.wait_for(state="visible", timeout=8_000)
        self.assertTrue(swap_toggle.is_enabled(), "btn-swap-days-mode must be enabled on Week Plan view")
        swap_toggle.click()
        time.sleep(0.2)
        self.assertTrue(swap_toggle.is_visible(), "btn-swap-days-mode should remain visible after toggling")
        self.assertEqual(
            self.page_errors,
            [],
            f"Clicking btn-swap-days-mode raised pageerror(s): {self.page_errors}",
        )

    def test_f8_06_multi_device_server_sync_across_two_contexts(self) -> None:
        self.assertEqual(self.api.patch_preferences({"autoStartRest": False}).status, 200)
        page_a = self.open_mobile_page("webkit_iphone")
        page_b = self.open_mobile_page("chromium_android")

        self.select_day(page_a, "mon")
        btn = self.ensure_activity_visible(page_a, "mon-3", "btn-set-complete-mon-3")
        btn.click()
        self.dismiss_rest_if_visible(page_a, wait_ms=250)
        btn.click()
        self.dismiss_rest_if_visible(page_a, wait_ms=250)

        self.wait_for_api_condition(
            lambda st: harness.get_activity_state(st, "mon", "mon-3").get("completedSets") == 2,
            description="mon-3 2 sets synced from Context A",
        )

        page_b.reload(wait_until="load")
        page_b.get_by_test_id("week-strip").wait_for(state="visible", timeout=10_000)
        self.select_day(page_b, "mon")

        completed, target = self.get_set_counter(page_b, "mon-3")
        self.assertEqual((completed, target), (2, 3))
        page_b.get_by_test_id("banner-final-set-mon-3").wait_for(state="visible", timeout=8_000)


if __name__ == "__main__":
    unittest.main()
