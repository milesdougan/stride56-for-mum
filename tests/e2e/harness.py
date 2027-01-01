"""Shared opaque-box E2E test harness for Stride50.

Provides:
- Canonical contract constants grounded strictly in PROJECT.md Contracts 1-4.
- ServerProcess: isolated ephemeral-port Node server lifecycle with DATA_FILE
  isolation, non-blocking log files, fail-fast /api/health polling, and clean
  SIGTERM shutdown + temp dir cleanup.
- Process-shared server singleton + BASE_URL override (get_shared_base_url).
- BrowserPool: lazy Playwright WebKit & Chromium browser singleton with fresh
  isolated mobile BrowserContext creation per test.
- ApiClient & raw_socket_request: stdlib http.client wrapper preserving raw
  paths verbatim (no dot-segment normalization) and safely reading 413 early
  socket closes.
- Zero-numpy PyAV + Pillow + ISO BMFF media integrity verifiers.
- E2ETestCase base class with automatic state reset, zero-pageerror assertions,
  resilient contract-compliant DOM helpers, and mobile UX/layout assertions.
"""

from __future__ import annotations

import atexit
from dataclasses import dataclass
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from typing import Any, Literal, Sequence
from urllib.parse import urlparse

import av
from PIL import Image, ImageChops, ImageStat
from playwright.sync_api import (
    Browser,
    BrowserContext,
    Error as PlaywrightError,
    Locator,
    Page,
    Playwright,
    TimeoutError as PlaywrightTimeoutError,
    sync_playwright,
)


# ---------------------------------------------------------------------------
# Canonical Contract Constants (PROJECT.md Contracts 1-4)
# ---------------------------------------------------------------------------

REPO_ROOT: Path = Path(__file__).resolve().parents[2]
DEFAULT_SERVER_ENTRY: Path = REPO_ROOT / "server" / "index.js"

EXPECTED_DAY_IDS: tuple[str, ...] = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")

EXPECTED_DAY_PRIMARY_CATEGORIES: dict[str, str] = {
    "mon": "strength",
    "tue": "running",
    "wed": "running",
    "thu": "strength",
    "fri": "rest",
    "sat": "running",
    "sun": "yoga",
}

EXPECTED_DAY_ACTIVITY_COUNTS: dict[str, int] = {
    "mon": 7,
    "tue": 5,
    "wed": 6,
    "thu": 7,
    "fri": 1,
    "sat": 4,
    "sun": 6,
}

EXPECTED_MOVEMENT_CATEGORIES: dict[str, str] = {
    "dynamic-leg-swings": "warmup",
    "a-march-skip": "balance",
    "easy-base-run": "running",
    "tempo-stride-run": "running",
    "long-run-endurance": "running",
    "standing-calf-cooldown": "cooldown",
    "goblet-squat": "strength",
    "single-leg-rdl": "strength",
    "reverse-lunge-knee-drive": "strength",
    "glute-bridge-hip-thrust": "strength",
    "straight-leg-calf-raise": "strength",
    "bent-knee-soleus-raise": "strength",
    "banded-hip-abduction": "strength",
    "dead-bug": "core",
    "side-plank-leg-lift": "core",
    "bird-dog": "core",
    "single-leg-head-turns": "balance",
    "star-excursion-reach": "balance",
    "cat-cow-thread-needle": "yoga",
    "downward-dog-pedal": "yoga",
    "low-lunge-hip-opener": "yoga",
    "reclined-figure-four": "yoga",
    "half-splits-hamstring": "yoga",
    "legs-up-wall": "yoga",
}

EXPECTED_SLUGS: tuple[str, ...] = tuple(EXPECTED_MOVEMENT_CATEGORIES.keys())

PWA_ICON_SPECS: dict[str, tuple[int, int]] = {
    "/icons/icon-192.png": (192, 192),
    "/icons/icon-512.png": (512, 512),
    "/icons/apple-touch-icon.png": (180, 180),
}

DAY_NAME_PATTERNS: dict[str, tuple[str, ...]] = {
    "mon": ("monday", "mon"),
    "tue": ("tuesday", "tue"),
    "wed": ("wednesday", "wed"),
    "thu": ("thursday", "thu"),
    "fri": ("friday", "fri"),
    "sat": ("saturday", "sat"),
    "sun": ("sunday", "sun"),
}

DEVICE_PROFILES: dict[str, dict[str, Any]] = {
    "webkit_iphone": {
        "browser": "webkit",
        "viewport": {"width": 390, "height": 844},
        "is_mobile": True,
        "has_touch": True,
        "device_scale_factor": 3,
    },
    "chromium_iphone_se": {
        "browser": "chromium",
        "viewport": {"width": 375, "height": 812},
        "is_mobile": True,
        "has_touch": True,
        "device_scale_factor": 2,
    },
    "chromium_android": {
        "browser": "chromium",
        "viewport": {"width": 412, "height": 915},
        "is_mobile": True,
        "has_touch": True,
        "device_scale_factor": 2.625,
    },
}

PNG_MAGIC: bytes = b"\x89PNG\r\n\x1a\n"

DEFAULT_PREFERENCES: dict[str, Any] = {
    "soundEnabled": True,
    "hapticsEnabled": True,
    "autoStartRest": True,
    "defaultPlaybackRate": 1,
}


# ---------------------------------------------------------------------------
# Raw HTTP Client (stdlib http.client — no requests dependency)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class HttpResponse:
    """Immutable HTTP response returned by ApiClient."""

    status: int
    reason: str
    headers: dict[str, str]
    body: bytes

    def header(self, name: str, default: str | None = None) -> str | None:
        return self.headers.get(name.lower(), default)

    def text(self, encoding: str = "utf-8") -> str:
        return self.body.decode(encoding, errors="replace")

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8"))


class ApiClient:
    """Opaque-box HTTP client built on http.client.

    Transmits raw request paths verbatim without dot-segment normalization and
    returns non-2xx responses (206, 400, 404, 413, 416) without raising.
    """

    def __init__(self, base_url: str, default_timeout: float = 10.0) -> None:
        self.base_url = base_url.rstrip("/")
        parsed = urlparse(self.base_url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError(f"Invalid base_url: {base_url!r}")
        self.scheme = parsed.scheme
        self.host = parsed.hostname
        self.port = parsed.port or (443 if self.scheme == "https" else 80)
        self.default_timeout = default_timeout

    def _new_connection(self, timeout: float) -> http.client.HTTPConnection:
        if self.scheme == "https":
            return http.client.HTTPSConnection(self.host, self.port, timeout=timeout)
        return http.client.HTTPConnection(self.host, self.port, timeout=timeout)

    def request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        raw_body: bytes | None = None,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> HttpResponse:
        if json_body is not None and raw_body is not None:
            raise ValueError("Provide either json_body or raw_body, not both")

        req_headers: dict[str, str] = {"Connection": "close"}
        if headers:
            req_headers.update(headers)

        payload: bytes | None = None
        if json_body is not None:
            payload = json.dumps(json_body).encode("utf-8")
            if not any(k.lower() == "content-type" for k in req_headers):
                req_headers["Content-Type"] = "application/json"
        elif raw_body is not None:
            payload = raw_body

        if payload is not None and not any(k.lower() == "content-length" for k in req_headers):
            req_headers["Content-Length"] = str(len(payload))

        conn = self._new_connection(timeout if timeout is not None else self.default_timeout)
        try:
            conn.putrequest(method.upper(), path, skip_accept_encoding=False)
            for k, v in req_headers.items():
                conn.putheader(k, v)
            conn.endheaders()
            if payload is not None:
                try:
                    # Send in chunks so a server that replies 413 and closes
                    # mid-upload still allows reading the HTTP response.
                    chunk_size = 16384
                    for offset in range(0, len(payload), chunk_size):
                        conn.send(payload[offset : offset + chunk_size])
                except (BrokenPipeError, ConnectionResetError):
                    pass

            resp = conn.getresponse()
            body = resp.read() if method.upper() != "HEAD" else b""
            resp_headers = {k.lower(): v for k, v in resp.getheaders()}
            return HttpResponse(
                status=resp.status,
                reason=resp.reason,
                headers=resp_headers,
                body=body,
            )
        finally:
            conn.close()

    def get(
        self,
        path: str,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> HttpResponse:
        return self.request("GET", path, headers=headers, timeout=timeout)

    def head(
        self,
        path: str,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> HttpResponse:
        return self.request("HEAD", path, headers=headers, timeout=timeout)

    def post(
        self,
        path: str,
        json_body: Any = None,
        *,
        raw_body: bytes | None = None,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> HttpResponse:
        return self.request(
            "POST", path, json_body=json_body, raw_body=raw_body, headers=headers, timeout=timeout
        )

    def patch(
        self,
        path: str,
        json_body: Any = None,
        *,
        raw_body: bytes | None = None,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> HttpResponse:
        return self.request(
            "PATCH", path, json_body=json_body, raw_body=raw_body, headers=headers, timeout=timeout
        )

    def delete(
        self,
        path: str,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> HttpResponse:
        return self.request("DELETE", path, headers=headers, timeout=timeout)

    # Contract 3 endpoint wrappers
    def health(self, timeout: float | None = None) -> HttpResponse:
        return self.get("/api/health", timeout=timeout)

    def network_info(self) -> HttpResponse:
        return self.get("/api/network-info")

    def plan(self) -> HttpResponse:
        return self.get("/api/plan")

    def state(self) -> HttpResponse:
        return self.get("/api/state")

    def patch_activity(self, day_id: str, activity_id: str, payload: dict[str, Any]) -> HttpResponse:
        return self.patch(f"/api/activities/{day_id}/{activity_id}", json_body=payload)

    def log_session(self, payload: Any) -> HttpResponse:
        return self.post("/api/sessions/log", json_body=payload)

    def delete_session(self, log_id: str) -> HttpResponse:
        return self.delete(f"/api/sessions/log/{log_id}")

    def save_rest_day(self, day_id: str, payload: dict[str, Any]) -> HttpResponse:
        return self.post(f"/api/rest-day/{day_id}", json_body=payload)

    def patch_preferences(self, payload: dict[str, Any]) -> HttpResponse:
        return self.patch("/api/preferences", json_body=payload)

    def swap_days(
        self, day_id_a: str, day_id_b: str, confirmed: bool | None = None
    ) -> HttpResponse:
        body: dict[str, Any] = {"dayIdA": day_id_a, "dayIdB": day_id_b}
        if confirmed is not None:
            body["confirmed"] = confirmed
        return self.post("/api/schedule/swap", json_body=body)

    def reset(self, scope: str = "all", day_id: str | None = None) -> HttpResponse:
        body: dict[str, Any] = {"scope": scope}
        if day_id is not None:
            body["dayId"] = day_id
        return self.post("/api/reset", json_body=body)


def raw_socket_request(host: str, port: int, raw_bytes: bytes, timeout: float = 5.0) -> bytes:
    """Send raw HTTP bytes over a TCP socket and return the raw response bytes."""
    chunks: list[bytes] = []
    with socket.create_connection((host, port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall(raw_bytes)
        while True:
            try:
                data = sock.recv(8192)
            except socket.timeout:
                break
            if not data:
                break
            chunks.append(data)
    return b"".join(chunks)


# ---------------------------------------------------------------------------
# Server Lifecycle Management
# ---------------------------------------------------------------------------

def find_free_port(host: str = "127.0.0.1") -> int:
    """Allocate an available ephemeral TCP port on host."""
    bind_host = "127.0.0.1" if host in ("0.0.0.0", "") else host
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind((bind_host, 0))
        return int(s.getsockname()[1])


class ServerProcess:
    """Manages an isolated Stride50 Node HTTP server subprocess."""

    def __init__(
        self,
        *,
        host: str = "127.0.0.1",
        port: int | None = None,
        data_file: Path | None = None,
        extra_env: dict[str, str] | None = None,
        command: Sequence[str] | None = None,
        cwd: Path | None = None,
        startup_timeout: float = 10.0,
        keep_tmp: bool = False,
    ) -> None:
        self.host = host
        self._explicit_port = port is not None
        self.port = port if port is not None else find_free_port(host)
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="stride50_e2e_"))
        self.data_file = Path(data_file) if data_file is not None else (self.tmp_dir / "user-state.json")
        self.extra_env = dict(extra_env or {})
        if command is not None:
            self.command = list(command)
        elif os.environ.get("E2E_SERVER_CMD"):
            self.command = shlex.split(os.environ["E2E_SERVER_CMD"])
        else:
            self.command = ["node", str(DEFAULT_SERVER_ENTRY)]
        self.cwd = Path(cwd) if cwd is not None else REPO_ROOT
        self.startup_timeout = startup_timeout
        self.keep_tmp = keep_tmp

        self.stdout_path = self.tmp_dir / "stdout.log"
        self.stderr_path = self.tmp_dir / "stderr.log"
        self._stdout_fh: Any = None
        self._stderr_fh: Any = None
        self.proc: subprocess.Popen[bytes] | None = None
        self._startup_elapsed_seconds: float = 0.0
        self._exit_code: int | None = None
        self._stopped: bool = False

    @property
    def base_url(self) -> str:
        client_host = "127.0.0.1" if self.host in ("0.0.0.0", "::", "") else self.host
        return f"http://{client_host}:{self.port}"

    @property
    def startup_elapsed_seconds(self) -> float:
        return self._startup_elapsed_seconds

    @property
    def exit_code(self) -> int | None:
        return self._exit_code

    def start(self) -> "ServerProcess":
        if self.proc is not None:
            return self
        env = os.environ.copy()
        env["PORT"] = str(self.port)
        env["HOST"] = self.host
        env["DATA_FILE"] = str(self.data_file)
        env.update(self.extra_env)

        t0 = time.monotonic()
        try:
            if self._explicit_port:
                connect_host = "127.0.0.1" if self.host in ("0.0.0.0", "::", "") else self.host
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
                    probe.settimeout(0.25)
                    if probe.connect_ex((connect_host, self.port)) == 0:
                        raise RuntimeError(
                            f"Port {connect_host}:{self.port} is already accepting connections "
                            f"before starting ServerProcess"
                        )

            self._stdout_fh = open(self.stdout_path, "wb")
            self._stderr_fh = open(self.stderr_path, "wb")
            self.proc = subprocess.Popen(
                self.command,
                cwd=str(self.cwd),
                env=env,
                stdout=self._stdout_fh,
                stderr=self._stderr_fh,
                start_new_session=True,
            )
            self.wait_for_health(timeout=self.startup_timeout)
            self._startup_elapsed_seconds = time.monotonic() - t0
            return self
        except Exception:
            self.stop()
            raise

    def wait_for_health(self, timeout: float | None = None) -> dict[str, Any]:
        effective_timeout = self.startup_timeout if timeout is None else timeout
        deadline = time.monotonic() + effective_timeout
        client = ApiClient(self.base_url, default_timeout=1.5)
        last_err: str = "no response yet"
        while time.monotonic() < deadline:
            if self.proc is not None:
                rc = self.proc.poll()
                if rc is not None:
                    self._exit_code = rc
                    raise RuntimeError(
                        f"Server exited early with code {rc}.\n"
                        f"--- stdout ---\n{self.read_stdout()[-2000:]}\n"
                        f"--- stderr ---\n{self.read_stderr()[-2000:]}"
                    )
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            req_timeout = max(0.1, min(1.5, remaining))
            try:
                resp = client.health(timeout=req_timeout)
                if resp.status == 200:
                    data = resp.json()
                    if isinstance(data, dict) and data.get("status") == "ok":
                        if self.proc is not None:
                            rc = self.proc.poll()
                            if rc is not None:
                                self._exit_code = rc
                                raise RuntimeError(
                                    f"Server exited early with code {rc} while probing {self.base_url}/api/health.\n"
                                    f"--- stdout ---\n{self.read_stdout()[-2000:]}\n"
                                    f"--- stderr ---\n{self.read_stderr()[-2000:]}"
                                )
                        return data
                    last_err = f"200 unexpected payload: {data!r}"
                else:
                    last_err = f"HTTP {resp.status}: {resp.text()[:200]}"
            except RuntimeError:
                raise
            except Exception as exc:
                last_err = f"{type(exc).__name__}: {exc}"
            sleep_for = min(0.05, max(0.0, deadline - time.monotonic()))
            if sleep_for > 0:
                time.sleep(sleep_for)

        raise RuntimeError(
            f"Server did not become healthy at {self.base_url}/api/health within {effective_timeout}s "
            f"(last error: {last_err}).\n"
            f"--- stdout ---\n{self.read_stdout()[-2000:]}\n"
            f"--- stderr ---\n{self.read_stderr()[-2000:]}"
        )

    def read_stdout(self) -> str:
        if self._stdout_fh is not None and not self._stdout_fh.closed:
            self._stdout_fh.flush()
        if self.stdout_path.exists():
            return self.stdout_path.read_text(encoding="utf-8", errors="replace")
        return ""

    def read_stderr(self) -> str:
        if self._stderr_fh is not None and not self._stderr_fh.closed:
            self._stderr_fh.flush()
        if self.stderr_path.exists():
            return self.stderr_path.read_text(encoding="utf-8", errors="replace")
        return ""

    @staticmethod
    def _wait_pgid_gone(pgid: int, max_wait: float = 1.0) -> None:
        deadline = time.monotonic() + max_wait
        while time.monotonic() < deadline:
            try:
                os.killpg(pgid, 0)
            except (ProcessLookupError, PermissionError, OSError):
                return
            time.sleep(0.02)

    def stop(self, timeout: float = 5.0) -> int | None:
        if self._stopped:
            return self._exit_code
        self._stopped = True
        try:
            if self.proc is not None:
                pgid = self.proc.pid
                if self.proc.poll() is None:
                    try:
                        os.killpg(pgid, signal.SIGTERM)
                    except (ProcessLookupError, PermissionError, OSError):
                        self.proc.terminate()
                    try:
                        self.proc.wait(timeout=timeout)
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(pgid, signal.SIGKILL)
                        except (ProcessLookupError, PermissionError, OSError):
                            self.proc.kill()
                        self.proc.wait(timeout=2.0)
                        self._wait_pgid_gone(pgid, max_wait=1.0)
                self._exit_code = self.proc.returncode
                # Ensure no wrapper grandchild remains alive in our isolated process group.
                grace_deadline = time.monotonic() + min(0.5, max(0.1, timeout / 5.0))
                while time.monotonic() < grace_deadline:
                    try:
                        os.killpg(pgid, 0)
                    except (ProcessLookupError, PermissionError, OSError):
                        break
                    time.sleep(0.05)
                else:
                    try:
                        os.killpg(pgid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError, OSError):
                        pass
                    self._wait_pgid_gone(pgid, max_wait=1.0)
        finally:
            for fh in (self._stdout_fh, self._stderr_fh):
                if fh is not None and not fh.closed:
                    try:
                        fh.flush()
                        fh.close()
                    except OSError:
                        pass
            if not self.keep_tmp and self.tmp_dir.exists():
                shutil.rmtree(self.tmp_dir, ignore_errors=True)
        return self._exit_code

    def __enter__(self) -> "ServerProcess":
        return self.start()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.stop()


# ---------------------------------------------------------------------------
# Shared Process Singletons (Server & Playwright BrowserPool)
# ---------------------------------------------------------------------------

class BrowserPool:
    """Lazily launches headless WebKit and Chromium once per test process."""

    def __init__(self) -> None:
        self._playwright: Playwright | None = None
        self._browsers: dict[str, Browser] = {}

    def get_browser(self, browser_name: Literal["chromium", "webkit"]) -> Browser:
        if self._playwright is None:
            self._playwright = sync_playwright().start()
        if browser_name not in self._browsers:
            launcher = getattr(self._playwright, browser_name)
            self._browsers[browser_name] = launcher.launch(headless=True)
        return self._browsers[browser_name]

    def new_mobile_context(
        self,
        profile: str = "webkit_iphone",
        *,
        extra_options: dict[str, Any] | None = None,
    ) -> BrowserContext:
        if profile not in DEVICE_PROFILES:
            raise ValueError(f"Unknown device profile {profile!r}; choices: {tuple(DEVICE_PROFILES)}")
        spec = DEVICE_PROFILES[profile]
        browser = self.get_browser(spec["browser"])
        opts: dict[str, Any] = {
            "viewport": dict(spec["viewport"]),
            "is_mobile": spec["is_mobile"],
            "has_touch": spec["has_touch"],
            "device_scale_factor": spec["device_scale_factor"],
        }
        if extra_options:
            opts.update(extra_options)
        return browser.new_context(**opts)

    def close(self) -> None:
        for browser in list(self._browsers.values()):
            try:
                browser.close()
            except Exception as exc:
                print(f"[harness] BrowserPool close warning: {exc}", file=sys.stderr)
        self._browsers.clear()
        if self._playwright is not None:
            try:
                self._playwright.stop()
            except Exception as exc:
                print(f"[harness] Playwright stop warning: {exc}", file=sys.stderr)
            self._playwright = None


_SHARED_SERVER: ServerProcess | None = None
_SHARED_BASE_URL: str | None = None
_BROWSER_POOL: BrowserPool | None = None
_ATEXIT_REGISTERED: bool = False


def _ensure_atexit() -> None:
    global _ATEXIT_REGISTERED
    if not _ATEXIT_REGISTERED:
        atexit.register(shutdown_shared_resources)
        _ATEXIT_REGISTERED = True


def get_shared_base_url() -> str:
    """Return BASE_URL override (health-checked) or lazily start shared ServerProcess."""
    global _SHARED_SERVER, _SHARED_BASE_URL
    env_url = (os.environ.get("BASE_URL") or "").strip().rstrip("/")
    if env_url:
        if _SHARED_BASE_URL != env_url:
            client = ApiClient(env_url, default_timeout=5.0)
            resp = client.health()
            if resp.status != 200 or resp.json().get("status") != "ok":
                raise RuntimeError(
                    f"External BASE_URL {env_url} failed /api/health: {resp.status} {resp.text()[:200]}"
                )
            _SHARED_BASE_URL = env_url
        return env_url

    if _SHARED_SERVER is None:
        _ensure_atexit()
        _SHARED_SERVER = ServerProcess(host="127.0.0.1").start()
        _SHARED_BASE_URL = _SHARED_SERVER.base_url
    return _SHARED_SERVER.base_url


def get_browser_pool() -> BrowserPool:
    """Return the process-shared lazy BrowserPool."""
    global _BROWSER_POOL
    if _BROWSER_POOL is None:
        _ensure_atexit()
        _BROWSER_POOL = BrowserPool()
    return _BROWSER_POOL


def shutdown_shared_resources() -> None:
    """Close shared Playwright browsers and stop shared ServerProcess cleanly."""
    global _SHARED_SERVER, _SHARED_BASE_URL, _BROWSER_POOL
    if _BROWSER_POOL is not None:
        _BROWSER_POOL.close()
        _BROWSER_POOL = None
    if _SHARED_SERVER is not None:
        _SHARED_SERVER.stop()
        _SHARED_SERVER = None
    _SHARED_BASE_URL = None


# ---------------------------------------------------------------------------
# Opaque-Box PyAV & Pillow Media Integrity Verifiers (Zero NumPy)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class VideoInspection:
    """Structured inspection report of an in-memory MP4 byte buffer."""

    sha256: str
    size_bytes: int
    atoms: tuple[str, ...]
    faststart: bool
    video_stream_count: int
    audio_stream_count: int
    codec_name: str
    profile: str
    pix_fmt: str
    width: int
    height: int
    fps: float
    duration_seconds: float
    decoded_frame_count: int
    sampled_frame_count: int
    mean_frame_delta: float
    max_frame_delta: float
    pframe_max_delta: float
    max_changed_pixel_ratio: float


def parse_mp4_top_level_atoms(data: bytes) -> list[tuple[str, int, int]]:
    """Parse ISO BMFF top-level box headers returning [(fourcc, offset, size), ...]."""
    atoms: list[tuple[str, int, int]] = []
    total = len(data)
    offset = 0
    while offset < total:
        if offset + 8 > total:
            raise ValueError(f"Truncated MP4 box header at offset {offset}")
        size, fourcc_bytes = struct.unpack(">I4s", data[offset : offset + 8])
        hdr_len = 8
        if size == 1:
            if offset + 16 > total:
                raise ValueError(f"Truncated 64-bit MP4 box header at offset {offset}")
            size = struct.unpack(">Q", data[offset + 8 : offset + 16])[0]
            hdr_len = 16
        elif size == 0:
            size = total - offset
        if size < hdr_len or offset + size > total:
            raise ValueError(f"Invalid MP4 box size {size} at offset {offset} (total={total})")
        fourcc = fourcc_bytes.decode("latin-1")
        atoms.append((fourcc, offset, size))
        offset += size
    return atoms


def has_faststart(data: bytes) -> tuple[bool, list[str]]:
    """Return (moov_before_mdat, atom_names) from top-level ISO BMFF boxes."""
    atoms = parse_mp4_top_level_atoms(data)
    names = [name for name, _, _ in atoms]
    if "moov" not in names or "mdat" not in names:
        return False, names
    return names.index("moov") < names.index("mdat"), names


def _changed_pixel_ratio(img_a: Image.Image, img_b: Image.Image, luma_threshold: int = 24) -> float:
    """Compute fraction of pixels whose grayscale abs-diff strictly exceeds luma_threshold (0-255)."""
    diff_l = ImageChops.difference(img_a, img_b).convert("L")
    w, h = diff_l.size
    total_px = w * h
    if total_px <= 0:
        return 0.0
    hist = diff_l.histogram()
    return sum(hist[luma_threshold + 1 :]) / float(total_px)


def inspect_mp4_bytes(data: bytes, sample_count: int = 6) -> VideoInspection:
    """Inspect MP4 bytes in-memory using ISO BMFF parser, PyAV, and Pillow (no numpy)."""
    digest = hashlib.sha256(data).hexdigest()
    faststart, atom_names = has_faststart(data)

    with av.open(io.BytesIO(data), format="mp4") as container:
        v_streams = list(container.streams.video)
        a_streams = list(container.streams.audio)
        if not v_streams:
            raise ValueError("MP4 contains zero video streams")
        vs = v_streams[0]
        cc = vs.codec_context
        codec_name = (cc.name or "").lower()
        profile = cc.profile or ""
        pix_fmt = cc.pix_fmt or ""
        width = int(vs.width)
        height = int(vs.height)

        fps_rate = vs.average_rate or vs.guessed_rate or vs.base_rate
        fps = float(fps_rate) if fps_rate else 0.0

        if vs.duration is not None and vs.time_base is not None:
            duration_seconds = float(vs.duration * vs.time_base)
        elif container.duration is not None:
            duration_seconds = float(container.duration / av.time_base)
        else:
            duration_seconds = 0.0

        est_frames = int(vs.frames) if vs.frames else max(int(round(duration_seconds * max(fps, 1.0))), 1)
        if est_frames >= sample_count and sample_count >= 2:
            target_indices = {
                int(round(i * (est_frames - 1) / (sample_count - 1))) for i in range(sample_count)
            }
        else:
            target_indices = set(range(max(est_frames, 1)))

        # P-frame sampling excludes frame 0, keyframes, and the terminal frame edge
        # to eliminate H.264 I-frame-to-P-frame and terminal-frame QP drift.
        if est_frames >= 4:
            p_start = min(2, max(1, est_frames - 3))
            p_end = max(p_start, est_frames - 2)
            p_span = p_end - p_start
            if p_span >= sample_count - 1 and sample_count >= 2:
                pframe_indices = {
                    p_start + int(round(i * p_span / (sample_count - 1))) for i in range(sample_count)
                }
            else:
                pframe_indices = set(range(p_start, p_end + 1))
        elif est_frames >= 2:
            p_end = est_frames - 1
            pframe_indices = set(range(1, est_frames))
        else:
            p_end = 0
            pframe_indices = set()

        sampled_images: list[Image.Image] = []
        pframe_images: list[Image.Image] = []
        pending_pframe = False
        last_frame: Any = None
        decoded_count = 0
        for idx, frame in enumerate(container.decode(video=0)):
            decoded_count += 1
            last_frame = frame
            in_target = idx in target_indices
            want_pframe = (idx in pframe_indices) or pending_pframe
            take_pframe = False
            if want_pframe:
                if not frame.key_frame:
                    if idx <= p_end or len(pframe_images) < 2:
                        take_pframe = True
                    pending_pframe = False
                else:
                    pending_pframe = True
            if in_target or take_pframe:
                rgb = frame.to_image().convert("RGB")
                if in_target:
                    sampled_images.append(rgb)
                if take_pframe:
                    pframe_images.append(rgb)

        if decoded_count > 0 and len(sampled_images) < 2 and last_frame is not None:
            sampled_images.append(last_frame.to_image().convert("RGB"))

        deltas: list[float] = []
        for i in range(1, len(sampled_images)):
            diff = ImageChops.difference(sampled_images[i - 1], sampled_images[i])
            stat = ImageStat.Stat(diff)
            deltas.append(sum(stat.mean) / 3.0)
        # Also compare first sampled frame against every subsequent sampled frame
        # so cyclic motion returning to frame 0 still records full peak delta.
        cross_deltas: list[float] = []
        if len(sampled_images) >= 2:
            ref = sampled_images[0]
            for img in sampled_images[1:]:
                diff = ImageChops.difference(ref, img)
                stat = ImageStat.Stat(diff)
                cross_deltas.append(sum(stat.mean) / 3.0)

        mean_delta = (sum(deltas) / len(deltas)) if deltas else 0.0
        max_delta = max(deltas + cross_deltas) if (deltas or cross_deltas) else 0.0

        pframe_deltas: list[float] = []
        changed_ratios: list[float] = []
        if len(pframe_images) >= 2:
            motion_imgs = pframe_images
        elif len(sampled_images) >= 4:
            motion_imgs = sampled_images[1:-1]
        elif len(sampled_images) >= 3:
            motion_imgs = sampled_images[1:]
        else:
            motion_imgs = sampled_images
        if len(motion_imgs) >= 2:
            ref_p = motion_imgs[0]
            for i in range(1, len(motion_imgs)):
                diff_consec = ImageChops.difference(motion_imgs[i - 1], motion_imgs[i])
                pframe_deltas.append(sum(ImageStat.Stat(diff_consec).mean) / 3.0)
                changed_ratios.append(_changed_pixel_ratio(motion_imgs[i - 1], motion_imgs[i], 24))

                diff_cross = ImageChops.difference(ref_p, motion_imgs[i])
                pframe_deltas.append(sum(ImageStat.Stat(diff_cross).mean) / 3.0)
                changed_ratios.append(_changed_pixel_ratio(ref_p, motion_imgs[i], 24))

        pframe_max_delta = max(pframe_deltas) if pframe_deltas else 0.0
        max_changed_pixel_ratio = max(changed_ratios) if changed_ratios else 0.0

    return VideoInspection(
        sha256=digest,
        size_bytes=len(data),
        atoms=tuple(atom_names),
        faststart=faststart,
        video_stream_count=len(v_streams),
        audio_stream_count=len(a_streams),
        codec_name=codec_name,
        profile=profile,
        pix_fmt=pix_fmt,
        width=width,
        height=height,
        fps=fps,
        duration_seconds=duration_seconds,
        decoded_frame_count=decoded_count,
        sampled_frame_count=len(sampled_images),
        mean_frame_delta=mean_delta,
        max_frame_delta=max_delta,
        pframe_max_delta=pframe_max_delta,
        max_changed_pixel_ratio=max_changed_pixel_ratio,
    )


def inspect_png_bytes(data: bytes) -> tuple[int, int, str, float]:
    """Decode PNG bytes via Pillow and return (width, height, mode, max_channel_stddev)."""
    if not data.startswith(PNG_MAGIC):
        raise ValueError("Missing PNG magic header bytes")
    with Image.open(io.BytesIO(data)) as img:
        img.load()
        width, height = img.size
        mode = img.mode
        stat = ImageStat.Stat(img.convert("RGB"))
        max_stddev = max(stat.stddev)
    return int(width), int(height), mode, float(max_stddev)


# ---------------------------------------------------------------------------
# Pure Parsing & Contract-Resilient Lookup Helpers
# ---------------------------------------------------------------------------

def get_activity_state(state: dict[str, Any], day_id: str, activity_id: str) -> dict[str, Any]:
    """Resiliently resolve activity state regardless of flat or nested activities keying."""
    activities = state.get("activities") or {}
    if isinstance(activities, dict):
        if activity_id in activities and isinstance(activities[activity_id], dict):
            return activities[activity_id]
        composite = f"{day_id}:{activity_id}"
        if composite in activities and isinstance(activities[composite], dict):
            return activities[composite]
        nested = activities.get(day_id)
        if isinstance(nested, dict) and activity_id in nested and isinstance(nested[activity_id], dict):
            return nested[activity_id]
    return {}


def get_log_id(entry: dict[str, Any]) -> str:
    """Resolve session log entry ID across id / logId field names."""
    val = entry.get("id") or entry.get("logId")
    if not isinstance(val, str) or not val:
        raise AssertionError(f"Session log entry missing non-empty id/logId: {entry!r}")
    return val


def parse_timer_seconds(text: str) -> int:
    """Parse MM:SS or HH:MM:SS timer display text into integer seconds.

    Raises AssertionError if NaN, undefined, negative, invalid rollover (>= 60),
    or unparseable.
    """
    cleaned = (text or "").strip()
    lower = cleaned.lower()
    if "nan" in lower or "undefined" in lower or "infinity" in lower:
        raise AssertionError(f"Invalid timer text containing NaN/undefined: {text!r}")
    if re.search(r"(?:^|[\s(:\[=])[-" "\u2212" r"]\d+:\d{2}", cleaned):
        raise AssertionError(f"Negative timer display detected: {text!r}")

    m3 = re.search(r"(?<!\d|:)(\d+):(\d{2}):(\d{2})(?!\d|:\d)", cleaned)
    if m3:
        hours = int(m3.group(1))
        minutes = int(m3.group(2))
        seconds = int(m3.group(3))
        if minutes >= 60 or seconds >= 60:
            raise AssertionError(f"Invalid timer rollover in HH:MM:SS display: {text!r}")
        return hours * 3600 + minutes * 60 + seconds

    m2 = re.search(r"(?<!\d|:)(\d+):(\d{2})(?!\d|:\d)", cleaned)
    if m2:
        minutes = int(m2.group(1))
        seconds = int(m2.group(2))
        if seconds >= 60:
            raise AssertionError(f"Invalid timer rollover seconds (>= 60) in display: {text!r}")
        return minutes * 60 + seconds

    raise AssertionError(f"Could not parse MM:SS or HH:MM:SS from timer text: {text!r}")


def parse_set_counter(text: str) -> tuple[int, int]:
    """Parse set counter text like '2 / 3', 'Set 2 of 3', or '2/3 sets' into (completed, target)."""
    cleaned = (text or "").strip()
    m = re.search(r"(\d+)\s*(?:/|of)\s*(\d+)", cleaned, flags=re.IGNORECASE)
    if not m:
        raise AssertionError(f"Could not parse completed/target sets from {text!r}")
    return int(m.group(1)), int(m.group(2))


def parse_first_int(text: str) -> int:
    """Extract the first integer from metric display text like '24%' or '12 min'."""
    m = re.search(r"-?\d+", (text or "").strip())
    if not m:
        raise AssertionError(f"No integer found in text: {text!r}")
    return int(m.group(0))


def parse_first_float(text: str) -> float:
    """Extract the first decimal or integer number from metric display text like '5.6%'."""
    m = re.search(r"-?\d+(?:\.\d+)?", (text or "").strip())
    if not m:
        raise AssertionError(f"No number found in text: {text!r}")
    return float(m.group(0))


def normalize_timer_status(text: str, data_status: str | None = None) -> str:
    """Normalize timer status indicator text or data-status attribute to RUNNING/PAUSED/IDLE."""
    raw = (data_status or text or "").strip().lower()
    if "pause" in raw or "rest" in raw:
        return "PAUSED"
    if any(tok in raw for tok in ("run", "record", "active", "live")):
        return "RUNNING"
    if raw == "" or any(tok in raw for tok in ("idle", "ready", "stop", "reset", "complete", "saved")):
        return "IDLE"
    return raw.upper()


def parse_rgb(css_color: str) -> tuple[int, int, int]:
    """Parse computed CSS rgb(...) / rgba(...) string into (r, g, b)."""
    m = re.search(r"rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)", css_color or "")
    if not m:
        raise AssertionError(f"Unparseable CSS color: {css_color!r}")
    return int(m.group(1)), int(m.group(2)), int(m.group(3))


# ---------------------------------------------------------------------------
# Base TestCase for All E2E Tiers
# ---------------------------------------------------------------------------

class E2ETestCase(unittest.TestCase):
    """Base unittest.TestCase for Stride50 opaque-box E2E tests."""

    base_url: str = ""
    api: ApiClient
    page_errors: list[str]
    console_errors: list[str]
    allow_page_errors: bool
    allow_console_errors: bool
    ignored_console_error_patterns: list[str]
    reset_on_setup: bool = True

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        cls.base_url = get_shared_base_url()

    def setUp(self) -> None:
        super().setUp()
        self.api = ApiClient(self.base_url)
        self.page_errors = []
        self.console_errors = []
        self.allow_page_errors = False
        self.allow_console_errors = False
        self.ignored_console_error_patterns = []
        if self.reset_on_setup:
            resp = self.api.reset(scope="all")
            self.assertEqual(
                resp.status,
                200,
                f"setUp POST /api/reset failed: {resp.status} {resp.text()[:300]}",
            )
            pref_resp = self.api.patch_preferences(dict(DEFAULT_PREFERENCES))
            self.assertEqual(
                pref_resp.status,
                200,
                f"setUp PATCH /api/preferences failed: {pref_resp.status} {pref_resp.text()[:300]}",
            )

    def tearDown(self) -> None:
        try:
            if not self.allow_page_errors:
                self.assertEqual(
                    self.page_errors,
                    [],
                    f"Uncaught browser pageerror(s): {self.page_errors}",
                )
            if not self.allow_console_errors:
                unexpected_console_errors = [
                    err
                    for err in self.console_errors
                    if not any(
                        re.search(pat, err, re.IGNORECASE)
                        for pat in self.ignored_console_error_patterns
                    )
                ]
                self.assertEqual(
                    unexpected_console_errors,
                    [],
                    f"Console error(s): {unexpected_console_errors}",
                )
        finally:
            super().tearDown()

    # -- Browser / Page Lifecycle -------------------------------------------

    def open_mobile_page(
        self,
        profile: str = "webkit_iphone",
        *,
        path: str = "/",
        url_override: str | None = None,
        install_clock: bool = False,
        wait_for_testid: str | None = "week-strip",
        extra_context_options: dict[str, Any] | None = None,
        init_script: str | None = None,
        route_setup: Any = None,
    ) -> Page:
        ctx_opts: dict[str, Any] | None = (
            dict(extra_context_options) if extra_context_options is not None else None
        )
        if route_setup is not None:
            if ctx_opts is None:
                ctx_opts = {}
            ctx_opts.setdefault("service_workers", "block")
        ctx = get_browser_pool().new_mobile_context(profile, extra_options=ctx_opts)
        self.addCleanup(ctx.close)
        if init_script:
            ctx.add_init_script(init_script)
        page = ctx.new_page()
        page.on("pageerror", lambda exc: self.page_errors.append(str(exc)))
        page.on(
            "console",
            lambda msg: self.console_errors.append(msg.text) if msg.type == "error" else None,
        )
        if install_clock:
            page.clock.install()
        if route_setup is not None:
            route_setup(page)

        target_url = url_override if url_override is not None else f"{self.base_url}{path}"
        page.goto(target_url, wait_until="load", timeout=15_000)
        if wait_for_testid:
            page.get_by_test_id(wait_for_testid).wait_for(state="visible", timeout=10_000)
        return page

    # -- Dynamic Plan Helpers -----------------------------------------------

    def get_plan_data(self) -> dict[str, Any]:
        resp = self.api.plan()
        self.assertEqual(resp.status, 200, f"GET /api/plan failed: {resp.status} {resp.text()[:200]}")
        return resp.json()

    def get_state_data(self) -> dict[str, Any]:
        resp = self.api.state()
        self.assertEqual(resp.status, 200, f"GET /api/state failed: {resp.status} {resp.text()[:200]}")
        return resp.json()

    def get_day_plan(self, day_id: str) -> dict[str, Any]:
        plan = self.get_plan_data()
        for day in plan["days"]:
            if day["id"] == day_id:
                return day
        self.fail(f"Day {day_id!r} not found in GET /api/plan")

    def get_activity_plan(self, day_id: str, activity_id: str) -> dict[str, Any]:
        day = self.get_day_plan(day_id)
        for act in day["activities"]:
            if act["id"] == activity_id:
                return act
        self.fail(f"Activity {activity_id!r} not found in day {day_id!r}")

    def get_rest_day_checklist_ids(self) -> list[str]:
        fri = self.get_day_plan("fri")
        cfg = fri.get("restDayConfig") or {}
        items = cfg.get("checklistItems") or []
        ids = [item["id"] for item in items if isinstance(item, dict) and item.get("id")]
        self.assertEqual(len(ids), 5, f"Expected 5 restDayConfig.checklistItems, got {items!r}")
        return ids

    # -- Resilient Contract-4 DOM Helpers -----------------------------------

    def get_visible_testid(self, scope: Page | Locator, testid: str) -> Locator:
        """Return a locator targeting only visible elements with data-testid."""
        return scope.get_by_test_id(testid).locator("visible=true").first

    def select_day(self, page: Page, day_id: str) -> None:
        tab = self.get_visible_testid(page, f"day-tab-{day_id}")
        tab.wait_for(state="visible", timeout=8_000)
        tab.click()
        if day_id == "fri":
            self.get_visible_testid(page, "rest-day-view").wait_for(state="visible", timeout=8_000)
        else:
            self.get_visible_testid(page, f"activity-card-{day_id}-1").wait_for(
                state="visible", timeout=8_000
            )

    def ensure_activity_visible(
        self,
        scope: Page | Locator,
        activity_id: str,
        target_testid: str | None = None,
        *,
        timeout_ms: int = 8_000,
    ) -> Locator:
        """Scroll activity card into view and expand disclosure toggle if controls are collapsed.

        Retries cleanly on detached-DOM errors caused by Vanilla-JS innerHTML repaints.
        """
        max_attempts = 5
        for attempt in range(max_attempts):
            try:
                card = self.get_visible_testid(scope, f"activity-card-{activity_id}")
                card.wait_for(state="visible", timeout=timeout_ms)
                if target_testid is None:
                    card.scroll_into_view_if_needed()
                    return card

                target = self.get_visible_testid(scope, target_testid)
                if target.count() == 0:
                    card.scroll_into_view_if_needed()
                    collapsed = card.locator(
                        'details:not([open]) > summary, button[aria-expanded="false"]'
                    ).locator("visible=true")
                    for _ in range(10):
                        if target.count() > 0 or collapsed.count() == 0:
                            break
                        collapsed.first.click()
                target.wait_for(state="visible", timeout=timeout_ms)
                target.scroll_into_view_if_needed()
                return target
            except PlaywrightError as exc:
                msg = str(exc).lower()
                is_detached = (
                    "not attached to the dom" in msg
                    or "detached" in msg
                    or "execution context was destroyed" in msg
                )
                if is_detached and attempt + 1 < max_attempts:
                    time.sleep(0.15)
                    continue
                raise
        raise AssertionError(f"Unreachable ensure_activity_visible loop exit for {activity_id}")

    def resolve_video_element(self, scope: Page | Locator, testid: str) -> Locator:
        """Resolve visible <video> element whether data-testid is on <video> directly or a wrapper."""
        el = self.get_visible_testid(scope, testid)
        el.wait_for(state="visible", timeout=8_000)
        tag = el.evaluate("node => node.tagName.toUpperCase()")
        if tag == "VIDEO":
            return el
        nested = el.locator("video").locator("visible=true").first
        nested.wait_for(state="visible", timeout=8_000)
        return nested

    def resolve_svg_element(self, scope: Page | Locator, testid: str) -> Locator:
        """Resolve visible <svg> element whether data-testid is on <svg> directly or a wrapper."""
        el = self.get_visible_testid(scope, testid)
        el.wait_for(state="visible", timeout=8_000)
        tag = el.evaluate("node => node.tagName.toUpperCase()")
        if tag == "SVG":
            return el
        nested = el.locator("svg").locator("visible=true").first
        nested.wait_for(state="visible", timeout=8_000)
        return nested

    def resolve_input_element(self, scope: Page | Locator, testid: str) -> Locator:
        """Resolve visible <input>/<textarea> whether data-testid is on the input or a wrapper."""
        el = self.get_visible_testid(scope, testid)
        el.wait_for(state="visible", timeout=8_000)
        tag = el.evaluate("node => node.tagName.toUpperCase()")
        if tag in ("INPUT", "TEXTAREA"):
            return el
        nested = el.locator("input, textarea").locator("visible=true").first
        nested.wait_for(state="visible", timeout=8_000)
        return nested

    def is_checklist_item_checked(self, page: Page, item_id: str) -> bool:
        """Check checked state of rest-checklist-item-<itemId> (checkbox, label+checkbox, or ARIA toggle)."""
        el = self.get_visible_testid(page, f"rest-checklist-item-{item_id}")
        el.wait_for(state="visible", timeout=8_000)
        return bool(
            el.evaluate(
                """node => {
                    if (node.tagName === 'INPUT' && node.type === 'checkbox') return !!node.checked;
                    const cb = node.querySelector('input[type="checkbox"]');
                    if (cb) return !!cb.checked;
                    if (node.getAttribute('aria-checked') === 'true') return true;
                    if (node.getAttribute('aria-pressed') === 'true') return true;
                    if (node.dataset && node.dataset.checked === 'true') return true;
                    return false;
                }"""
            )
        )

    def set_checklist_item(self, page: Page, item_id: str, desired: bool) -> None:
        """Toggle rest-checklist-item-<itemId> to desired checked boolean."""
        if self.is_checklist_item_checked(page, item_id) == desired:
            return
        el = self.get_visible_testid(page, f"rest-checklist-item-{item_id}")
        el.scroll_into_view_if_needed()
        cb = el.locator('input[type="checkbox"]').locator("visible=true").first
        if cb.count() > 0:
            cb.click()
        else:
            el.click()
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if self.is_checklist_item_checked(page, item_id) == desired:
                return
            time.sleep(0.05)
        self.fail(f"Checklist item {item_id!r} failed to reach checked={desired}")

    def is_feeling_selected(self, page: Page, feeling: str) -> bool:
        el = self.get_visible_testid(page, f"rest-feeling-{feeling}")
        el.wait_for(state="visible", timeout=8_000)
        return bool(
            el.evaluate(
                """node => {
                    if (node.getAttribute('aria-pressed') === 'true') return true;
                    if (node.getAttribute('aria-checked') === 'true') return true;
                    if (node.getAttribute('aria-selected') === 'true') return true;
                    if (node.dataset && (node.dataset.selected === 'true' || node.dataset.active === 'true')) return true;
                    const inp = node.querySelector('input[type="radio"], input[type="checkbox"]');
                    if (inp && inp.checked) return true;
                    const cls = (node.className || '').toString().toLowerCase();
                    return /\\b(active|selected|is-active|is-selected)\\b/.test(cls);
                }"""
            )
        )

    def get_timer_status(self, scope: Page | Locator, activity_id: str) -> str:
        el = self.get_visible_testid(scope, f"timer-status-{activity_id}")
        el.wait_for(state="visible", timeout=8_000)
        data_status = el.get_attribute("data-status")
        return normalize_timer_status(el.inner_text(), data_status)

    def get_timer_seconds(self, scope: Page | Locator, activity_id: str) -> int:
        el = self.get_visible_testid(scope, f"timer-display-{activity_id}")
        el.wait_for(state="visible", timeout=8_000)
        return parse_timer_seconds(el.inner_text())

    def get_rest_seconds(self, page: Page) -> int:
        el = self.get_visible_testid(page, "rest-timer-display")
        el.wait_for(state="visible", timeout=8_000)
        return parse_timer_seconds(el.inner_text())

    def get_set_counter(self, scope: Page | Locator, activity_id: str) -> tuple[int, int]:
        el = self.get_visible_testid(scope, f"set-counter-{activity_id}")
        el.wait_for(state="visible", timeout=8_000)
        return parse_set_counter(el.inner_text())

    def wait_for_set_counter(
        self,
        scope: Page | Locator,
        activity_id: str,
        expected_completed: int,
        expected_target: int | None = None,
        timeout: float = 5.0,
    ) -> tuple[int, int]:
        """Poll visible set-counter-<activityId> until (completed, target) matches."""
        deadline = time.monotonic() + timeout
        last_val: tuple[int, int] | None = None
        last_err: str | None = None
        while time.monotonic() < deadline:
            try:
                el = self.get_visible_testid(scope, f"set-counter-{activity_id}")
                if el.count() > 0:
                    val = parse_set_counter(el.inner_text())
                    last_val = val
                    if val[0] == expected_completed and (
                        expected_target is None or val[1] == expected_target
                    ):
                        return val
            except (PlaywrightError, AssertionError) as exc:
                last_err = str(exc)
            time.sleep(0.1)
        expected_desc = (
            f"({expected_completed}, {expected_target})"
            if expected_target is not None
            else f"completed={expected_completed}"
        )
        self.fail(
            f"Set counter for {activity_id} did not reach {expected_desc} within {timeout}s "
            f"(last={last_val!r}, err={last_err!r})"
        )

    def wait_for_testid_text_regex(
        self,
        scope: Page | Locator,
        testid: str,
        pattern: str,
        timeout: float = 5.0,
    ) -> str:
        """Poll visible text of data-testid until regex pattern matches."""
        deadline = time.monotonic() + timeout
        last_text: str | None = None
        last_err: str | None = None
        while time.monotonic() < deadline:
            try:
                el = self.get_visible_testid(scope, testid)
                if el.count() > 0:
                    text = el.inner_text()
                    last_text = text
                    if re.search(pattern, text):
                        return text
            except PlaywrightError as exc:
                last_err = str(exc)
            time.sleep(0.1)
        self.fail(
            f"Visible text for data-testid={testid!r} did not match /{pattern}/ within {timeout}s "
            f"(last={last_text!r}, err={last_err!r})"
        )

    def wait_for_timer_at_least(
        self, scope: Page | Locator, activity_id: str, min_seconds: int, timeout: float = 6.0
    ) -> int:
        deadline = time.monotonic() + timeout
        last_val = -1
        while time.monotonic() < deadline:
            last_val = self.get_timer_seconds(scope, activity_id)
            if last_val >= min_seconds:
                return last_val
            time.sleep(0.1)
        self.fail(
            f"Timer for {activity_id} did not reach >= {min_seconds}s within {timeout}s (last={last_val}s)"
        )

    def dismiss_rest_if_visible(self, page: Page, wait_ms: int = 350) -> bool:
        """If rest-timer-panel opens within wait_ms, skip/dismiss it and wait until hidden."""
        panel = self.get_visible_testid(page, "rest-timer-panel")
        try:
            panel.wait_for(state="visible", timeout=wait_ms)
        except PlaywrightTimeoutError:
            return False
        skip_btn = self.get_visible_testid(page, "btn-rest-skip")
        if skip_btn.count() > 0 and skip_btn.is_visible():
            skip_btn.click()
            panel.wait_for(state="hidden", timeout=5_000)
            return True
        for close_btn in panel.locator(
            'button[aria-label*="close" i], button[aria-label*="dismiss" i], '
            'button:has-text("Dismiss"), button:has-text("Done"), button:has-text("Close"), '
            'button:has-text("Continue"), button:has-text("OK"), button:has-text("Got it"), '
            'button:has-text("×"), button:has-text("✕")'
        ).all():
            if close_btn.is_visible():
                close_btn.click()
                panel.wait_for(state="hidden", timeout=5_000)
                return True
        if panel.is_visible():
            page.keyboard.press("Escape")
            try:
                panel.wait_for(state="hidden", timeout=2_000)
                return True
            except PlaywrightTimeoutError:
                pass
        return False

    def dismiss_qr_modal(self, page: Page) -> None:
        """Close modal-phone-qr without relying on any uncontracted data-testid."""
        modal = self.get_visible_testid(page, "modal-phone-qr")
        if modal.count() == 0 or not modal.is_visible():
            return
        for close_btn in modal.locator(
            'button[aria-label*="close" i], button:has-text("Close"), button:has-text("Done"), '
            'button:has-text("×"), button:has-text("✕")'
        ).all():
            if close_btn.is_visible():
                close_btn.click()
                break
        if modal.count() > 0 and modal.is_visible():
            page.keyboard.press("Escape")
        modal.wait_for(state="hidden", timeout=5_000)

    def trigger_week_reset_ui(self, page: Page) -> None:
        """Click btn-reset-week handling native confirm() or an in-app confirmation dialog."""
        dialog_handler = lambda d: d.accept()
        page.once("dialog", dialog_handler)
        try:
            btn = self.get_visible_testid(page, "btn-reset-week")
            btn.wait_for(state="visible", timeout=8_000)
            btn.scroll_into_view_if_needed()
            btn.click()
            time.sleep(0.3)
            clicked_confirm = False
            for dlg in page.locator('[role="dialog"], [role="alertdialog"], dialog[open]').all():
                if not dlg.is_visible():
                    continue
                for confirm_btn in dlg.locator(
                    'button:has-text("Reset"), button:has-text("Confirm"), button:has-text("Yes")'
                ).all():
                    if confirm_btn.is_visible():
                        confirm_btn.click()
                        clicked_confirm = True
                        break
                if clicked_confirm:
                    break
        finally:
            page.remove_listener("dialog", dialog_handler)
        self.wait_for_api_condition(
            lambda st: (
                st["summary"]["totalSetsLogged"] == 0
                and st["summary"]["completedActivities"] == 0
                and st["summary"]["totalRecordedSeconds"] == 0
                and st["summary"]["restDaysLogged"] == 0
                and len(st["sessionLogs"]) == 0
            ),
            description="server state reset to zero after clicking btn-reset-week",
        )

    def complete_activity_sets_and_mark_ui(
        self,
        page: Page,
        day_id: str,
        activity_id: str,
        target_sets: int,
        *,
        scope: Page | Locator | None = None,
    ) -> None:
        """Complete target_sets and mark activity complete via UI, skipping intermediate rests."""
        target_scope: Page | Locator = scope if scope is not None else page
        for _ in range(target_sets):
            btn = self.ensure_activity_visible(
                target_scope, activity_id, f"btn-set-complete-{activity_id}"
            )
            btn.click()
            self.dismiss_rest_if_visible(page, wait_ms=350)

        badge = self.get_visible_testid(target_scope, f"activity-completed-badge-{activity_id}")
        if badge.count() == 0 or not badge.is_visible():
            mark_btn = self.ensure_activity_visible(
                target_scope, activity_id, f"btn-mark-complete-{activity_id}"
            )
            mark_btn.click()
            self.dismiss_rest_if_visible(page, wait_ms=350)
        badge.wait_for(state="visible", timeout=8_000)

    def select_swap_days_in_plan_ui(
        self, page: Page, plan: dict[str, Any], day_a: str, day_b: str, *, confirm_if_prompted: bool = True
    ) -> None:
        """Enter Week Plan swap mode and select two days without using uncontracted data-testids."""
        swap_btn = self.get_visible_testid(page, "btn-swap-days-mode")
        swap_btn.wait_for(state="visible", timeout=8_000)
        swap_btn.click()

        day_titles = {d["id"]: d.get("title", "") for d in plan["days"]}

        # Strategy 1: explicit <select> pair inside plan view (excluding week-strip)
        selects = page.locator("main select, section select, select").all()
        visible_selects = [s for s in selects if s.is_visible()]
        if len(visible_selects) >= 2:
            visible_selects[0].select_option(day_a)
            visible_selects[1].select_option(day_b)
            time.sleep(0.25)
            if page.get_by_test_id("swap-spacing-warning").locator("visible=true").count() == 0:
                for submit_btn in page.locator(
                    'button[type="submit"], button:has-text("Swap Days"), '
                    'button:has-text("Preview Swap"), button:has-text("Swap")'
                ).all():
                    if not (submit_btn.is_visible() and submit_btn.is_enabled()):
                        continue
                    if submit_btn.get_attribute("data-testid") == "btn-swap-days-mode":
                        continue
                    label = (submit_btn.inner_text() or "").strip()
                    if re.search(
                        r"confirm|anyway|proceed|yes|cancel|close|done|exit",
                        label,
                        flags=re.IGNORECASE,
                    ):
                        continue
                    submit_btn.scroll_into_view_if_needed()
                    submit_btn.click()
                    break
        else:
            # Strategy 2: clickable day cards/buttons outside week-strip
            for day_id in (day_a, day_b):
                clicked = self._click_plan_day_target(page, day_id, day_titles.get(day_id, ""))
                self.assertTrue(
                    clicked,
                    f"Could not find clickable Week Plan day selector for {day_id!r} after clicking btn-swap-days-mode",
                )

        if confirm_if_prompted:
            # If an explicit visible swap submit/confirm button is rendered, click it
            time.sleep(0.25)
            for confirm_btn in page.locator(
                'button:has-text("Confirm Swap"), button:has-text("Swap Anyway"), '
                'button:has-text("Apply Swap"), button:has-text("Confirm"), '
                'button:has-text("Continue"), button:has-text("Apply"), '
                'button:has-text("Proceed"), button:has-text("Yes")'
            ).all():
                if confirm_btn.is_visible() and confirm_btn.is_enabled():
                    confirm_btn.scroll_into_view_if_needed()
                    confirm_btn.click()
                    break

    def _click_plan_day_target(self, page: Page, day_id: str, day_title: str) -> bool:
        """Locate and click a day selector inside Week Plan view (strictly excluding week-strip)."""
        # Check data-day-id / data-day attributes outside week-strip
        for attr in ("data-day-id", "data-day"):
            loc = page.locator(f'[{attr}="{day_id}"]').all()
            for candidate in loc:
                in_strip = candidate.evaluate("el => !!el.closest('[data-testid=\"week-strip\"]')")
                if not in_strip and candidate.is_visible():
                    candidate.scroll_into_view_if_needed()
                    candidate.click()
                    return True

        # Match button or role=button containing the day's title or full/short weekday name outside week-strip
        names = DAY_NAME_PATTERNS.get(day_id, (day_id,))
        candidates = page.locator('button, [role="button"]').all()
        # First pass: exact day title match (highest precision)
        if day_title:
            title_lc = day_title.lower()
            for cand in candidates:
                if not cand.is_visible():
                    continue
                in_strip = cand.evaluate("el => !!el.closest('[data-testid=\"week-strip\"]')")
                if in_strip:
                    continue
                txt = (cand.inner_text() or "").strip().lower()
                if title_lc in txt:
                    cand.scroll_into_view_if_needed()
                    cand.click()
                    return True
        # Second pass: weekday name match (e.g. "Monday" / "Mon")
        for cand in candidates:
            if not cand.is_visible():
                continue
            in_strip = cand.evaluate("el => !!el.closest('[data-testid=\"week-strip\"]')")
            if in_strip:
                continue
            txt = (cand.inner_text() or "").strip().lower()
            if any(re.search(rf"\b{re.escape(n)}\b", txt) for n in names):
                cand.scroll_into_view_if_needed()
                cand.click()
                return True
        return False

    # -- Shared Assertions & Polling ----------------------------------------

    def wait_for_api_condition(
        self,
        predicate: Any,
        *,
        timeout: float = 6.0,
        description: str = "API state condition",
    ) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        last_state: dict[str, Any] = {}
        while time.monotonic() < deadline:
            last_state = self.get_state_data()
            if predicate(last_state):
                return last_state
            time.sleep(0.1)
        self.fail(f"Timed out waiting for {description}. Last state summary: {last_state.get('summary')!r}")

    def wait_for_video_metadata(self, video_el: Locator, timeout: float = 8.0) -> dict[str, Any]:
        """Wait for HTMLVideoElement readyState >= 1 and return playback metadata."""
        video_el.scroll_into_view_if_needed()
        handle = video_el.element_handle(timeout=int(timeout * 1000))
        self.assertIsNotNone(handle, "Video element handle was None")
        deadline = time.monotonic() + timeout
        last_meta: dict[str, Any] = {}
        while time.monotonic() < deadline:
            last_meta = video_el.evaluate(
                """v => ({
                    readyState: v.readyState,
                    videoWidth: v.videoWidth,
                    videoHeight: v.videoHeight,
                    duration: Number.isFinite(v.duration) ? v.duration : 0,
                    error: v.error ? { code: v.error.code, message: v.error.message } : null,
                    playsInline: !!(v.playsInline || v.hasAttribute('playsinline')),
                    controls: !!v.controls,
                    poster: v.getAttribute('poster') || '',
                    currentSrc: v.currentSrc || v.getAttribute('src') || '',
                    loop: !!v.loop,
                    playbackRate: v.playbackRate,
                    paused: !!v.paused,
                    currentTime: v.currentTime
                })"""
            )
            if last_meta["error"] is not None:
                self.fail(f"Video element reported media error: {last_meta!r}")
            if last_meta["readyState"] >= 1 and last_meta["videoWidth"] > 0:
                return last_meta
            time.sleep(0.1)
        self.fail(f"Video failed to load metadata within {timeout}s: {last_meta!r}")

    def assert_has_alert_role(self, locator: Locator, label: str = "warning banner") -> None:
        has_alert = bool(
            locator.evaluate(
                """el => {
                    if (el.getAttribute('role') === 'alert') return true;
                    if (el.closest('[role="alert"]')) return true;
                    if (el.querySelector('[role="alert"]')) return true;
                    return false;
                }"""
            )
        )
        self.assertTrue(has_alert, f"Expected {label} to expose accessible role='alert'")

    def assert_no_horizontal_overflow(self, page: Page, context_label: str = "") -> None:
        metrics = page.evaluate(
            """() => ({
                scrollWidth: document.documentElement.scrollWidth,
                clientWidth: document.documentElement.clientWidth,
                innerWidth: window.innerWidth
            })"""
        )
        self.assertLessEqual(
            metrics["scrollWidth"],
            metrics["innerWidth"],
            f"Horizontal overflow detected {context_label}: {metrics!r}",
        )
        self.assertLessEqual(
            metrics["scrollWidth"],
            metrics["clientWidth"],
            f"Document scrollWidth exceeds clientWidth {context_label}: {metrics!r}",
        )

    def assert_min_tap_target(self, locator: Locator, min_px: float = 44.0, label: str = "") -> None:
        locator.wait_for(state="visible", timeout=8_000)
        locator.scroll_into_view_if_needed()
        box = locator.bounding_box()
        self.assertIsNotNone(box, f"Missing bounding box for tap target {label}")
        assert box is not None
        self.assertGreaterEqual(
            box["width"],
            min_px - 0.5,
            f"Tap target {label} width {box['width']}px < {min_px}px",
        )
        self.assertGreaterEqual(
            box["height"],
            min_px - 0.5,
            f"Tap target {label} height {box['height']}px < {min_px}px",
        )

    def assert_json_error_response(
        self, resp: HttpResponse, expected_statuses: int | tuple[int, ...], context: str = ""
    ) -> dict[str, Any]:
        allowed = (expected_statuses,) if isinstance(expected_statuses, int) else expected_statuses
        self.assertIn(
            resp.status,
            allowed,
            f"Unexpected status {resp.status} (expected {allowed}) {context}: {resp.text()[:300]}",
        )
        ct = (resp.header("content-type") or "").lower()
        self.assertIn("application/json", ct, f"Expected JSON error Content-Type {context}, got {ct!r}")
        cc = (resp.header("cache-control") or "").lower()
        self.assertIn("no-store", cc, f"Expected Cache-Control: no-store {context}, got {cc!r}")
        payload = resp.json()
        self.assertIsInstance(payload, dict, f"Error body must be JSON object {context}: {payload!r}")
        self.assertTrue(
            isinstance(payload.get("error"), str) and len(payload["error"].strip()) > 0,
            f"Error JSON missing non-empty 'error' field {context}: {payload!r}",
        )
        self.assertTrue(
            isinstance(payload.get("message"), str) and len(payload["message"].strip()) > 0,
            f"Error JSON missing non-empty 'message' field {context}: {payload!r}",
        )
        return payload

    def assert_api_json_headers(self, resp: HttpResponse, context: str = "") -> None:
        ct = (resp.header("content-type") or "").lower()
        self.assertIn("application/json", ct, f"Expected application/json {context}, got {ct!r}")
        cc = (resp.header("cache-control") or "").lower()
        self.assertIn("no-store", cc, f"Expected Cache-Control: no-store {context}, got {cc!r}")
