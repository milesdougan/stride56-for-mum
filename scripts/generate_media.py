#!/usr/bin/env python3
"""
Stride50 — Deterministic Biomechanical Movement Video, Poster & PWA Icon Pipeline.

Generates:
  - 24 distinct H.264 Constrained Baseline (yuv420p, +faststart) 640x480 @ 24fps MP4s
    rendered at 2x supersampling (1280x960 -> LANCZOS -> 640x480)
  - 24 matching 640x480 PNG poster keyframes captured directly at each movement's peak frame
  - 3 branded Stride50 PWA PNG icons (icon-192.png, icon-512.png, apple-touch-icon.png)

Pure Pillow + PyAV (av) + Python stdlib. Zero numpy or ffmpeg CLI dependency.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, field
from fractions import Fraction
import hashlib
import math
import multiprocessing
import os
from pathlib import Path
import struct
import sys
import time
from typing import Callable, Dict, List, Optional, Sequence, Tuple

import av
from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageStat

# ---------------------------------------------------------------------------
# 1. Constants, Stride50 Daylight Athletic Palette & Fonts
# ---------------------------------------------------------------------------

RENDER_W, RENDER_H = 1280, 960  # 2x supersampled canvas
OUT_W, OUT_H = 640, 480         # Output video & poster resolution
FPS = 24
FLOOR_Y = 724                   # Horizon / floor plane at 2x scale

# Studio surfaces
BG_TOP = (250, 247, 242)        # #FAF7F2 soft studio backdrop
BG_MAIN = (247, 243, 236)       # #F7F3EC warm alabaster canvas
FLOOR_FILL = (239, 233, 223)    # #EFE9DF warm sand floor
HORIZON_LINE = (221, 213, 201)  # #DDD5C9 crisp studio horizon
CARD_BG = (255, 255, 255, 242)
CARD_BORDER = (226, 217, 204, 255)
META_PILL_BG = (237, 230, 220, 255)

# Inks
INK_PRIMARY = (28, 25, 23, 255)      # #1C1917
INK_SECONDARY = (87, 83, 78, 255)    # #57534E
INK_MUTED = (120, 113, 108, 255)     # #78716C
WHITE = (255, 255, 255, 255)
ALABASTER = (250, 248, 245, 255)

# Semantic accents (exact Contract 4 tokens)
CORAL = (224, 90, 63)           # #E05A3F active muscle glow & primary CTA
TEAL = (31, 94, 102)            # #1F5E66 strength & alignment guides
OCHRE = (200, 130, 24)          # #C88218 core
COBALT = (59, 91, 219)          # #3B5BDB balance
SAGE = (62, 124, 89)            # #3E7C59 yoga
AMBER = (217, 119, 6)           # #D97706 warmup
COOLDOWN_SAGE = (92, 141, 115)  # #5C8D73 cooldown/rest

CATEGORY_STYLES: Dict[str, Tuple[Tuple[int, int, int], str]] = {
    "running": (CORAL, "RUNNING"),
    "strength": (TEAL, "STRENGTH"),
    "core": (OCHRE, "CORE"),
    "balance": (COBALT, "BALANCE"),
    "yoga": (SAGE, "YOGA"),
    "warmup": (AMBER, "WARM-UP"),
    "cooldown": (COOLDOWN_SAGE, "COOL-DOWN"),
    "rest": (COOLDOWN_SAGE, "RECOVERY"),
}

# Athlete wardrobe (never clashes with #E05A3F coral active-muscle glows)
TOP_NEAR = (62, 124, 89, 255)         # #3E7C59 Botanical Sage
TOP_FAR = (47, 96, 68, 255)           # #2F6044
TOP_TRIM = (230, 242, 236, 255)       # #E6F2EC
LEGGING_NEAR = (43, 41, 39, 255)      # #2B2927 Deep Charcoal
LEGGING_FAR = (29, 27, 25, 255)       # #1D1B19
LEGGING_SEAM = (76, 72, 68, 255)
SKIN_NEAR = (217, 167, 139, 255)      # #D9A78B Warm Natural
SKIN_FAR = (188, 138, 111, 255)       # #BC8A6F
HAIR_MAIN = (74, 55, 45, 255)         # #4A372D Espresso Chestnut
HAIR_HIGHLIGHT = (104, 78, 64, 255)
HAIR_TIE = (224, 90, 63, 255)         # #E05A3F Coral tie
SHOE_NEAR = (51, 49, 47, 255)         # #33312F
SHOE_FAR = (36, 34, 32, 255)
SHOE_SOLE = (250, 248, 245, 255)
SOCK_NEAR = (226, 236, 230, 255)
SOCK_FAR = (196, 208, 201, 255)

# Props palette
WALL_FILL = (228, 220, 208, 255)
WALL_EDGE = (198, 187, 172, 255)
WALL_MOLDING = (214, 205, 192, 255)
MAT_TOP = (74, 107, 93, 255)
MAT_SIDE = (53, 80, 68, 255)
MAT_HIGHLIGHT = (98, 134, 118, 255)
PAD_FILL = (213, 227, 218, 255)
PAD_EDGE = (160, 184, 169, 255)
STEP_TOP = (215, 207, 194, 255)
STEP_SIDE = (185, 175, 160, 255)
STEP_DARK = (156, 146, 132, 255)
DB_HEAD = (54, 51, 49, 255)
DB_SPEC = (104, 99, 94, 255)
DB_BAR = (132, 125, 118, 255)
CORK_TOP = (212, 173, 129, 255)
CORK_SIDE = (181, 139, 94, 255)
FLASK_BODY = (31, 94, 102, 255)
FLASK_STRIPE = (138, 194, 201, 255)


FONT_BOLD_CANDIDATES = [
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]
FONT_REG_CANDIDATES = [
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]
FONT_MONO_CANDIDATES = [
    "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
]


def _pick_font(candidates: Sequence[str], size: int) -> ImageFont.FreeTypeFont:
    for path in candidates:
        if os.path.exists(path):
            return ImageFont.truetype(path, size=size)
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


class FontBundle:
    def __init__(self) -> None:
        self.pill = _pick_font(FONT_BOLD_CANDIDATES, 22)
        self.title = _pick_font(FONT_BOLD_CANDIDATES, 33)
        self.meta = _pick_font(FONT_BOLD_CANDIDATES, 21)
        self.phase = _pick_font(FONT_BOLD_CANDIDATES, 26)
        self.roadmap = _pick_font(FONT_REG_CANDIDATES, 22)
        self.cue = _pick_font(FONT_BOLD_CANDIDATES, 20)
        self.cue_sm = _pick_font(FONT_BOLD_CANDIDATES, 18)
        self.marker = _pick_font(FONT_MONO_CANDIDATES, 22)


_FONTS: Optional[FontBundle] = None


def get_fonts() -> FontBundle:
    global _FONTS
    if _FONTS is None:
        _FONTS = FontBundle()
    return _FONTS


# ---------------------------------------------------------------------------
# 2. Math, Periodic Easing & Analytical 2-Bone IK / FK Kinematics
# ---------------------------------------------------------------------------

Pt = Tuple[float, float]


def clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else (hi if v > hi else v)


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def lerp_pt(p1: Pt, p2: Pt, t: float) -> Pt:
    return (p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t)


def ease_cos(t: float) -> float:
    c = clamp(t, 0.0, 1.0)
    return 0.5 - 0.5 * math.cos(math.pi * c)


def periodic_wave(t: float) -> float:
    return 0.5 - 0.5 * math.cos(2.0 * math.pi * (t % 1.0))


def piecewise_value(t: float, keyframes: Sequence[Tuple[float, float]]) -> float:
    """Smooth cosine-interpolated piecewise periodic curve (keyframes[0] == keyframes[-1])."""
    u = t % 1.0
    for idx in range(len(keyframes) - 1):
        t0, v0 = keyframes[idx]
        t1, v1 = keyframes[idx + 1]
        if t0 <= u <= t1:
            if t1 <= t0:
                return v1
            return lerp(v0, v1, ease_cos((u - t0) / (t1 - t0)))
    return keyframes[-1][1]


def fk_point(origin: Pt, angle_deg: float, length: float) -> Pt:
    """Forward kinematics: 0 deg = right (+x), +90 deg = down (+y), -90 deg = up (-y)."""
    rad = math.radians(angle_deg)
    return (origin[0] + math.cos(rad) * length, origin[1] + math.sin(rad) * length)


def solve_2bone_ik(
    root: Pt, target: Pt, l1: float, l2: float, bend_sign: int = -1
) -> Tuple[Pt, Pt]:
    """
    Exact law-of-cosines 2-bone IK solver.
    Returns (mid_joint, clamped_end_effector).
    In screen coords (+x right, +y down), for a downward leg facing right,
    bend_sign=-1 bends the knee forward (+x).
    """
    dx = target[0] - root[0]
    dy = target[1] - root[1]
    dist = math.hypot(dx, dy)
    min_d = abs(l1 - l2) + 1.0
    max_d = (l1 + l2) - 0.5
    if dist < 1e-4:
        dx, dy, dist = 0.0, 1.0, 1.0
    clamped_d = clamp(dist, min_d, max_d)
    scale = clamped_d / dist
    end = (root[0] + dx * scale, root[1] + dy * scale)

    base = math.atan2(dy, dx)
    cos_a = clamp((l1 * l1 + clamped_d * clamped_d - l2 * l2) / (2.0 * l1 * clamped_d), -1.0, 1.0)
    a = math.acos(cos_a)
    ang = base + bend_sign * a
    mid = (root[0] + math.cos(ang) * l1, root[1] + math.sin(ang) * l1)
    return mid, end


def angle_deg_between(p1: Pt, p2: Pt) -> float:
    return math.degrees(math.atan2(p2[1] - p1[1], p2[0] - p1[0]))


def unit_vec(p1: Pt, p2: Pt) -> Pt:
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    d = math.hypot(dx, dy)
    if d < 1e-6:
        return (1.0, 0.0)
    return (dx / d, dy / d)


# ---------------------------------------------------------------------------
# 3. Articulated Athletic Female Runner Figure & Visual Effect Primitives
# ---------------------------------------------------------------------------

@dataclass
class Pose:
    pelvis: Pt
    waist: Pt
    chest: Pt
    neck: Pt
    head: Pt
    l_sh: Pt
    l_el: Pt
    l_wr: Pt
    r_sh: Pt
    r_el: Pt
    r_wr: Pt
    l_hip: Pt
    l_kn: Pt
    l_an: Pt
    l_toe: Pt
    r_hip: Pt
    r_kn: Pt
    r_an: Pt
    r_toe: Pt
    far_side: str = "l"              # "l", "r", or "none" (front view)
    facing_dir: float = 1.0          # +1 facing right, -1 facing left, 0 front-facing
    foot_mode: str = "shoe"          # "shoe" or "barefoot"
    torso_width: float = 1.0         # 1.0 side, 1.45 front-3/4, 1.75 front
    head_yaw: float = 0.0            # [-1, +1] for front-view head turns
    ponytail_swing: float = 0.0      # extra ponytail bounce/angle offset
    chest_expand: float = 0.0        # [0, 1] diaphragmatic rib expansion
    shadow_center: Optional[Pt] = None
    shadow_rx: float = 95.0
    shadow_ry: float = 16.0
    glows: List[Tuple[Pt, Pt, float]] = field(default_factory=list)
    overlays: List[Callable[[ImageDraw.ImageDraw], None]] = field(default_factory=list)
    props_fg: List[Callable[[ImageDraw.ImageDraw], None]] = field(default_factory=list)
    props_bg: List[Callable[[ImageDraw.ImageDraw], None]] = field(default_factory=list)
    phase_override: Optional[str] = None


def draw_tapered_segment(
    draw: ImageDraw.ImageDraw,
    p1: Pt,
    p2: Pt,
    r1: float,
    r2: float,
    fill: Tuple[int, int, int, int],
    outline: Optional[Tuple[int, int, int, int]] = None,
) -> None:
    dx = p2[0] - p1[0]
    dy = p2[1] - p1[1]
    dist = math.hypot(dx, dy)
    if dist < 1e-3:
        draw.ellipse((p1[0] - r1, p1[1] - r1, p1[0] + r1, p1[1] + r1), fill=fill)
        return
    nx = -dy / dist
    ny = dx / dist
    poly = [
        (p1[0] + nx * r1, p1[1] + ny * r1),
        (p2[0] + nx * r2, p2[1] + ny * r2),
        (p2[0] - nx * r2, p2[1] - ny * r2),
        (p1[0] - nx * r1, p1[1] - ny * r1),
    ]
    draw.polygon(poly, fill=fill)
    draw.ellipse((p1[0] - r1, p1[1] - r1, p1[0] + r1, p1[1] + r1), fill=fill)
    draw.ellipse((p2[0] - r2, p2[1] - r2, p2[0] + r2, p2[1] + r2), fill=fill)
    if outline:
        draw.line([poly[0], poly[1]], fill=outline, width=2)
        draw.line([poly[3], poly[2]], fill=outline, width=2)


def draw_foot(
    draw: ImageDraw.ImageDraw,
    ankle: Pt,
    toe: Pt,
    mode: str,
    is_far: bool,
) -> None:
    ux, uy = unit_vec(ankle, toe)
    px, py = -uy, ux  # perpendicular
    # Determine "downward" normal toward sole
    if py < 0:
        px, py = -px, -py
    length = math.hypot(toe[0] - ankle[0], toe[1] - ankle[1])
    heel = (ankle[0] - ux * 14.0, ankle[1] - uy * 14.0)
    mid = lerp_pt(ankle, toe, 0.55)
    if mode == "shoe":
        upper_c = SHOE_FAR if is_far else SHOE_NEAR
        sole_c = (232, 229, 224, 255) if is_far else SHOE_SOLE
        # Upper athletic sneaker silhouette
        poly = [
            (heel[0] - px * 11, heel[1] - py * 11),
            (ankle[0] - px * 13, ankle[1] - py * 13),
            (mid[0] - px * 10, mid[1] - py * 10),
            (toe[0] - px * 5, toe[1] - py * 5),
            (toe[0] + px * 8, toe[1] + py * 8),
            (heel[0] + px * 9, heel[1] + py * 9),
        ]
        draw.polygon(poly, fill=upper_c)
        # Cushioned midsole stripe
        sole_pts = [
            (heel[0] + px * 8, heel[1] + py * 8),
            (mid[0] + px * 9, mid[1] + py * 9),
            (toe[0] + px * 7, toe[1] + py * 7),
        ]
        draw.line(sole_pts, fill=sole_c, width=7)
        # Coral runner heel tab
        tab = (heel[0] - px * 8, heel[1] - py * 8)
        draw.ellipse((tab[0] - 5, tab[1] - 5, tab[0] + 5, tab[1] + 5), fill=HAIR_TIE)
    else:
        skin_c = SKIN_FAR if is_far else SKIN_NEAR
        sock_c = SOCK_FAR if is_far else SOCK_NEAR
        draw_tapered_segment(draw, heel, toe, 10.5, 7.5, skin_c)
        # Subtle yoga grip-sock band across midfoot
        if length > 16:
            s1 = lerp_pt(heel, toe, 0.28)
            s2 = lerp_pt(heel, toe, 0.65)
            draw_tapered_segment(draw, s1, s2, 9.5, 8.5, sock_c)


def draw_torso_contoured(
    draw: ImageDraw.ImageDraw,
    pose: Pose,
) -> None:
    """Athletic tapered female runner torso (sage racerback top + charcoal high-waist hips)."""
    ux, uy = unit_vec(pose.pelvis, pose.chest)
    nx, ny = -uy, ux  # perpendicular to spine
    w = pose.torso_width
    expand = pose.chest_expand * 12.0

    r_hip = 26.0 * w
    r_waist = 20.0 * w + expand * 0.55
    r_chest = 28.0 * w + expand

    # Front/back asymmetry slightly shifts chest outward in side view
    front_shift = pose.facing_dir * (4.0 if abs(pose.facing_dir) > 0.2 else 0.0)
    # Normal direction pointing "forward"
    if pose.facing_dir != 0.0 and (nx * pose.facing_dir < 0):
        fnx, fny = -nx, -ny
    else:
        fnx, fny = nx, ny

    p_hip = pose.pelvis
    p_waist = pose.waist
    p_chest = (pose.chest[0] + fnx * (front_shift + expand * 0.4), pose.chest[1] + fny * (front_shift + expand * 0.4))

    # Charcoal athletic waistband / pelvis
    hip_poly = [
        (p_hip[0] + nx * r_hip, p_hip[1] + ny * r_hip),
        (p_waist[0] + nx * r_waist, p_waist[1] + ny * r_waist),
        (p_waist[0] - nx * r_waist, p_waist[1] - ny * r_waist),
        (p_hip[0] - nx * r_hip, p_hip[1] - ny * r_hip),
    ]
    draw.polygon(hip_poly, fill=LEGGING_NEAR)
    draw.ellipse(
        (p_hip[0] - r_hip * 0.96, p_hip[1] - r_hip * 0.85, p_hip[0] + r_hip * 0.96, p_hip[1] + r_hip * 0.85),
        fill=LEGGING_NEAR,
    )

    # Sage athletic racerback top (waist -> chest)
    top_poly = [
        (p_waist[0] + nx * (r_waist + 1.5), p_waist[1] + ny * (r_waist + 1.5)),
        (p_chest[0] + nx * r_chest, p_chest[1] + ny * r_chest),
        (p_chest[0] - nx * r_chest, p_chest[1] - ny * r_chest),
        (p_waist[0] - nx * (r_waist + 1.5), p_waist[1] - ny * (r_waist + 1.5)),
    ]
    draw.polygon(top_poly, fill=TOP_NEAR)
    draw.ellipse(
        (p_chest[0] - r_chest * 0.92, p_chest[1] - r_chest * 0.65, p_chest[0] + r_chest * 0.92, p_chest[1] + r_chest * 0.65),
        fill=TOP_NEAR,
    )
    # Crisp light athletic trim stripe at waist hem
    draw.line(
        [
            (p_waist[0] + nx * r_waist, p_waist[1] + ny * r_waist),
            (p_waist[0] - nx * r_waist, p_waist[1] - ny * r_waist),
        ],
        fill=TOP_TRIM,
        width=4,
    )


def draw_head_and_ponytail(draw: ImageDraw.ImageDraw, pose: Pose) -> None:
    hx, hy = pose.head
    # Neck
    draw_tapered_segment(draw, pose.chest, pose.neck, 13.0, 11.0, SKIN_NEAR)
    draw_tapered_segment(draw, pose.neck, pose.head, 11.0, 11.0, SKIN_NEAR)

    ux, uy = unit_vec(pose.neck, pose.head)  # head "up" axis
    rx, ry = 28.0, 32.0

    # Ponytail attachment (back of head)
    if abs(pose.facing_dir) < 0.15:
        # Front-facing view (e.g., single-leg-head-turns): yaw shifts face & ponytail dramatically
        yaw = clamp(pose.head_yaw, -1.0, 1.0)
        # Ponytail swings opposite to facing yaw so head rotation is unmistakable
        tie_x = hx - yaw * 26.0
        tie_y = hy - 4.0
        ctrl_x = tie_x - yaw * 34.0 + pose.ponytail_swing * 0.5
        ctrl_y = tie_y + 18.0
        tip_x = tie_x - yaw * 58.0 + pose.ponytail_swing
        tip_y = tie_y + 52.0
        # Draw ponytail behind head first when near center, or sweeping visibly to side
        draw_tapered_segment(draw, (tie_x, tie_y), (ctrl_x, ctrl_y), 13.0, 10.5, HAIR_MAIN)
        draw_tapered_segment(draw, (ctrl_x, ctrl_y), (tip_x, tip_y), 10.5, 4.5, HAIR_MAIN)
        draw.ellipse((tie_x - 8, tie_y - 8, tie_x + 8, tie_y + 8), fill=HAIR_TIE)

        # Head oval
        draw.ellipse((hx - rx, hy - ry, hx + rx, hy + ry), fill=SKIN_NEAR)
        # Hair crown cap
        draw.pieslice((hx - rx - 2, hy - ry - 3, hx + rx + 2, hy + ry - 12), 185, 355, fill=HAIR_MAIN)
        # Subtle gaze/face direction indicator (eyes + brow + nose profile shift)
        eye_center_x = hx + yaw * 14.0
        eye_y = hy - 2.0
        eye_sep = 11.0 * (1.0 - 0.35 * abs(yaw))
        draw.ellipse((eye_center_x - eye_sep - 3.5, eye_y - 3.5, eye_center_x - eye_sep + 3.5, eye_y + 3.5), fill=HAIR_MAIN)
        draw.ellipse((eye_center_x + eye_sep - 3.5, eye_y - 3.5, eye_center_x + eye_sep + 3.5, eye_y + 3.5), fill=HAIR_MAIN)
        # Subtle serene smile / mouth line
        mx = hx + yaw * 13.0
        my = hy + 13.0
        draw.arc((mx - 8, my - 5, mx + 8, my + 5), 15, 165, fill=(138, 86, 70, 220), width=3)
    else:
        # Side or 3/4 view
        # Perpendicular "back of head" vector opposite facing_dir
        f = 1.0 if pose.facing_dir >= 0 else -1.0
        # Back vector perpendicular to head up axis (ux, uy)
        bx, by = -uy, ux
        if bx * (-f) < 0:
            bx, by = -bx, -by
        # Ponytail attachment point on back-upper skull
        tie = (hx + bx * 24.0 + ux * 6.0, hy + by * 24.0 + uy * 6.0)
        if hy > FLOOR_Y - 95.0:
            # Supine / floor-resting pose: ponytail rests smoothly behind head along mat surface
            ctrl = (tie[0] - f * 26.0, min(tie[1] + 6.0, FLOOR_Y - 16.0))
            tip = (ctrl[0] - f * 34.0, min(ctrl[1] + 4.0, FLOOR_Y - 14.0))
        else:
            # Dynamic swinging ponytail trailing backward & downward
            tail_ang = angle_deg_between(pose.head, tie) + (28.0 if f > 0 else -28.0) + pose.ponytail_swing
            rad_t = math.radians(tail_ang)
            dir_x = math.cos(rad_t) * 0.65 - f * 0.35
            dir_y = math.sin(rad_t) * 0.65 + 0.55
            norm = math.hypot(dir_x, dir_y) or 1.0
            dir_x, dir_y = dir_x / norm, dir_y / norm
            ctrl = (tie[0] + dir_x * 28.0, min(tie[1] + dir_y * 26.0, FLOOR_Y - 16.0))
            tip = (ctrl[0] + (dir_x * 0.7 - f * 0.2) * 34.0, min(ctrl[1] + (dir_y * 0.7 + 0.45) * 34.0, FLOOR_Y - 14.0))

        draw_tapered_segment(draw, tie, ctrl, 13.0, 10.5, HAIR_MAIN)
        draw_tapered_segment(draw, ctrl, tip, 10.5, 4.5, HAIR_MAIN)
        draw.line([tie, ctrl], fill=HAIR_HIGHLIGHT, width=3)
        draw.ellipse((tie[0] - 8, tie[1] - 8, tie[0] + 8, tie[1] + 8), fill=HAIR_TIE)

        # Head oval
        draw.ellipse((hx - rx, hy - ry, hx + rx, hy + ry), fill=SKIN_NEAR)
        # Sleek athletic hair crown sweeping back toward ponytail
        crown = [
            (hx - bx * 14.0 + ux * 28.0, hy - by * 14.0 + uy * 28.0),
            (hx + ux * 33.0, hy + uy * 33.0),
            (hx + bx * 26.0 + ux * 22.0, hy + by * 26.0 + uy * 22.0),
            (hx + bx * 30.0 - ux * 2.0, hy + by * 30.0 - uy * 2.0),
            (hx + bx * 12.0 - ux * 6.0, hy + by * 12.0 - uy * 6.0),
            (hx - bx * 4.0 + ux * 14.0, hy - by * 4.0 + uy * 14.0),
        ]
        draw.polygon(crown, fill=HAIR_MAIN)
        # Profile eye dot facing forward
        eye = (hx - bx * 14.0 + ux * 4.0, hy - by * 14.0 + uy * 4.0)
        draw.ellipse((eye[0] - 3.5, eye[1] - 3.5, eye[0] + 3.5, eye[1] + 3.5), fill=HAIR_MAIN)


def draw_leg(
    draw: ImageDraw.ImageDraw,
    hip: Pt,
    knee: Pt,
    ankle: Pt,
    toe: Pt,
    foot_mode: str,
    is_far: bool,
) -> None:
    leg_c = LEGGING_FAR if is_far else LEGGING_NEAR
    draw_tapered_segment(draw, hip, knee, 24.0, 16.5, leg_c)
    draw_tapered_segment(draw, knee, ankle, 16.0, 10.0, leg_c)
    if not is_far:
        # Subtle side athletic seam along thigh
        draw.line([lerp_pt(hip, knee, 0.15), lerp_pt(hip, knee, 0.85)], fill=LEGGING_SEAM, width=2)
    draw_foot(draw, ankle, toe, foot_mode, is_far)


def draw_arm(
    draw: ImageDraw.ImageDraw,
    sh: Pt,
    el: Pt,
    wr: Pt,
    is_far: bool,
) -> None:
    skin_c = SKIN_FAR if is_far else SKIN_NEAR
    top_c = TOP_FAR if is_far else TOP_NEAR
    draw_tapered_segment(draw, sh, el, 13.5, 10.5, skin_c)
    draw_tapered_segment(draw, el, wr, 10.5, 8.0, skin_c)
    # Shoulder strap cap
    draw.ellipse((sh[0] - 14.5, sh[1] - 14.5, sh[0] + 14.5, sh[1] + 14.5), fill=top_c)
    # Hand
    draw.ellipse((wr[0] - 9.5, wr[1] - 9.5, wr[0] + 9.5, wr[1] + 9.5), fill=skin_c)


def draw_active_muscle_glow(
    draw: ImageDraw.ImageDraw,
    zones: Sequence[Tuple[Pt, Pt, float]],
) -> None:
    """Paints layered luminous terracotta coral (#E05A3F) glow over active muscles."""
    r, g, b = CORAL
    for (cx, cy), (rx, ry), intensity in zones:
        k = clamp(intensity, 0.0, 1.0)
        if k <= 0.02:
            continue
        layers = [
            (1.55, int(22 * k)),
            (1.25, int(40 * k)),
            (0.95, int(68 * k)),
            (0.65, int(102 * k)),
            (0.38, int(132 * k)),
        ]
        for scale, alpha in layers:
            erx, ery = rx * scale, ry * scale
            draw.ellipse((cx - erx, cy - ery, cx + erx, cy + ery), fill=(r, g, b, alpha))
        # Subtle pulsing outer ring for instant mobile clarity
        ring_s = 1.15 + 0.20 * k
        draw.ellipse(
            (cx - rx * ring_s, cy - ry * ring_s, cx + rx * ring_s, cy + ry * ring_s),
            outline=(r, g, b, int(155 * k)),
            width=3,
        )


def draw_arrow_linear(
    draw: ImageDraw.ImageDraw,
    p1: Pt,
    p2: Pt,
    color: Tuple[int, int, int] = CORAL,
    alpha: int = 230,
    width: int = 6,
    head_len: float = 20.0,
    double_headed: bool = False,
) -> None:
    col = (color[0], color[1], color[2], alpha)
    ux, uy = unit_vec(p1, p2)
    px, py = -uy, ux
    start = (p1[0] + ux * head_len * 0.5, p1[1] + uy * head_len * 0.5) if double_headed else p1
    end = (p2[0] - ux * head_len * 0.5, p2[1] - uy * head_len * 0.5)
    draw.line([start, end], fill=col, width=width)
    # Arrowhead at p2
    h2 = [
        p2,
        (p2[0] - ux * head_len + px * head_len * 0.55, p2[1] - uy * head_len + py * head_len * 0.55),
        (p2[0] - ux * head_len - px * head_len * 0.55, p2[1] - uy * head_len - py * head_len * 0.55),
    ]
    draw.polygon(h2, fill=col)
    if double_headed:
        h1 = [
            p1,
            (p1[0] + ux * head_len + px * head_len * 0.55, p1[1] + uy * head_len + py * head_len * 0.55),
            (p1[0] + ux * head_len - px * head_len * 0.55, p1[1] + uy * head_len - py * head_len * 0.55),
        ]
        draw.polygon(h1, fill=col)


def draw_dashed_line(
    draw: ImageDraw.ImageDraw,
    p1: Pt,
    p2: Pt,
    color: Tuple[int, int, int] = TEAL,
    alpha: int = 195,
    width: int = 4,
    dash: float = 16.0,
    gap: float = 11.0,
) -> None:
    col = (color[0], color[1], color[2], alpha)
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    dist = math.hypot(dx, dy)
    if dist < 1.0:
        return
    ux, uy = dx / dist, dy / dist
    pos = 0.0
    while pos < dist:
        end = min(pos + dash, dist)
        draw.line(
            [(p1[0] + ux * pos, p1[1] + uy * pos), (p1[0] + ux * end, p1[1] + uy * end)],
            fill=col,
            width=width,
        )
        pos += dash + gap


def draw_arrow_arc(
    draw: ImageDraw.ImageDraw,
    center: Pt,
    rx: float,
    ry: float,
    start_deg: float,
    end_deg: float,
    color: Tuple[int, int, int] = CORAL,
    alpha: int = 225,
    width: int = 5,
    arrow_at_end: bool = True,
    arrow_at_start: bool = False,
) -> None:
    col = (color[0], color[1], color[2], alpha)
    steps = 24
    pts: List[Pt] = []
    for i in range(steps + 1):
        ang = math.radians(lerp(start_deg, end_deg, i / steps))
        pts.append((center[0] + math.cos(ang) * rx, center[1] + math.sin(ang) * ry))
    draw.line(pts, fill=col, width=width)
    if arrow_at_end and len(pts) >= 2:
        p_prev, p_tip = pts[-2], pts[-1]
        ux, uy = unit_vec(p_prev, p_tip)
        px, py = -uy, ux
        hl = 17.0
        draw.polygon(
            [
                p_tip,
                (p_tip[0] - ux * hl + px * hl * 0.55, p_tip[1] - uy * hl + py * hl * 0.55),
                (p_tip[0] - ux * hl - px * hl * 0.55, p_tip[1] - uy * hl - py * hl * 0.55),
            ],
            fill=col,
        )
    if arrow_at_start and len(pts) >= 2:
        p_next, p_tip = pts[1], pts[0]
        ux, uy = unit_vec(p_next, p_tip)
        px, py = -uy, ux
        hl = 17.0
        draw.polygon(
            [
                p_tip,
                (p_tip[0] - ux * hl + px * hl * 0.55, p_tip[1] - uy * hl + py * hl * 0.55),
                (p_tip[0] - ux * hl - px * hl * 0.55, p_tip[1] - uy * hl - py * hl * 0.55),
            ],
            fill=col,
        )


def draw_cue_pill(
    draw: ImageDraw.ImageDraw,
    center: Pt,
    text: str,
    accent: Tuple[int, int, int] = TEAL,
    bg_alpha: int = 235,
) -> None:
    font = get_fonts().cue
    bbox = draw.textbbox((0, 0), text, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    pad_x, pad_y = 18, 9
    x0 = center[0] - tw / 2 - pad_x
    y0 = center[1] - th / 2 - pad_y
    x1 = center[0] + tw / 2 + pad_x
    y1 = center[1] + th / 2 + pad_y
    draw.rounded_rectangle(
        (x0, y0, x1, y1),
        radius=18,
        fill=(255, 255, 255, bg_alpha),
        outline=(accent[0], accent[1], accent[2], 210),
        width=3,
    )
    draw.text((x0 + pad_x, y0 + pad_y - bbox[1]), text, fill=(accent[0], accent[1], accent[2], 255), font=font)


def draw_athlete(draw: ImageDraw.ImageDraw, pose: Pose) -> None:
    # 1. Ground shadow
    if pose.shadow_center is not None:
        sx, sy = pose.shadow_center
        draw.ellipse(
            (sx - pose.shadow_rx, sy - pose.shadow_ry, sx + pose.shadow_rx, sy + pose.shadow_ry),
            fill=(28, 25, 23, 30),
        )

    # 2. Background props (e.g., scrolling track, compass, knee pad)
    for fn in pose.props_bg:
        fn(draw)

    # 3. Articulated figure with depth ordering
    if pose.far_side == "l":
        draw_leg(draw, pose.l_hip, pose.l_kn, pose.l_an, pose.l_toe, pose.foot_mode, is_far=True)
        draw_arm(draw, pose.l_sh, pose.l_el, pose.l_wr, is_far=True)
        draw_torso_contoured(draw, pose)
        draw_head_and_ponytail(draw, pose)
        draw_leg(draw, pose.r_hip, pose.r_kn, pose.r_an, pose.r_toe, pose.foot_mode, is_far=False)
        draw_arm(draw, pose.r_sh, pose.r_el, pose.r_wr, is_far=False)
    elif pose.far_side == "r":
        draw_leg(draw, pose.r_hip, pose.r_kn, pose.r_an, pose.r_toe, pose.foot_mode, is_far=True)
        draw_arm(draw, pose.r_sh, pose.r_el, pose.r_wr, is_far=True)
        draw_torso_contoured(draw, pose)
        draw_head_and_ponytail(draw, pose)
        draw_leg(draw, pose.l_hip, pose.l_kn, pose.l_an, pose.l_toe, pose.foot_mode, is_far=False)
        draw_arm(draw, pose.l_sh, pose.l_el, pose.l_wr, is_far=False)
    else:
        # Front / symmetrical view
        draw_leg(draw, pose.l_hip, pose.l_kn, pose.l_an, pose.l_toe, pose.foot_mode, is_far=False)
        draw_leg(draw, pose.r_hip, pose.r_kn, pose.r_an, pose.r_toe, pose.foot_mode, is_far=False)
        draw_torso_contoured(draw, pose)
        draw_head_and_ponytail(draw, pose)
        draw_arm(draw, pose.l_sh, pose.l_el, pose.l_wr, is_far=False)
        draw_arm(draw, pose.r_sh, pose.r_el, pose.r_wr, is_far=False)

    # 4. Foreground props (dumbbell, mini-band, flask, blocks in hand)
    for fn in pose.props_fg:
        fn(draw)

    # 5. Active-muscle coral glows
    if pose.glows:
        draw_active_muscle_glow(draw, pose.glows)

    # 6. Arrows, alignment guides & micro-badges
    for fn in pose.overlays:
        fn(draw)


# ---------------------------------------------------------------------------
# 4. Studio Props & Chrome Renderers
# ---------------------------------------------------------------------------

def draw_wall(draw: ImageDraw.ImageDraw, side: str, x_edge: float) -> None:
    if side == "left":
        x0, x1 = 44, x_edge
        molding_x = x_edge - 8
    else:
        x0, x1 = x_edge, RENDER_W - 44
        molding_x = x_edge + 8
    draw.rectangle((x0, 114, x1, FLOOR_Y), fill=WALL_FILL)
    # Subtle architectural vertical paneling
    step = 42
    x = x0 + 24
    while x < x1 - 12:
        draw.line([(x, 126), (x, FLOOR_Y - 12)], fill=WALL_MOLDING, width=2)
        x += step
    # Baseboard
    draw.rectangle((x0, FLOOR_Y - 26, x1, FLOOR_Y), fill=WALL_MOLDING)
    # Crisp edge line
    draw.line([(x_edge, 114), (x_edge, FLOOR_Y)], fill=WALL_EDGE, width=5)
    draw.line([(molding_x, 114), (molding_x, FLOOR_Y)], fill=(242, 236, 227, 255), width=2)


def draw_yoga_mat(draw: ImageDraw.ImageDraw, x0: float = 210, x1: float = 1070, y: float = FLOOR_Y) -> None:
    # Perspective top surface
    top_poly = [
        (x0 + 28, y - 14),
        (x1 - 28, y - 14),
        (x1, y + 6),
        (x0, y + 6),
    ]
    draw.polygon(top_poly, fill=MAT_TOP)
    draw.rectangle((x0, y + 6, x1, y + 18), fill=MAT_SIDE)
    draw.line([(x0 + 30, y - 12), (x1 - 30, y - 12)], fill=MAT_HIGHLIGHT, width=3)


def draw_knee_pad(draw: ImageDraw.ImageDraw, cx: float, y: float = FLOOR_Y) -> None:
    draw.rounded_rectangle((cx - 56, y - 22, cx + 56, y + 2), radius=10, fill=PAD_FILL, outline=PAD_EDGE, width=3)


def draw_low_step(draw: ImageDraw.ImageDraw, x0: float, x1: float, top_y: float, floor_y: float = FLOOR_Y) -> None:
    draw.polygon(
        [(x0 + 14, top_y - 10), (x1 - 14, top_y - 10), (x1, top_y), (x0, top_y)],
        fill=STEP_TOP,
    )
    draw.rectangle((x0, top_y, x1, floor_y), fill=STEP_SIDE)
    draw.rectangle((x0, top_y, x1, top_y + 10), fill=STEP_DARK)
    draw.line([(x0, top_y), (x1, top_y)], fill=(120, 113, 108, 255), width=3)


def draw_dumbbell(draw: ImageDraw.ImageDraw, center: Pt, vertical: bool = False, scale: float = 1.0) -> None:
    cx, cy = center
    if vertical:
        # Held vertically at sternum for goblet squat
        draw.rectangle((cx - 8 * scale, cy - 30 * scale, cx + 8 * scale, cy + 30 * scale), fill=DB_BAR)
        draw.rounded_rectangle((cx - 24 * scale, cy - 42 * scale, cx + 24 * scale, cy - 16 * scale), radius=8, fill=DB_HEAD)
        draw.rounded_rectangle((cx - 24 * scale, cy + 16 * scale, cx + 24 * scale, cy + 42 * scale), radius=8, fill=DB_HEAD)
        draw.line([(cx - 16 * scale, cy - 34 * scale), (cx + 16 * scale, cy - 34 * scale)], fill=DB_SPEC, width=4)
        draw.line([(cx - 16 * scale, cy + 24 * scale), (cx + 16 * scale, cy + 24 * scale)], fill=DB_SPEC, width=4)
    else:
        # Horizontal hex dumbbell
        draw.rectangle((cx - 28 * scale, cy - 7 * scale, cx + 28 * scale, cy + 7 * scale), fill=DB_BAR)
        draw.rounded_rectangle((cx - 40 * scale, cy - 22 * scale, cx - 16 * scale, cy + 22 * scale), radius=7, fill=DB_HEAD)
        draw.rounded_rectangle((cx + 16 * scale, cy - 22 * scale, cx + 40 * scale, cy + 22 * scale), radius=7, fill=DB_HEAD)
        draw.line([(cx - 32 * scale, cy - 14 * scale), (cx - 32 * scale, cy + 14 * scale)], fill=DB_SPEC, width=4)
        draw.line([(cx + 24 * scale, cy - 14 * scale), (cx + 24 * scale, cy + 14 * scale)], fill=DB_SPEC, width=4)


def draw_yoga_blocks(draw: ImageDraw.ImageDraw, cx: float, y: float = FLOOR_Y) -> None:
    # Pair of cork blocks slightly offset for depth
    for dx, dy in [(-14, -8), (10, 0)]:
        bx0, by0 = cx + dx - 30, y + dy - 84
        bx1, by1 = cx + dx + 30, y + dy
        draw.rounded_rectangle((bx0, by0, bx1, by1), radius=8, fill=CORK_TOP, outline=CORK_SIDE, width=3)
        draw.line([(bx0 + 8, by0 + 10), (bx1 - 8, by0 + 10)], fill=(230, 198, 158, 255), width=3)


def draw_hydration_flask(draw: ImageDraw.ImageDraw, hand: Pt, tilt_deg: float = -20.0) -> None:
    hx, hy = hand
    rad = math.radians(tilt_deg)
    ux, uy = math.sin(rad), -math.cos(rad)  # upward along flask axis
    p_bot = (hx - ux * 20, hy - uy * 20)
    p_top = (hx + ux * 26, hy + uy * 26)
    p_noz = (hx + ux * 38, hy + uy * 38)
    draw_tapered_segment(draw, p_bot, p_top, 14.0, 12.0, FLASK_BODY)
    draw_tapered_segment(draw, lerp_pt(p_bot, p_top, 0.35), lerp_pt(p_bot, p_top, 0.65), 14.2, 13.4, FLASK_STRIPE)
    draw_tapered_segment(draw, p_top, p_noz, 8.0, 4.5, ALABASTER)


def draw_scrolling_track(
    draw: ImageDraw.ImageDraw,
    phase: float,
    speed_px: float = 360.0,
    mileposts: Optional[Sequence[str]] = None,
    speed_lines: bool = False,
) -> None:
    # Subtle running lane stripe
    draw.rectangle((44, FLOOR_Y, RENDER_W - 44, FLOOR_Y + 26), fill=(230, 223, 211, 255))
    spacing = 90.0
    offset = (phase * speed_px) % spacing
    x = 60.0 + (spacing - offset)
    while x < RENDER_W - 60:
        draw.rectangle((x - 3, FLOOR_Y + 5, x + 3, FLOOR_Y + 21), fill=(198, 188, 174, 255))
        x += spacing

    if mileposts:
        font = get_fonts().cue_sm
        post_span = 420.0
        total_span = post_span * len(mileposts)
        shift = (phase * speed_px * 1.1) % total_span
        for idx, label in enumerate(mileposts):
            px = ((idx * post_span - shift) % total_span) + 40.0
            if 90 < px < RENDER_W - 110:
                draw.line([(px, FLOOR_Y - 56), (px, FLOOR_Y)], fill=(175, 165, 152, 230), width=4)
                draw.rounded_rectangle(
                    (px - 34, FLOOR_Y - 90, px + 34, FLOOR_Y - 54),
                    radius=10,
                    fill=(255, 255, 255, 225),
                    outline=(TEAL[0], TEAL[1], TEAL[2], 200),
                    width=2,
                )
                bbox = draw.textbbox((0, 0), label, font=font)
                tw = bbox[2] - bbox[0]
                draw.text((px - tw / 2, FLOOR_Y - 83), label, fill=(TEAL[0], TEAL[1], TEAL[2], 255), font=font)

    if speed_lines:
        # Dynamic horizontal wind/speed streaks in background (left of runner)
        for i in range(5):
            y = 260 + i * 74
            lx = 160 + ((i * 190 - phase * 680) % 340)
            seg = 55 + (i % 3) * 24
            draw.line([(lx, y), (lx + seg, y)], fill=(CORAL[0], CORAL[1], CORAL[2], 88), width=4)


def draw_mini_band(draw: ImageDraw.ImageDraw, p1: Pt, p2: Pt, tension: float) -> None:
    """Woven fabric mini-band looped visibly between both thighs above knees."""
    ux, uy = unit_vec(p1, p2)
    px, py = -uy, ux
    w = 13.0
    poly = [
        (p1[0] + px * w, p1[1] + py * w),
        (p2[0] + px * w, p2[1] + py * w),
        (p2[0] - px * w, p2[1] - py * w),
        (p1[0] - px * w, p1[1] - py * w),
    ]
    draw.polygon(poly, fill=(TEAL[0], TEAL[1], TEAL[2], 235))
    draw.line([p1, p2], fill=(CORAL[0], CORAL[1], CORAL[2], 240), width=6)
    # Taut tension spark lines when stretched
    if tension > 0.35:
        mid = lerp_pt(p1, p2, 0.5)
        a = int(210 * clamp((tension - 0.35) / 0.65, 0.0, 1.0))
        for s in (-1, 1):
            c1 = (mid[0] + px * (22 * s), mid[1] + py * (22 * s))
            c2 = (mid[0] + px * (38 * s), mid[1] + py * (38 * s))
            draw.line([c1, c2], fill=(CORAL[0], CORAL[1], CORAL[2], a), width=4)


def build_base_studio(
    title: str,
    category: str,
    meta_label: str,
    static_prop_fn: Optional[Callable[[ImageDraw.ImageDraw], None]] = None,
) -> Image.Image:
    """Pre-renders static studio background, top title header & static props once per video."""
    img = Image.new("RGB", (RENDER_W, RENDER_H), BG_MAIN)
    draw = ImageDraw.Draw(img, "RGBA")
    fonts = get_fonts()

    # Subtle upper studio wall wash
    draw.rectangle((0, 0, RENDER_W, 118), fill=BG_TOP)
    draw.line([(44, 114), (RENDER_W - 44, 114)], fill=(232, 224, 213, 255), width=2)

    # Studio floor plane
    draw.rectangle((0, FLOOR_Y, RENDER_W, RENDER_H), fill=FLOOR_FILL)
    draw.line([(0, FLOOR_Y), (RENDER_W, FLOOR_Y)], fill=HORIZON_LINE, width=3)

    # Static studio props (walls, yoga mat, step)
    if static_prop_fn is not None:
        static_prop_fn(draw)

    # Top Header Bar: Category pill + Title + Meta Tempo/Focus pill
    accent, cat_label = CATEGORY_STYLES.get(category, (CORAL, category.upper()))
    pill_box = (44, 30, 226, 86)
    draw.rounded_rectangle(pill_box, radius=28, fill=(accent[0], accent[1], accent[2], 255))
    cb = draw.textbbox((0, 0), cat_label, font=fonts.pill)
    cw, ch = cb[2] - cb[0], cb[3] - cb[1]
    draw.text(
        (pill_box[0] + (182 - cw) / 2, pill_box[1] + (56 - ch) / 2 - cb[1]),
        cat_label,
        fill=WHITE,
        font=fonts.pill,
    )

    # Movement title
    draw.text((248, 39), title, fill=INK_PRIMARY, font=fonts.title)

    # Right-aligned meta badge
    mb = draw.textbbox((0, 0), meta_label, font=fonts.meta)
    mw, mh = mb[2] - mb[0], mb[3] - mb[1]
    mx1 = RENDER_W - 44
    mx0 = mx1 - mw - 40
    draw.rounded_rectangle((mx0, 34, mx1, 82), radius=24, fill=META_PILL_BG)
    draw.text((mx0 + 20, 34 + (48 - mh) / 2 - mb[1]), meta_label, fill=INK_SECONDARY, font=fonts.meta)

    return img


def draw_bottom_hud(
    draw: ImageDraw.ImageDraw,
    t: float,
    category: str,
    phases: Sequence[Tuple[float, str]],
    roadmap: str,
    phase_override: Optional[str] = None,
) -> None:
    """Bottom phase & tempo progress card (strictly y >= 816 at 2x => y >= 408 at 640x480)."""
    fonts = get_fonts()
    accent, _ = CATEGORY_STYLES.get(category, (CORAL, ""))
    acc_rgba = (accent[0], accent[1], accent[2], 255)

    # Card container
    draw.rounded_rectangle((44, 816, RENDER_W - 44, 932), radius=26, fill=CARD_BG, outline=CARD_BORDER, width=2)

    # Determine active phase label
    active_label = phases[0][1]
    for start_t, label in phases:
        if t >= start_t:
            active_label = label
    if phase_override:
        active_label = phase_override

    # Left active indicator dot + phase text
    draw.ellipse((78, 842, 98, 862), fill=acc_rgba)
    draw.text((112, 836), active_label, fill=INK_PRIMARY, font=fonts.phase)

    # Right roadmap cue
    rb = draw.textbbox((0, 0), roadmap, font=fonts.roadmap)
    rw = rb[2] - rb[0]
    draw.text((RENDER_W - 80 - rw, 840), roadmap, fill=INK_SECONDARY, font=fonts.roadmap)

    # Smooth progress track
    tx0, ty0, tx1, ty1 = 78, 892, RENDER_W - 78, 910
    draw.rounded_rectangle((tx0, ty0, tx1, ty1), radius=9, fill=(232, 225, 214, 255))
    fill_w = max(18.0, (tx1 - tx0) * clamp(t, 0.0, 1.0))
    draw.rounded_rectangle((tx0, ty0, tx0 + fill_w, ty1), radius=9, fill=acc_rgba)

    # Phase milestone dots along track
    for start_t, _ in phases[1:]:
        mx = tx0 + (tx1 - tx0) * start_t
        filled = t >= start_t
        dot_c = WHITE if filled else (195, 186, 173, 255)
        draw.ellipse((mx - 5, ty0 + 4, mx + 5, ty1 - 4), fill=dot_c)


# ---------------------------------------------------------------------------
# 5. All 24 Dedicated Biomechanical Movement Pose Generators
# ---------------------------------------------------------------------------

def _standing_base_upper(
    pelvis: Pt,
    lean_deg: float = 0.0,
    torso_len: float = 148.0,
    facing: float = 1.0,
) -> Tuple[Pt, Pt, Pt, Pt]:
    """Returns (waist, chest, neck, head) rising from pelvis with lean_deg (+ = forward lean right)."""
    up_ang = -90.0 + lean_deg * facing
    waist = fk_point(pelvis, up_ang, torso_len * 0.42)
    chest = fk_point(pelvis, up_ang, torso_len)
    neck = fk_point(chest, up_ang, 22.0)
    head = fk_point(neck, up_ang, 34.0)
    return waist, chest, neck, head


# 1. dynamic-leg-swings (4.5s, warmup)
def pose_dynamic_leg_swings(t: float) -> Pose:
    # Smooth pendulum swing forward (-55 deg) -> back (+28 deg) -> neutral + ankle rock
    hip_swing = piecewise_value(
        t,
        [(0.0, 0.0), (0.16, 0.0), (0.34, -56.0), (0.52, 2.0), (0.68, 30.0), (0.82, 0.0), (1.0, 0.0)],
    )
    ankle_rock = piecewise_value(
        t,
        [(0.0, 0.0), (0.76, 0.0), (0.85, -22.0), (0.93, 18.0), (1.0, 0.0)],
    )
    pelvis = (560.0, 474.0)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=2.0)

    # Left leg planted on floor
    l_hip = (pelvis[0] - 8.0, pelvis[1] + 6.0)
    l_an = (552.0, FLOOR_Y - 12.0)
    l_kn, l_an = solve_2bone_ik(l_hip, l_an, 124.0, 122.0, bend_sign=-1)
    l_toe = (l_an[0] + 44.0, FLOOR_Y - 9.0)

    # Right leg swinging cleanly as a straight/soft-knee pendulum
    r_hip = (pelvis[0] + 6.0, pelvis[1] + 6.0)
    thigh_ang = 90.0 + hip_swing
    r_kn = fk_point(r_hip, thigh_ang, 124.0)
    shin_ang = thigh_ang + max(0.0, hip_swing * 0.28) + 6.0
    r_an = fk_point(r_kn, shin_ang, 120.0)
    toe_ang = shin_ang - 90.0 + ankle_rock
    r_toe = fk_point(r_an, toe_ang, 44.0)

    # Left hand lightly touching left wall (x=405) with relaxed natural bend
    l_sh = (chest[0] - 10.0, chest[1] + 10.0)
    l_wr = (410.0, chest[1] + 14.0)
    l_el, l_wr = solve_2bone_ik(l_sh, l_wr, 86.0, 82.0, bend_sign=-1)

    # Right arm counter-balances gently
    r_sh = (chest[0] + 6.0, chest[1] + 12.0)
    r_el = fk_point(r_sh, 98.0 - hip_swing * 0.35, 84.0)
    r_wr = fk_point(r_el, 62.0 - hip_swing * 0.45, 78.0)

    hip_glow = 0.90 if t < 0.78 else 0.35
    ankle_glow = 0.92 if t >= 0.76 else 0.25

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Vertical tall torso alignment guide
        draw_dashed_line(draw, (560, 220), (560, 500), color=TEAL, alpha=160)
        # Pendulum swing arc beneath swinging foot
        draw_arrow_arc(draw, r_hip, 255, 255, 58, 128, color=CORAL, alpha=210, width=5, arrow_at_end=True, arrow_at_start=True)
        if t >= 0.76:
            draw_cue_pill(draw, (740, 645), "Ankle Flex & Rock", accent=AMBER)
        else:
            draw_cue_pill(draw, (800, 310), "Neutral Ribs · Smooth Arc", accent=TEAL)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        ponytail_swing=-hip_swing * 0.12,
        shadow_center=(568.0, FLOOR_Y + 2.0), shadow_rx=95.0,
        glows=[(r_hip, (36.0, 32.0), hip_glow), (r_an, (26.0, 24.0), ankle_glow)],
        overlays=[overlays],
    )


# 2. a-march-skip (4.0s, balance)
def pose_a_march_skip(t: float) -> Pose:
    # 2 full alternating high-knee A-skip cycles (Right knee up 0..0.5, Left knee up 0.5..1.0)
    u = (t * 2.0) % 1.0
    right_active = t < 0.5
    lift = piecewise_value(u, [(0.0, 0.0), (0.38, 1.0), (0.62, 1.0), (1.0, 0.0)])
    hop = piecewise_value(u, [(0.0, 0.0), (0.28, 1.0), (0.55, 0.4), (0.78, 0.0), (1.0, 0.0)])

    pelvis = (620.0, 474.0 - hop * 22.0)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=3.0)

    def make_leg(is_drive: bool, hip_dx: float) -> Tuple[Pt, Pt, Pt, Pt]:
        hip = (pelvis[0] + hip_dx, pelvis[1] + 6.0)
        # Stance leg with elastic ankle extension (shared baseline at lift == 0 for exact C^0 continuity)
        an_target = (hip[0] - 4.0, FLOOR_Y - 11.0 - hop * 14.0)
        st_kn, st_an = solve_2bone_ik(hip, an_target, 124.0, 122.0, bend_sign=-1)
        st_toe = (st_an[0] + 42.0, FLOOR_Y - 8.0 - hop * 4.0)
        if not is_drive:
            return hip, st_kn, st_an, st_toe
        # Blend smoothly out of the exact standing IK pose into 90/90 high-knee drive with toes UP
        st_thigh = angle_deg_between(hip, st_kn)
        st_shin = angle_deg_between(st_kn, st_an)
        st_toe_ang = angle_deg_between(st_an, st_toe)
        st_toe_len = math.hypot(st_toe[0] - st_an[0], st_toe[1] - st_an[1])
        thigh_ang = lerp(st_thigh, 2.0, lift)
        kn = fk_point(hip, thigh_ang, 124.0)
        shin_ang = lerp(st_shin, 92.0, lift)
        an = fk_point(kn, shin_ang, 122.0)
        toe_ang = lerp(st_toe_ang, -24.0, lift)
        toe = fk_point(an, toe_ang, lerp(st_toe_len, 44.0, lift))
        return hip, kn, an, toe

    r_hip, r_kn, r_an, r_toe = make_leg(right_active, 6.0)
    l_hip, l_kn, l_an, l_toe = make_leg(not right_active, -6.0)

    # Opposite 90-degree arm drive (shared neutral pose at lift == 0 for seamless mid-loop & loop-seam handoff)
    def make_arm(forward: bool, sh_dx: float) -> Tuple[Pt, Pt, Pt]:
        sh = (chest[0] + sh_dx, chest[1] + 10.0)
        if forward:
            ua_ang = lerp(91.0, 56.0, lift)
            fa_ang = lerp(20.0, -44.0, lift)
        else:
            ua_ang = lerp(91.0, 134.0, lift)
            fa_ang = lerp(20.0, 62.0, lift)
        el = fk_point(sh, ua_ang, 82.0)
        wr = fk_point(el, fa_ang, 76.0)
        return sh, el, wr

    r_sh, r_el, r_wr = make_arm(not right_active, 6.0)
    l_sh, l_el, l_wr = make_arm(right_active, -6.0)

    drive_kn = r_kn if right_active else l_kn
    drive_an = r_an if right_active else l_an
    stance_an = l_an if right_active else r_an

    def bg(draw: ImageDraw.ImageDraw) -> None:
        draw_scrolling_track(draw, t, speed_px=220.0)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        if lift > 0.25:
            draw_arrow_linear(draw, (drive_kn[0] + 48, drive_kn[1] + 46), (drive_kn[0] + 48, drive_kn[1] - 32), color=CORAL)
            draw_cue_pill(draw, (870, 390), "90° Knee · Toes Up", accent=COBALT)
        else:
            draw_cue_pill(draw, (870, 390), "Midfoot Under Hip", accent=TEAL)
        draw_dashed_line(draw, (620, 210), (620, FLOOR_Y), color=TEAL, alpha=130)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        ponytail_swing=-12.0 * hop,
        shadow_center=(620.0, FLOOR_Y + 4.0), shadow_rx=95.0 - hop * 18.0,
        glows=[
            (pelvis, (34.0, 30.0), 0.45 + 0.50 * lift),
            (drive_an, (24.0, 22.0), 0.45 + 0.45 * lift),
            (stance_an, (24.0, 22.0), 0.45),
        ],
        props_bg=[bg],
        overlays=[overlays],
    )


def _running_stride_pose(
    stride_phase: float,
    pelvis_x: float,
    lean_deg: float,
    stride_amp: float,
    knee_lift_deg: float,
    rear_kick_deg: float,
    bounce_px: float,
    arm_amp: float,
) -> Tuple[Pt, Pt, Pt, Pt, Pt, Tuple[Pt, ...], Tuple[Pt, ...], Tuple[Pt, ...], Tuple[Pt, ...]]:
    """Pure periodic running gait kinematics (integer stride cycles ensure seamless loop)."""
    ang = 2.0 * math.pi * stride_phase
    # Double-frequency vertical bounce (2 steps per full stride cycle)
    bounce = bounce_px * (0.5 - 0.5 * math.cos(2.0 * ang))
    pelvis = (pelvis_x, 476.0 - bounce)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=lean_deg)

    def leg_at(ph: float, dx: float) -> Tuple[Pt, Pt, Pt, Pt]:
        a = 2.0 * math.pi * ph
        # Hip swings forward (-angle) and extends back (+angle)
        hip_swing = -stride_amp * math.sin(a)
        # Knee bends deeply during rear swing recovery, softly on midfoot strike
        knee_flex = 24.0 + (rear_kick_deg - 24.0) * (0.5 + 0.5 * math.sin(a - 0.85))
        if math.sin(a) > 0.25:
            hip_swing -= knee_lift_deg * (math.sin(a) - 0.25) * 0.4
        hip = (pelvis[0] + dx, pelvis[1] + 6.0)
        thigh_ang = 90.0 + hip_swing
        kn = fk_point(hip, thigh_ang, 124.0)
        shin_ang = thigh_ang + knee_flex
        an = fk_point(kn, shin_ang, 120.0)
        # Keep stance foot cleanly above/on floor line
        if an[1] > FLOOR_Y - 12.0:
            an = (an[0], FLOOR_Y - 12.0)
            kn, an = solve_2bone_ik(hip, an, 124.0, 120.0, bend_sign=-1)
        toe_ang = clamp(shin_ang - 90.0, -25.0, 28.0)
        toe = fk_point(an, toe_ang, 44.0)
        if toe[1] > FLOOR_Y - 6.0:
            toe = (toe[0], FLOOR_Y - 6.0)
        return hip, kn, an, toe

    r_leg = leg_at(stride_phase, 5.0)
    l_leg = leg_at((stride_phase + 0.5) % 1.0, -5.0)

    def arm_at(ph: float, dx: float) -> Tuple[Pt, Pt, Pt]:
        a = 2.0 * math.pi * ph
        sh = (chest[0] + dx, chest[1] + 10.0)
        # Opposite to same-side leg
        ua_ang = 94.0 + arm_amp * math.sin(a)
        fa_ang = ua_ang - 86.0 - 12.0 * math.cos(a)
        el = fk_point(sh, ua_ang, 82.0)
        wr = fk_point(el, fa_ang, 76.0)
        return sh, el, wr

    r_arm = arm_at(stride_phase, 6.0)
    l_arm = arm_at((stride_phase + 0.5) % 1.0, -6.0)
    return pelvis, waist, chest, neck, head, r_leg, l_leg, r_arm, l_arm


# 3. easy-base-run (4.0s, running)
def pose_easy_base_run(t: float) -> Pose:
    # 3 exact smooth low-impact aerobic stride cycles
    stride = (t * 3.0) % 1.0
    pelvis, waist, chest, neck, head, r_leg, l_leg, r_arm, l_arm = _running_stride_pose(
        stride_phase=stride, pelvis_x=620.0, lean_deg=4.5,
        stride_amp=26.0, knee_lift_deg=12.0, rear_kick_deg=68.0, bounce_px=15.0, arm_amp=28.0,
    )
    breath = periodic_wave(t * 2.0)

    def bg(draw: ImageDraw.ImageDraw) -> None:
        draw_scrolling_track(draw, t, speed_px=540.0)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Soft pulsing Zone-2 conversational breathing rings around chest
        for k in range(3):
            rad = 26.0 + ((t * 2.0 + k / 3.0) % 1.0) * 62.0
            a = int(150 * (1.0 - (rad - 26.0) / 62.0))
            draw.ellipse((chest[0] - rad, chest[1] - rad, chest[0] + rad, chest[1] + rad), outline=(CORAL[0], CORAL[1], CORAL[2], a), width=3)
        # Forward flow arrows
        draw_arrow_linear(draw, (810, 350), (920, 350), color=CORAL, alpha=195)
        draw_cue_pill(draw, (905, 290), "Zone 2 · Conversational", accent=CORAL)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_arm[0], l_el=l_arm[1], l_wr=l_arm[2],
        r_sh=r_arm[0], r_el=r_arm[1], r_wr=r_arm[2],
        l_hip=l_leg[0], l_kn=l_leg[1], l_an=l_leg[2], l_toe=l_leg[3],
        r_hip=r_leg[0], r_kn=r_leg[1], r_an=r_leg[2], r_toe=r_leg[3],
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        ponytail_swing=10.0 * math.sin(2.0 * math.pi * stride * 2.0),
        chest_expand=0.35 * breath,
        shadow_center=(620.0, FLOOR_Y + 4.0), shadow_rx=102.0,
        glows=[(chest, (42.0, 36.0), 0.35 + 0.45 * breath)],
        props_bg=[bg],
        overlays=[overlays],
    )


# 4. tempo-stride-run (4.0s, running)
def pose_tempo_stride_run(t: float) -> Pose:
    # 4 brisk stride cycles with crisp +9 deg forward lean, fuller extension & high heel kick
    stride = (t * 4.0) % 1.0
    pelvis, waist, chest, neck, head, r_leg, l_leg, r_arm, l_arm = _running_stride_pose(
        stride_phase=stride, pelvis_x=635.0, lean_deg=9.5,
        stride_amp=42.0, knee_lift_deg=34.0, rear_kick_deg=114.0, bounce_px=24.0, arm_amp=46.0,
    )
    push_glow = 0.55 + 0.40 * periodic_wave(stride * 2.0)

    def bg(draw: ImageDraw.ImageDraw) -> None:
        draw_scrolling_track(draw, t, speed_px=1180.0, speed_lines=True)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Forward triple momentum chevrons behind hip
        for i in range(3):
            cx = 390 + i * 32 + ((t * 4.0) % 1.0) * 18
            cy = 445
            a = 120 + i * 45
            draw.line([(cx - 14, cy - 22), (cx + 8, cy), (cx - 14, cy + 22)], fill=(CORAL[0], CORAL[1], CORAL[2], a), width=6)
        draw_arrow_arc(draw, (520, 560), 92, 92, 130, 215, color=CORAL, alpha=215, width=5)
        draw_cue_pill(draw, (915, 290), "RPE 6.5–7 · Crisp Turnover", accent=CORAL)

    r_post = lerp_pt(r_leg[0], r_leg[1], 0.45)
    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_arm[0], l_el=l_arm[1], l_wr=l_arm[2],
        r_sh=r_arm[0], r_el=r_arm[1], r_wr=r_arm[2],
        l_hip=l_leg[0], l_kn=l_leg[1], l_an=l_leg[2], l_toe=l_leg[3],
        r_hip=r_leg[0], r_kn=r_leg[1], r_an=r_leg[2], r_toe=r_leg[3],
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        ponytail_swing=-16.0 + 12.0 * math.sin(2.0 * math.pi * stride * 2.0),
        shadow_center=(635.0, FLOOR_Y + 4.0), shadow_rx=115.0,
        glows=[(pelvis, (38.0, 34.0), push_glow), (r_post, (32.0, 36.0), push_glow * 0.85)],
        props_bg=[bg],
        overlays=[overlays],
    )


# 5. long-run-endurance (5.5s, running)
def pose_long_run_endurance(t: float) -> Pose:
    # 0.00-0.58: steady Zone 2 endurance run; 0.58-0.88: walk & sip hydration flask; 0.88-1.00: resume run
    sip_blend = piecewise_value(t, [(0.0, 0.0), (0.54, 0.0), (0.64, 1.0), (0.84, 1.0), (0.94, 0.0), (1.0, 0.0)])
    # Smooth continuous stride phase (4 full cycles over loop)
    stride = (t * 4.0) % 1.0
    pelvis, waist, chest, neck, head, r_leg, l_leg, r_arm, l_arm = _running_stride_pose(
        stride_phase=stride,
        pelvis_x=620.0,
        lean_deg=lerp(4.0, 1.0, sip_blend),
        stride_amp=lerp(24.0, 16.0, sip_blend),
        knee_lift_deg=lerp(10.0, 3.0, sip_blend),
        rear_kick_deg=lerp(60.0, 24.0, sip_blend),
        bounce_px=lerp(13.0, 5.0, sip_blend),
        arm_amp=lerp(26.0, 16.0, sip_blend),
    )

    # Override near (right) arm to hold hydration flask and raise it cleanly to mouth during walk-and-sip
    r_sh = r_arm[0]
    sip_wr = (head[0] + 42.0, head[1] + 20.0)
    run_wr = r_arm[2]
    r_wr = lerp_pt(run_wr, sip_wr, sip_blend)
    r_el, r_wr = solve_2bone_ik(r_sh, r_wr, 84.0, 78.0, bend_sign=+1)

    track_scroll = t * (1.0 - 0.18 * sip_blend)

    def bg(draw: ImageDraw.ImageDraw) -> None:
        draw_scrolling_track(draw, track_scroll, speed_px=520.0, mileposts=["5K", "10K", "15K"])

    def fg(draw: ImageDraw.ImageDraw) -> None:
        draw_hydration_flask(draw, r_wr, tilt_deg=lerp(-18.0, -52.0, sip_blend))

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Vertical teal posture-stack alignment line along spine
        draw_dashed_line(draw, (pelvis[0] - 28, head[1] - 24), (pelvis[0] - 28, pelvis[1] + 30), color=TEAL, alpha=185)
        if sip_blend > 0.3:
            draw_arrow_arc(draw, (head[0] + 68, head[1] + 64), 48, 48, 45, 135, color=CORAL, alpha=220)
            draw_cue_pill(draw, (915, 290), "60s Walk & Sip · Reset", accent=TEAL)
        else:
            draw_cue_pill(draw, (915, 290), "Tall Stacked Endurance", accent=CORAL)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_arm[0], l_el=l_arm[1], l_wr=l_arm[2],
        r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_leg[0], l_kn=l_leg[1], l_an=l_leg[2], l_toe=l_leg[3],
        r_hip=r_leg[0], r_kn=r_leg[1], r_an=r_leg[2], r_toe=r_leg[3],
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        ponytail_swing=7.0 * math.sin(2.0 * math.pi * stride * 2.0),
        shadow_center=(620.0, FLOOR_Y + 4.0), shadow_rx=102.0,
        glows=[
            (waist, (34.0, 44.0), 0.50),
            (lerp_pt(r_leg[1], r_leg[2], 0.4), (26.0, 32.0), 0.40 * (1.0 - sip_blend) + 0.2),
        ],
        props_bg=[bg],
        props_fg=[fg],
        overlays=[overlays],
    )


# 6. standing-calf-cooldown (5.5s, cooldown)
def pose_standing_calf_cooldown(t: float) -> Pose:
    # Split stance facing right wall (x=900):
    # 0.00-0.38: straight back knee gastroc stretch; 0.38-0.74: bent back knee soleus stretch; 0.74-1.00: pelvic tuck hip flexor
    lean = piecewise_value(t, [(0.0, 0.2), (0.20, 1.0), (0.38, 1.0), (0.58, 0.85), (0.78, 0.35), (1.0, 0.2)])
    back_bend = piecewise_value(t, [(0.0, 0.0), (0.38, 0.0), (0.54, 1.0), (0.70, 1.0), (0.84, 0.15), (1.0, 0.0)])
    tuck = piecewise_value(t, [(0.0, 0.0), (0.70, 0.0), (0.84, 1.0), (0.94, 0.8), (1.0, 0.0)])

    pelvis = (625.0 + lean * 44.0 - back_bend * 12.0 + tuck * 16.0, 486.0 + back_bend * 34.0 - tuck * 10.0)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=6.0 + lean * 12.0 - tuck * 9.0)

    # Front leg (left, bent toward wall)
    l_hip = (pelvis[0] + 10.0, pelvis[1] + 6.0)
    l_an = (748.0, FLOOR_Y - 12.0)
    l_kn, l_an = solve_2bone_ik(l_hip, l_an, 124.0, 122.0, bend_sign=-1)
    l_toe = (l_an[0] + 44.0, FLOOR_Y - 9.0)

    # Back leg (right, heel glued to floor!)
    r_hip = (pelvis[0] - 10.0, pelvis[1] + 6.0)
    r_an = (486.0, FLOOR_Y - 12.0)
    r_kn, r_an = solve_2bone_ik(r_hip, r_an, 124.0, 122.0, bend_sign=-1)
    # In gastroc phase keep back leg nearly straight, smoothly blending into bent soleus knee
    r_kn = lerp_pt(r_kn, lerp_pt(r_hip, r_an, 0.5), 0.35 * (1.0 - back_bend))
    r_toe = (r_an[0] + 44.0, FLOOR_Y - 9.0)

    # Both hands pressed firmly & calmly against right wall (x=865)
    r_sh = (chest[0] + 8.0, chest[1] + 10.0)
    r_wr = (860.0, chest[1] + 6.0)
    r_el, r_wr = solve_2bone_ik(r_sh, r_wr, 92.0, 88.0, bend_sign=+1)

    l_sh = (chest[0] - 6.0, chest[1] + 6.0)
    l_wr = (860.0, chest[1] - 12.0)
    l_el, l_wr = solve_2bone_ik(l_sh, l_wr, 92.0, 88.0, bend_sign=+1)

    gastroc_pt = lerp_pt(r_kn, r_an, 0.34)
    soleus_pt = lerp_pt(r_kn, r_an, 0.72)
    hip_flex_pt = (r_hip[0] + 18.0, r_hip[1] + 12.0)

    glows = [
        (gastroc_pt, (28.0, 34.0), 0.90 if t < 0.44 else 0.15),
        (soleus_pt, (26.0, 32.0), 0.95 * back_bend),
        (hip_flex_pt, (32.0, 30.0), 0.95 * tuck),
    ]

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Downward heel-anchor arrow
        draw_arrow_linear(draw, (r_an[0] - 32, r_an[1] - 58), (r_an[0] - 32, r_an[1] - 4), color=CORAL)
        if back_bend > 0.35:
            draw_arrow_linear(draw, (r_kn[0] - 32, r_kn[1] - 24), (r_kn[0] + 34, r_kn[1] + 6), color=CORAL)
            draw_cue_pill(draw, (390, 330), "Bent Knee · Deep Soleus", accent=COOLDOWN_SAGE)
        elif tuck > 0.35:
            draw_arrow_arc(draw, pelvis, 58, 58, 70, 170, color=CORAL)
            draw_cue_pill(draw, (390, 330), "Gentle Pelvic Tuck · Hip", accent=COOLDOWN_SAGE)
        else:
            draw_cue_pill(draw, (390, 330), "Straight Leg · Heel Down", accent=COOLDOWN_SAGE)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        shadow_center=(620.0, FLOOR_Y + 4.0), shadow_rx=160.0,
        glows=glows,
        overlays=[overlays],
    )


# 7. goblet-squat (5.0s, strength)
def pose_goblet_squat(t: float) -> Pose:
    # 3-1-1 tempo: 0.00-0.08 tall -> 0.08-0.52 slow 3s descent -> 0.52-0.68 1s pause -> 0.68-0.92 crisp drive -> 0.92-1.00 tall
    depth = piecewise_value(t, [(0.0, 0.0), (0.08, 0.0), (0.52, 1.0), (0.68, 1.0), (0.92, 0.0), (1.0, 0.0)])
    if 0.52 <= t <= 0.68:
        u_p = (t - 0.52) / 0.16
        pulse = -0.025 * (0.5 - 0.5 * math.cos(2.0 * math.pi * u_p))
    else:
        pulse = 0.0
    d = clamp(depth + pulse, 0.0, 1.0)

    # Front-3/4 view facing slightly right
    pelvis = (610.0 - d * 54.0, 476.0 + d * 138.0)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=3.0 + d * 16.0)

    # Wide shoulder-width athletic feet planted firmly on mat
    l_hip = (pelvis[0] - 24.0, pelvis[1] + 6.0)
    r_hip = (pelvis[0] + 24.0, pelvis[1] + 6.0)
    l_an = (574.0, FLOOR_Y - 14.0)
    r_an = (676.0, FLOOR_Y - 10.0)
    l_kn, l_an = solve_2bone_ik(l_hip, l_an, 124.0, 122.0, bend_sign=-1)
    r_kn, r_an = solve_2bone_ik(r_hip, r_an, 124.0, 122.0, bend_sign=-1)
    # Slight outward knee tracking over 2nd toes
    l_kn = (l_kn[0] - d * 14.0, l_kn[1])
    r_kn = (r_kn[0] + d * 10.0, r_kn[1])
    l_toe = (l_an[0] + 40.0, FLOOR_Y - 10.0)
    r_toe = (r_an[0] + 44.0, FLOOR_Y - 6.0)

    # Elbows tucked down, hands cupping vertical dumbbell tightly at sternum
    db_pos = (chest[0] + 38.0, chest[1] + 18.0)
    l_sh = (chest[0] - 18.0, chest[1] + 8.0)
    r_sh = (chest[0] + 16.0, chest[1] + 10.0)
    l_el, l_wr = solve_2bone_ik(l_sh, (db_pos[0] - 12, db_pos[1] + 18), 80.0, 74.0, bend_sign=+1)
    r_el, r_wr = solve_2bone_ik(r_sh, (db_pos[0] + 8, db_pos[1] + 18), 80.0, 74.0, bend_sign=+1)

    def fg(draw: ImageDraw.ImageDraw) -> None:
        draw_dumbbell(draw, db_pos, vertical=True, scale=1.05)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Vertical tempo arrow beside hips
        if 0.08 <= t < 0.52:
            draw_arrow_linear(draw, (455, 455), (455, 600), color=CORAL)
        elif 0.68 <= t < 0.92:
            draw_arrow_linear(draw, (455, 600), (455, 455), color=CORAL)
        else:
            draw_arrow_linear(draw, (455, 465), (455, 590), color=TEAL, alpha=165, double_headed=True)
        draw_cue_pill(draw, (910, 305), "3s Lower · 1s Hold · 1s Up", accent=TEAL)

    r_quad = lerp_pt(r_hip, r_kn, 0.52)
    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=0.75, foot_mode="shoe", torso_width=1.32,
        shadow_center=(622.0, FLOOR_Y + 4.0), shadow_rx=125.0 + d * 18.0,
        glows=[
            (r_quad, (38.0, 32.0), 0.30 + 0.68 * d),
            (pelvis, (38.0, 34.0), 0.30 + 0.65 * d),
            (waist, (30.0, 28.0), 0.25 + 0.45 * d),
        ],
        props_fg=[fg],
        overlays=[overlays],
    )


# 8. single-leg-rdl (5.5s, strength)
def pose_single_leg_rdl(t: float) -> Pose:
    # 0.00-0.12 tall -> 0.12-0.48 slow 3s hinge into crisp T-line -> 0.48-0.68 1s hold -> 0.68-0.92 glute drive -> 0.92-1.00 tall
    hinge = piecewise_value(t, [(0.0, 0.0), (0.12, 0.0), (0.48, 1.0), (0.68, 1.0), (0.92, 0.0), (1.0, 0.0)])
    # Standing foot (right) anchored at x=640
    pelvis = (636.0 - hinge * 28.0, 476.0 + hinge * 16.0)
    lean_deg = hinge * 80.0
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=lean_deg)

    # Standing leg (right) keeps a soft ~15 deg knee bend
    r_hip = (pelvis[0] + 6.0, pelvis[1] + 6.0)
    r_an = (644.0, FLOOR_Y - 12.0)
    r_kn, r_an = solve_2bone_ik(r_hip, r_an, 124.0, 122.0, bend_sign=-1)
    r_toe = (r_an[0] + 44.0, FLOOR_Y - 8.0)

    # Rear leg (left) extends collinearly straight behind torso to form rigid T-line!
    l_hip = (pelvis[0] - 8.0, pelvis[1] + 6.0)
    rear_ang = 90.0 + hinge * 84.0  # 90 deg (down) -> 174 deg (nearly horizontal left)
    l_kn = fk_point(l_hip, rear_ang, 124.0)
    l_an = fk_point(l_kn, rear_ang + 5.0, 120.0)
    l_toe = fk_point(l_an, rear_ang - 82.0, 42.0)

    # Hanging arm holds dumbbell gliding vertically close to standing shin
    l_sh = (chest[0] - 6.0, chest[1] + 8.0)
    r_sh = (chest[0] + 8.0, chest[1] + 10.0)
    db_pos = (lerp(r_sh[0] + 10.0, 676.0, hinge), lerp(r_sh[1] + 150.0, 636.0, hinge))
    r_el, r_wr = solve_2bone_ik(r_sh, db_pos, 86.0, 82.0, bend_sign=+1)
    l_el = fk_point(l_sh, 95.0 - hinge * 12.0, 84.0)
    l_wr = fk_point(l_el, 86.0 - hinge * 8.0, 78.0)

    def fg(draw: ImageDraw.ImageDraw) -> None:
        draw_dumbbell(draw, r_wr, vertical=False, scale=0.95)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        if hinge > 0.35:
            # Horizontal teal flat-spine T-line alignment guide
            draw_dashed_line(draw, (l_an[0] - 10, pelvis[1] - 20), (head[0] + 24, pelvis[1] - 20), color=TEAL, alpha=205)
            draw_cue_pill(draw, (640, 290), "Flat Spine T-Line · Square Hips", accent=TEAL)
        else:
            draw_cue_pill(draw, (870, 310), "Soft 15° Knee · Hinge", accent=TEAL)
        # Curved hip hinge arrow
        draw_arrow_arc(draw, pelvis, 92, 92, -80, -10, color=CORAL, alpha=215)

    ham_pt = lerp_pt(r_hip, r_kn, 0.50)
    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        ponytail_swing=-hinge * 20.0,
        shadow_center=(644.0, FLOOR_Y + 4.0), shadow_rx=110.0 + hinge * 45.0,
        glows=[
            (r_hip, (38.0, 34.0), 0.30 + 0.68 * hinge),
            (ham_pt, (30.0, 42.0), 0.25 + 0.72 * hinge),
        ],
        props_fg=[fg],
        overlays=[overlays],
    )


# 9. reverse-lunge-knee-drive (5.0s, strength)
def pose_reverse_lunge_knee_drive(t: float) -> Pose:
    # 0.00-0.10 tall -> 0.10-0.42 step back 90/90 lunge -> 0.42-0.54 hold -> 0.54-0.74 drive to high knee -> 0.74-0.88 hold -> 0.88-1.00 step down
    lunge = piecewise_value(t, [(0.0, 0.0), (0.10, 0.0), (0.40, 1.0), (0.54, 1.0), (0.64, 0.0), (1.0, 0.0)])
    drive = piecewise_value(t, [(0.0, 0.0), (0.56, 0.0), (0.74, 1.0), (0.88, 1.0), (0.98, 0.0), (1.0, 0.0)])

    # Front foot (left) stays planted at x=686
    pelvis = (668.0 - lunge * 92.0 + drive * 12.0, 476.0 + lunge * 94.0 - drive * 12.0)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=3.0 + lunge * 5.0 - drive * 1.0)

    # Planted front leg (left)
    l_hip = (pelvis[0] + 6.0, pelvis[1] + 6.0)
    l_an = (686.0, FLOOR_Y - 12.0)
    l_kn, l_an = solve_2bone_ik(l_hip, l_an, 124.0, 122.0, bend_sign=-1)
    l_toe = (l_an[0] + 44.0, FLOOR_Y - 8.0)

    # Moving leg (right): unified continuous joint-angle curve from standing -> 90/90 reverse lunge -> explosive high-knee drive
    r_hip = (pelvis[0] - 6.0, pelvis[1] + 6.0)
    step_clear = 24.0 * lunge * (1.0 - lunge)
    thigh_ang = 72.0 + lunge * (97.0 - 72.0) + drive * (0.0 - 72.0)
    shin_ang = 108.0 + lunge * (184.0 - 108.0) + drive * (92.0 - 108.0) + step_clear
    toe_ang = 2.0 + lunge * (24.0 - 2.0) + drive * (-22.0 - 2.0)
    toe_len = 44.0 + lunge * (36.0 - 44.0)
    r_kn = fk_point(r_hip, thigh_ang, 124.0)
    r_an = fk_point(r_kn, shin_ang, 122.0)
    r_toe = fk_point(r_an, toe_ang, toe_len)

    # Runner arms coordinate with knee drive
    l_sh = (chest[0] - 6.0, chest[1] + 10.0)
    r_sh = (chest[0] + 6.0, chest[1] + 10.0)
    l_ua = lerp(92.0, 52.0, drive) + lunge * 16.0
    l_el = fk_point(l_sh, l_ua, 82.0)
    l_wr = fk_point(l_el, l_ua - 96.0, 76.0)
    r_ua = lerp(92.0, 134.0, drive) - lunge * 18.0
    r_el = fk_point(r_sh, r_ua, 82.0)
    r_wr = fk_point(r_el, r_ua - 78.0, 76.0)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        if lunge > 0.25:
            draw_arrow_arc(draw, (570, 675), 110, 48, 200, 340, color=TEAL, alpha=190)
            draw_cue_pill(draw, (900, 315), "90°/90° Hover · Tall Torso", accent=TEAL)
        elif drive > 0.25:
            draw_arrow_linear(draw, (r_kn[0] + 44, r_kn[1] + 62), (r_kn[0] + 44, r_kn[1] - 32), color=CORAL)
            draw_cue_pill(draw, (955, 282), "Explosive Runner Knee Drive", accent=CORAL)
        else:
            draw_cue_pill(draw, (940, 282), "Drive Through Front Heel", accent=TEAL)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        ponytail_swing=-14.0 * drive + 8.0 * lunge,
        shadow_center=(630.0 - lunge * 40.0, FLOOR_Y + 4.0), shadow_rx=110.0 + lunge * 55.0,
        glows=[
            (lerp_pt(l_hip, l_kn, 0.5), (36.0, 34.0), 0.25 + 0.70 * lunge),
            (r_hip, (34.0, 32.0), 0.25 + 0.72 * drive),
        ],
        overlays=[overlays],
    )


# 10. glute-bridge-hip-thrust (5.0s, strength)
def pose_glute_bridge_hip_thrust(t: float) -> Pose:
    # Supine on mat (head left, feet right):
    # 0.00-0.10 down -> 0.10-0.34 drive up -> 0.34-0.64 2s peak squeeze -> 0.64-0.94 3s slow lower -> 0.94-1.00 rest
    lift = piecewise_value(t, [(0.0, 0.0), (0.10, 0.0), (0.34, 1.0), (0.64, 1.0), (0.94, 0.0), (1.0, 0.0)])
    if 0.34 <= t <= 0.64:
        u_s = (t - 0.34) / 0.30
        squeeze_pulse = -0.04 * (0.5 - 0.5 * math.cos(4.0 * math.pi * u_s))
    else:
        squeeze_pulse = 0.0
    h = clamp(lift + squeeze_pulse, 0.0, 1.0)

    # Shoulders & head stay grounded on mat
    chest = (452.0, FLOOR_Y - 34.0)
    neck = (412.0, FLOOR_Y - 34.0)
    head = (370.0, FLOOR_Y - 38.0)

    # Pelvis lifts up +102px into straight shoulder-hip-knee diagonal!
    pelvis = (618.0 + h * 10.0, FLOOR_Y - 30.0 - h * 102.0)
    waist = lerp_pt(pelvis, chest, 0.44)

    # Heels planted solidly on mat at x=812
    r_hip = (pelvis[0] + 6.0, pelvis[1] + 2.0)
    l_hip = (pelvis[0] - 4.0, pelvis[1] - 4.0)
    r_an = (812.0, FLOOR_Y - 18.0)
    l_an = (800.0, FLOOR_Y - 22.0)
    r_kn, r_an = solve_2bone_ik(r_hip, r_an, 134.0, 126.0, bend_sign=-1)
    l_kn, l_an = solve_2bone_ik(l_hip, l_an, 134.0, 126.0, bend_sign=-1)
    r_toe = (r_an[0] + 44.0, FLOOR_Y - 12.0)
    l_toe = (l_an[0] + 44.0, FLOOR_Y - 16.0)

    # Hands stabilize dumbbell cleanly across anterior pelvis
    db_pos = (pelvis[0] + 8.0, pelvis[1] - 26.0)
    r_sh = (chest[0] + 4.0, chest[1] + 4.0)
    l_sh = (chest[0] - 6.0, chest[1] - 4.0)
    r_el, r_wr = solve_2bone_ik(r_sh, (db_pos[0] + 10, db_pos[1]), 92.0, 88.0, bend_sign=+1)
    l_el, l_wr = solve_2bone_ik(l_sh, (db_pos[0] - 10, db_pos[1] - 4), 92.0, 88.0, bend_sign=+1)

    def fg(draw: ImageDraw.ImageDraw) -> None:
        draw_dumbbell(draw, db_pos, vertical=False, scale=0.95)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        if h > 0.45:
            # Straight shoulder-hip-knee diagonal alignment guide
            draw_dashed_line(draw, chest, r_kn, color=TEAL, alpha=215)
            draw_cue_pill(draw, (640, 385), "Straight Line · 2s Glute Squeeze", accent=TEAL)
        else:
            draw_cue_pill(draw, (640, 385), "Ribs Knitted · Drive Heels", accent=TEAL)
        # Vertical lift/lower arrows beneath pelvis
        if 0.10 <= t < 0.34:
            draw_arrow_linear(draw, (620, 680), (620, 598), color=CORAL)
        elif 0.64 <= t < 0.94:
            draw_arrow_linear(draw, (620, 598), (620, 680), color=CORAL)

    ham_pt = lerp_pt(r_hip, r_kn, 0.48)
    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        shadow_center=(600.0, FLOOR_Y + 2.0), shadow_rx=230.0,
        glows=[
            ((pelvis[0] - 8.0, pelvis[1] + 18.0), (42.0, 34.0), 0.25 + 0.72 * h),
            (ham_pt, (34.0, 26.0), 0.20 + 0.62 * h),
        ],
        props_fg=[fg],
        overlays=[overlays],
    )


# 11. straight-leg-calf-raise (5.0s, strength)
def pose_straight_leg_calf_raise(t: float) -> Pose:
    # Standing single-leg on low step (top_y = FLOOR_Y - 56), facing right wall (x=880)
    # 0.00-0.10 neutral -> 0.10-0.36 1.5s rise (+56px) -> 0.36-0.56 1s hold -> 0.56-0.94 3s slow eccentric drop -> 0.94-1.00 neutral
    step_y = FLOOR_Y - 56.0
    elev = piecewise_value(t, [(0.0, 0.0), (0.10, 0.0), (0.36, 1.0), (0.56, 1.0), (0.94, -0.25), (1.0, 0.0)])
    rise_px = elev * 56.0

    pelvis = (690.0, 426.0 - rise_px)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=2.0)

    # Standing right leg (straight knee, forefoot on step edge x=700, heel hangs over left edge)
    r_hip = (pelvis[0] + 4.0, pelvis[1] + 6.0)
    r_an = (686.0, step_y - 12.0 - rise_px)
    r_kn = lerp_pt(r_hip, r_an, 0.50)
    r_kn = (r_kn[0] + 5.0, r_kn[1])  # non-hyperextended micro-soft straight knee
    r_toe = (728.0, step_y - 8.0)

    # Free left leg tucked neatly behind standing ankle
    l_hip = (pelvis[0] - 8.0, pelvis[1] + 6.0)
    l_kn = (l_hip[0] - 10.0, l_hip[1] + 120.0)
    l_an = (l_kn[0] - 58.0, l_kn[1] + 82.0)
    l_toe = (l_an[0] - 28.0, l_an[1] + 22.0)

    # Light fingertips on right wall (x=880)
    r_sh = (chest[0] + 8.0, chest[1] + 10.0)
    r_wr = (874.0, chest[1] + 18.0)
    r_el, r_wr = solve_2bone_ik(r_sh, r_wr, 86.0, 82.0, bend_sign=+1)
    l_sh = (chest[0] - 8.0, chest[1] + 10.0)
    l_el = fk_point(l_sh, 102.0, 84.0)
    l_wr = fk_point(l_el, 78.0, 74.0)

    calf_pt = lerp_pt(r_kn, r_an, 0.36)
    ach_pt = lerp_pt(r_kn, r_an, 0.78)
    g_int = clamp(0.40 + 0.58 * abs(elev), 0.35, 0.98)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        if 0.10 <= t < 0.36:
            draw_arrow_linear(draw, (612, 656), (612, 578), color=CORAL)
            draw_cue_pill(draw, (425, 325), "Rise Tall Over Big Toe", accent=TEAL)
        elif 0.56 <= t < 0.94:
            draw_arrow_linear(draw, (612, 578), (612, 668), color=CORAL)
            draw_cue_pill(draw, (425, 325), "3s Slow Eccentric Lower", accent=CORAL)
        else:
            draw_arrow_linear(draw, (612, 588), (612, 658), color=TEAL, alpha=170, double_headed=True)
            draw_cue_pill(draw, (425, 325), "Straight Knee · Gastroc", accent=TEAL)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        shadow_center=(715.0, step_y - 2.0), shadow_rx=58.0, shadow_ry=10.0,
        glows=[(calf_pt, (28.0, 38.0), g_int), (ach_pt, (22.0, 28.0), g_int * 0.85)],
        overlays=[overlays],
    )


# 12. bent-knee-soleus-raise (5.0s, strength)
def pose_bent_knee_soleus_raise(t: float) -> Pose:
    # Standing facing right wall (x=880), knees strictly locked at 28 deg bend while heels lift purely vertically!
    elev = piecewise_value(t, [(0.0, 0.0), (0.10, 0.0), (0.36, 1.0), (0.56, 1.0), (0.94, 0.0), (1.0, 0.0)])
    rise_px = elev * 52.0

    # Pure vertical translation of knee, hip, torso — knee bend stays 100% locked at 28 deg!
    r_toe = (722.0, FLOOR_Y - 8.0)
    r_an = (678.0, FLOOR_Y - 12.0 - rise_px)
    r_kn = (r_an[0] + 46.0, r_an[1] - 114.0)
    r_hip = (r_kn[0] - 28.0, r_kn[1] - 122.0)

    l_toe = (706.0, FLOOR_Y - 11.0)
    l_an = (664.0, FLOOR_Y - 15.0 - rise_px)
    l_kn = (l_an[0] + 46.0, l_an[1] - 114.0)
    l_hip = (l_kn[0] - 28.0, l_kn[1] - 122.0)

    pelvis = (r_hip[0] - 4.0, r_hip[1] - 4.0)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=5.0)

    # Light hand support on right wall (x=880)
    r_sh = (chest[0] + 8.0, chest[1] + 10.0)
    r_wr = (874.0, chest[1] + 12.0)
    r_el, r_wr = solve_2bone_ik(r_sh, r_wr, 86.0, 82.0, bend_sign=+1)
    l_sh = (chest[0] - 6.0, chest[1] + 6.0)
    l_wr = (874.0, chest[1] - 8.0)
    l_el, l_wr = solve_2bone_ik(l_sh, l_wr, 86.0, 82.0, bend_sign=+1)

    soleus_pt = lerp_pt(r_kn, r_an, 0.68)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Teal 28 deg locked knee arc badge
        draw_arrow_arc(draw, r_kn, 42, 42, -108, 108, color=TEAL, alpha=215, width=4, arrow_at_end=False)
        draw_cue_pill(draw, (445, 520), "28° Locked Knee", accent=TEAL)
        # Vertical heel lift arrow
        if 0.10 <= t < 0.36:
            draw_arrow_linear(draw, (612, 706), (612, 628), color=CORAL)
        elif 0.56 <= t < 0.94:
            draw_arrow_linear(draw, (612, 628), (612, 706), color=CORAL)
        else:
            draw_arrow_linear(draw, (612, 634), (612, 704), color=TEAL, alpha=170, double_headed=True)
        draw_cue_pill(draw, (445, 325), "Deep Soleus · 3s Lower", accent=CORAL)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="shoe",
        shadow_center=(696.0, FLOOR_Y + 4.0), shadow_rx=78.0,
        glows=[(soleus_pt, (28.0, 36.0), 0.35 + 0.62 * elev)],
        overlays=[overlays],
    )


# 13. banded-hip-abduction (4.5s, strength)
def pose_banded_hip_abduction(t: float) -> Pose:
    # Side-lying on mat (head left resting on bottom arm, hips stacked strictly vertical, mini-band above knees)
    lift = piecewise_value(t, [(0.0, 0.0), (0.12, 0.0), (0.38, 1.0), (0.66, 1.0), (0.94, 0.0), (1.0, 0.0)])

    pelvis = (605.0, FLOOR_Y - 46.0)
    waist = (518.0, FLOOR_Y - 46.0)
    chest = (426.0, FLOOR_Y - 50.0)
    neck = (388.0, FLOOR_Y - 52.0)
    head = (348.0, FLOOR_Y - 56.0)

    # Bottom arm bent cradling head, top hand grounded lightly in front of chest
    l_sh = (chest[0] - 4.0, chest[1] + 10.0)
    l_el = (324.0, FLOOR_Y - 26.0)
    l_wr = (344.0, FLOOR_Y - 44.0)
    r_sh = (chest[0] + 6.0, chest[1] - 12.0)
    r_el = (468.0, FLOOR_Y - 64.0)
    r_wr = (496.0, FLOOR_Y - 16.0)

    # Bottom leg (left) resting steadily on mat with slight stability bend
    l_hip = (pelvis[0] + 2.0, pelvis[1] + 12.0)
    l_kn = (l_hip[0] + 132.0, FLOOR_Y - 26.0)
    l_an = (l_kn[0] + 124.0, FLOOR_Y - 18.0)
    l_toe = (l_an[0] + 26.0, FLOOR_Y - 38.0)

    # Top leg (right) abducts smoothly 38 deg upward against woven mini-band tension!
    r_hip = (pelvis[0] + 2.0, pelvis[1] - 12.0)
    top_ang = -4.0 - lift * 36.0
    r_kn = fk_point(r_hip, top_ang, 134.0)
    r_an = fk_point(r_kn, top_ang + 3.0, 126.0)
    r_toe = fk_point(r_an, top_ang - 72.0, 42.0)

    band_l = lerp_pt(l_hip, l_kn, 0.72)
    band_r = lerp_pt(r_hip, r_kn, 0.72)

    def fg(draw: ImageDraw.ImageDraw) -> None:
        draw_mini_band(draw, band_l, band_r, tension=lift)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Vertical plumb line proving stacked hips (zero backward roll)
        draw_dashed_line(draw, (pelvis[0], 470), (pelvis[0], FLOOR_Y), color=TEAL, alpha=190)
        draw_cue_pill(draw, (465, 455), "Stacked Hips · Lead Heel", accent=TEAL)
        # Curved abduction arc arrow at outer leg
        draw_arrow_arc(draw, r_hip, 275, 275, -44, -4, color=CORAL, alpha=215, arrow_at_end=(t > 0.65), arrow_at_start=(t <= 0.65))

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=0.45, foot_mode="shoe", torso_width=1.18,
        shadow_center=(600.0, FLOOR_Y + 2.0), shadow_rx=260.0,
        glows=[((r_hip[0] + 6.0, r_hip[1] - 10.0), (40.0, 34.0), 0.30 + 0.68 * lift)],
        props_fg=[fg],
        overlays=[overlays],
    )


# 14. dead-bug (5.5s, core)
def pose_dead_bug(t: float) -> Pose:
    # Supine on mat (head left, legs right), bilateral alternating contralateral reach!
    ext_a = piecewise_value(t, [(0.0, 0.0), (0.08, 0.0), (0.28, 1.0), (0.42, 1.0), (0.54, 0.0), (1.0, 0.0)])
    ext_b = piecewise_value(t, [(0.0, 0.0), (0.54, 0.0), (0.74, 1.0), (0.88, 1.0), (0.98, 0.0), (1.0, 0.0)])

    pelvis = (625.0, FLOOR_Y - 28.0)
    waist = (545.0, FLOOR_Y - 24.0)
    chest = (465.0, FLOOR_Y - 30.0)
    neck = (424.0, FLOOR_Y - 32.0)
    head = (382.0, FLOOR_Y - 38.0)

    def bug_arm(ext: float, dx: float, dy: float) -> Tuple[Pt, Pt, Pt]:
        sh = (chest[0] + dx, chest[1] + dy)
        ang = lerp(-90.0, -172.0, ext)
        el = fk_point(sh, ang, 84.0)
        wr = fk_point(el, ang, 80.0)
        return sh, el, wr

    def bug_leg(ext: float, dx: float, dy: float) -> Tuple[Pt, Pt, Pt, Pt]:
        hip = (pelvis[0] + dx, pelvis[1] + dy)
        thigh_ang = lerp(-90.0, -10.0, ext)
        kn = fk_point(hip, thigh_ang, 126.0)
        shin_ang = lerp(0.0, -5.0, ext)
        an = fk_point(kn, shin_ang, 120.0)
        toe = fk_point(an, shin_ang - 84.0, 42.0)
        return hip, kn, an, toe

    # Diagonal A: Near (right) arm overhead + Far (left) leg extended low
    # Diagonal B: Far (left) arm overhead + Near (right) leg extended low
    r_sh, r_el, r_wr = bug_arm(ext_a, 6.0, 2.0)
    l_sh, l_el, l_wr = bug_arm(ext_b, -6.0, -6.0)
    l_hip, l_kn, l_an, l_toe = bug_leg(ext_a, -6.0, -6.0)
    r_hip, r_kn, r_an, r_toe = bug_leg(ext_b, 6.0, 2.0)

    active = max(ext_a, ext_b)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Opposing outward arrows at extending arm & leg
        if active > 0.20:
            arm_tip = r_wr if ext_a >= ext_b else l_wr
            leg_tip = l_an if ext_a >= ext_b else r_an
            draw_arrow_linear(draw, (arm_tip[0] + 44, arm_tip[1] - 32), (arm_tip[0] - 24, arm_tip[1] - 32), color=CORAL)
            draw_arrow_linear(draw, (leg_tip[0] - 48, leg_tip[1] - 38), (leg_tip[0] + 24, leg_tip[1] - 38), color=CORAL)
        # Flat low-back contact indicator against mat
        draw.line([(waist[0] - 36, FLOOR_Y - 12), (waist[0] + 36, FLOOR_Y - 12)], fill=(TEAL[0], TEAL[1], TEAL[2], 230), width=7)
        draw_cue_pill(draw, (595, 345), "Flat Low Back · Exhale Reach", accent=OCHRE)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="barefoot",
        shadow_center=(540.0, FLOOR_Y + 2.0), shadow_rx=210.0,
        glows=[(waist, (48.0, 32.0), 0.35 + 0.62 * active)],
        overlays=[overlays],
    )


# 15. side-plank-leg-lift (4.5s, core)
def pose_side_plank_leg_lift(t: float) -> Pose:
    # Forearm left on mat, feet right, hips lifted into crisp ear-to-ankle straight diagonal; top leg lifts 32 deg
    lift = piecewise_value(t, [(0.0, 0.0), (0.12, 0.0), (0.40, 1.0), (0.64, 1.0), (0.92, 0.0), (1.0, 0.0)])

    # Straight plank line from ear (382, 488) -> chest (454, 520) -> pelvis (606, 588) -> bottom ankle (866, 706)
    head = (376.0, 488.0)
    neck = (412.0, 504.0)
    chest = (452.0, 522.0)
    waist = (530.0, 557.0)
    pelvis = (608.0, 592.0)

    # Bottom forearm (left) stacked strictly under shoulder on mat
    l_sh = (chest[0] + 2.0, chest[1] + 16.0)
    l_el = (l_sh[0] - 4.0, FLOOR_Y - 18.0)
    l_wr = (l_el[0] + 74.0, FLOOR_Y - 16.0)

    # Top arm (right) balanced cleanly on top hip (or tall)
    r_sh = (chest[0] + 8.0, chest[1] - 18.0)
    r_el = (526.0, 492.0)
    r_wr = (pelvis[0] - 8.0, pelvis[1] - 24.0)

    # Bottom leg (left) straight along diagonal plank line
    l_hip = (pelvis[0] + 2.0, pelvis[1] + 12.0)
    plank_ang = angle_deg_between(l_hip, (866.0, FLOOR_Y - 18.0))
    l_kn = fk_point(l_hip, plank_ang, 134.0)
    l_an = fk_point(l_kn, plank_ang, 130.0)
    l_toe = fk_point(l_an, plank_ang - 76.0, 42.0)

    # Top leg (right) lifts smoothly 32 deg upward
    r_hip = (pelvis[0] + 2.0, pelvis[1] - 12.0)
    top_ang = plank_ang - 5.0 - lift * 31.0
    r_kn = fk_point(r_hip, top_ang, 134.0)
    r_an = fk_point(r_kn, top_ang, 130.0)
    r_toe = fk_point(r_an, top_ang - 76.0, 42.0)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Straight ear-to-ankle alignment guide
        draw_dashed_line(draw, (head[0] - 10, head[1] + 24), (l_an[0] + 10, l_an[1] + 6), color=TEAL, alpha=200)
        # Vertical up/down arrow at top ankle
        if 0.12 <= t < 0.40:
            draw_arrow_linear(draw, (r_an[0] + 40, r_an[1] + 54), (r_an[0] + 40, r_an[1] - 24), color=CORAL)
        elif 0.64 <= t < 0.92:
            draw_arrow_linear(draw, (r_an[0] + 40, r_an[1] - 24), (r_an[0] + 40, r_an[1] + 54), color=CORAL)
        draw_cue_pill(draw, (640, 350), "Waist Lifted · Ear-to-Ankle Line", accent=OCHRE)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=0.4, foot_mode="barefoot", torso_width=1.18,
        shadow_center=(635.0, FLOOR_Y + 4.0), shadow_rx=235.0,
        glows=[
            ((waist[0] - 4.0, waist[1] + 22.0), (44.0, 30.0), 0.50 + 0.45 * lift),
            ((r_hip[0] + 6.0, r_hip[1] - 10.0), (38.0, 30.0), 0.25 + 0.70 * lift),
        ],
        overlays=[overlays],
    )


# 16. bird-dog (6.0s, core)
def pose_bird_dog(t: float) -> Pose:
    # Quadruped tabletop (hands right, knees left), full bilateral alternating reach!
    ext_a = piecewise_value(t, [(0.0, 0.0), (0.08, 0.0), (0.24, 1.0), (0.46, 1.0), (0.56, 0.0), (1.0, 0.0)])
    ext_b = piecewise_value(t, [(0.0, 0.0), (0.56, 0.0), (0.72, 1.0), (0.90, 1.0), (0.98, 0.0), (1.0, 0.0)])
    active = max(ext_a, ext_b)
    breath = 0.20 * periodic_wave(t * 4.0)

    pelvis = (552.0, 558.0)
    waist = (636.0, 556.0)
    chest = (722.0, 552.0)
    neck = (764.0, 544.0)
    head = (804.0, 536.0)

    def quad_arm(ext: float, dx: float, dy: float) -> Tuple[Pt, Pt, Pt]:
        sh = (chest[0] + dx, chest[1] + dy)
        wr_ground = (sh[0] + 2.0, FLOOR_Y - 12.0)
        ground_ang = angle_deg_between(sh, wr_ground)
        ground_len = math.hypot(wr_ground[0] - sh[0], wr_ground[1] - sh[1])
        seg_len = lerp(ground_len * 0.5, 90.0, ext)
        ang = lerp(ground_ang, -3.0, ext)
        el = fk_point(sh, ang, seg_len)
        wr = fk_point(el, ang, seg_len)
        return sh, el, wr

    def quad_leg(ext: float, dx: float, dy: float) -> Tuple[Pt, Pt, Pt, Pt]:
        hip = (pelvis[0] + dx, pelvis[1] + dy)
        kn_ground = (hip[0] - 4.0, FLOOR_Y - 18.0 + dy * 0.4)
        an_ground = (kn_ground[0] - 118.0, FLOOR_Y - 16.0 + dy * 0.4)
        th_g_ang = angle_deg_between(hip, kn_ground)
        th_g_len = math.hypot(kn_ground[0] - hip[0], kn_ground[1] - hip[1])
        sh_g_ang = angle_deg_between(kn_ground, an_ground)
        sh_g_len = math.hypot(an_ground[0] - kn_ground[0], an_ground[1] - kn_ground[1])

        thigh_ang = lerp(th_g_ang, 182.0, ext)
        thigh_len = lerp(th_g_len, 134.0, ext)
        kn = fk_point(hip, thigh_ang, thigh_len)

        shin_ang = lerp(sh_g_ang, 182.0, ext)
        shin_len = lerp(sh_g_len, 122.0, ext)
        an = fk_point(kn, shin_ang, shin_len)

        toe_ang = lerp(164.0, 96.0, ext)
        toe = fk_point(an, toe_ang, 38.0)
        return hip, kn, an, toe

    # Diagonal A: Near (right) arm forward + Far (left) leg back
    # Diagonal B: Far (left) arm forward + Near (right) leg back
    r_sh, r_el, r_wr = quad_arm(ext_a, 6.0, 8.0)
    l_sh, l_el, l_wr = quad_arm(ext_b, -8.0, 0.0)
    l_hip, l_kn, l_an, l_toe = quad_leg(ext_a, -8.0, 0.0)
    r_hip, r_kn, r_an, r_toe = quad_leg(ext_b, 6.0, 8.0)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Level pelvis / flat spine horizontal alignment line
        draw_dashed_line(draw, (480, 512), (805, 512), color=TEAL, alpha=205)
        draw_cue_pill(draw, (640, 355), "Level Pelvis · 3s Hold", accent=OCHRE)
        if active > 0.25:
            arm_tip = r_wr if ext_a >= ext_b else l_wr
            leg_tip = l_an if ext_a >= ext_b else r_an
            draw_arrow_linear(draw, (arm_tip[0] - 10, arm_tip[1] - 34), (arm_tip[0] + 54, arm_tip[1] - 34), color=CORAL)
            draw_arrow_linear(draw, (leg_tip[0] + 10, leg_tip[1] - 34), (leg_tip[0] - 54, leg_tip[1] - 34), color=CORAL)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="barefoot",
        shadow_center=(630.0, FLOOR_Y + 2.0), shadow_rx=195.0,
        glows=[
            (waist, (46.0, 30.0), 0.35 + 0.55 * active + breath * 0.2),
            (pelvis, (36.0, 30.0), 0.25 + 0.65 * active),
        ],
        overlays=[overlays],
    )


# 17. single-leg-head-turns (5.0s, balance)
def pose_single_leg_head_turns(t: float) -> Pose:
    # Front view facing camera (wall_left edge softly visible on left for safety context)
    # Smooth head turn left (-1) -> center (0) -> right (+1) -> center (0), torso & hips rock steady!
    yaw = piecewise_value(
        t,
        [(0.0, 0.0), (0.08, 0.0), (0.28, -1.0), (0.48, 0.0), (0.56, 0.0), (0.76, 1.0), (0.94, 0.0), (1.0, 0.0)],
    )
    hover_bob = 9.0 * math.sin(2.0 * math.pi * t * 2.0)
    tripod_pulse = periodic_wave(t * 2.0)

    pelvis = (640.0, 474.0)
    waist = (640.0, 412.0)
    chest = (640.0, 328.0)
    neck = (640.0, 304.0)
    head = (640.0 + yaw * 5.0, 270.0)

    # Left leg (viewer's left) is sturdy single-leg stance
    l_hip = (614.0, 480.0)
    l_kn = (612.0, 598.0)
    l_an = (614.0, FLOOR_Y - 14.0)
    l_toe = (608.0, FLOOR_Y - 4.0)

    # Right leg (viewer's right) hovers cleanly off floor with gentle natural micro-balance
    r_hip = (666.0, 480.0)
    r_kn = (684.0 + yaw * 6.0, 582.0 + hover_bob * 0.5)
    r_an = (676.0 + yaw * 8.0, 656.0 + hover_bob)
    r_toe = (686.0 + yaw * 8.0, 672.0 + hover_bob)

    # Arms out subtly in athletic balance readiness (small counter-stabilizing wave)
    l_sh = (594.0, 336.0)
    l_el = (548.0, 410.0 - yaw * 6.0)
    l_wr = (518.0, 474.0 - yaw * 12.0)

    r_sh = (686.0, 336.0)
    r_el = (732.0, 410.0 + yaw * 6.0)
    r_wr = (762.0, 474.0 + yaw * 12.0)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Prominent curved horizontal gaze sweep arc above head + active gaze pointer dot
        draw_arrow_arc(
            draw, (640, 232), 118, 42, 200, 340,
            color=COBALT, alpha=215, width=5, arrow_at_end=True, arrow_at_start=True,
        )
        # Moving gaze indicator pill gliding left <-> right with head turn
        gx = 640.0 + yaw * 105.0
        gy = 192.0 + (1.0 - abs(yaw)) * -8.0
        draw.ellipse((gx - 14, gy - 14, gx + 14, gy + 14), fill=(CORAL[0], CORAL[1], CORAL[2], 235))
        draw.ellipse((gx - 22, gy - 22, gx + 22, gy + 22), outline=(CORAL[0], CORAL[1], CORAL[2], 145), width=3)

        # Level hips horizontal teal alignment line
        draw_dashed_line(draw, (535, 474), (745, 474), color=TEAL, alpha=195)

        # Glowing 3-dot Foot Tripod ring under stance foot
        rx = 42.0 + 10.0 * tripod_pulse
        ry = 14.0 + 4.0 * tripod_pulse
        draw.ellipse((l_an[0] - rx, FLOOR_Y - ry, l_an[0] + rx, FLOOR_Y + ry), outline=(CORAL[0], CORAL[1], CORAL[2], 195), width=4)
        for dx, dy in [(-18, -3), (18, -3), (0, 7)]:
            draw.ellipse((l_an[0] + dx - 6, FLOOR_Y + dy - 6, l_an[0] + dx + 6, FLOOR_Y + dy + 6), fill=(CORAL[0], CORAL[1], CORAL[2], 235))

        gaze_txt = "Look Left · Steady Hips" if yaw < -0.35 else ("Look Right · Steady Hips" if yaw > 0.35 else "Center Gaze · Foot Tripod")
        draw_cue_pill(draw, (935, 290), gaze_txt, accent=COBALT)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="none", facing_dir=0.0, foot_mode="shoe", torso_width=1.65,
        head_yaw=yaw, ponytail_swing=-yaw * 16.0,
        shadow_center=(622.0, FLOOR_Y + 4.0), shadow_rx=78.0,
        glows=[
            (l_an, (32.0, 22.0), 0.55 + 0.40 * tripod_pulse),
            (l_hip, (34.0, 30.0), 0.40 + 0.40 * abs(yaw)),
        ],
        overlays=[overlays],
    )


# 18. star-excursion-reach (5.5s, balance)
def pose_star_excursion_reach(t: float) -> Pose:
    # Perspective floor clock compass with 12 (front-right), 3 (lateral right), 6 (back-left)
    r12 = piecewise_value(t, [(0.0, 0.0), (0.08, 0.0), (0.20, 1.0), (0.28, 1.0), (0.34, 0.0), (1.0, 0.0)])
    r3 = piecewise_value(t, [(0.0, 0.0), (0.34, 0.0), (0.48, 1.0), (0.58, 1.0), (0.64, 0.0), (1.0, 0.0)])
    r6 = piecewise_value(t, [(0.0, 0.0), (0.64, 0.0), (0.76, 1.0), (0.86, 1.0), (0.94, 0.0), (1.0, 0.0)])
    squat = max(r12, r3, r6)

    center_pt = (605.0, FLOOR_Y - 8.0)
    pt_12 = (766.0, FLOOR_Y + 12.0)
    pt_3 = (822.0, FLOOR_Y - 18.0)
    pt_6 = (426.0, FLOOR_Y - 22.0)

    pelvis = (602.0 - squat * 16.0, 474.0 + squat * 64.0)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=4.0 + squat * 10.0)

    # Stance leg (left) performs controlled mini-squat tracking knee strictly over 2nd toe
    l_hip = (pelvis[0] - 12.0, pelvis[1] + 6.0)
    l_an = (600.0, FLOOR_Y - 12.0)
    l_kn, l_an = solve_2bone_ik(l_hip, l_an, 124.0, 122.0, bend_sign=-1)
    l_toe = (l_an[0] + 42.0, FLOOR_Y - 8.0)

    # Free reaching leg (right) taps 12 -> 3 -> 6 with continuous weighted target & natural forward knee flexion
    r_hip = (pelvis[0] + 14.0, pelvis[1] + 6.0)
    neutral_an = (636.0, FLOOR_Y - 44.0)
    t12 = (pt_12[0] - 28.0, pt_12[1] - 14.0)
    t3 = (pt_3[0] - 32.0, pt_3[1] - 14.0)
    t6 = (pt_6[0] + 14.0, pt_6[1] - 14.0)
    target_an = (
        neutral_an[0] + r12 * (t12[0] - neutral_an[0]) + r3 * (t3[0] - neutral_an[0]) + r6 * (t6[0] - neutral_an[0]),
        neutral_an[1] + r12 * (t12[1] - neutral_an[1]) + r3 * (t3[1] - neutral_an[1]) + r6 * (t6[1] - neutral_an[1]),
    )
    r_kn, r_an = solve_2bone_ik(r_hip, target_an, 134.0, 132.0, bend_sign=-1)
    r_toe = (r_an[0] + lerp(34.0, 22.0, r6), r_an[1] + lerp(10.0, 16.0, r6))

    # Hands on hips / subtle balance wings
    l_sh = (chest[0] - 16.0, chest[1] + 10.0)
    r_sh = (chest[0] + 16.0, chest[1] + 10.0)
    l_el = (l_sh[0] - 44.0 - squat * 16.0, l_sh[1] + 66.0)
    l_wr = (pelvis[0] - 24.0, pelvis[1] - 10.0)
    r_el = (r_sh[0] + 44.0 + squat * 16.0, r_sh[1] + 66.0)
    r_wr = (pelvis[0] + 24.0, pelvis[1] - 10.0)

    active_num = "12" if r12 > 0.25 else ("3" if r3 > 0.25 else ("6" if r6 > 0.25 else ""))

    def bg(draw: ImageDraw.ImageDraw) -> None:
        # Perspective floor clock compass
        draw.ellipse((370, FLOOR_Y - 52, 880, FLOOR_Y + 42), outline=(204, 194, 180, 210), width=3)
        font = get_fonts().marker
        for label, pt in [("12", pt_12), ("3", pt_3), ("6", pt_6)]:
            is_active = label == active_num
            col = CORAL if is_active else TEAL
            draw_dashed_line(draw, center_pt, pt, color=col, alpha=235 if is_active else 135, width=5 if is_active else 3)
            r = 24 if is_active else 20
            fill_c = (CORAL[0], CORAL[1], CORAL[2], 240) if is_active else (255, 255, 255, 230)
            txt_c = WHITE if is_active else (TEAL[0], TEAL[1], TEAL[2], 255)
            draw.ellipse((pt[0] - r, pt[1] - r, pt[0] + r, pt[1] + r), fill=fill_c, outline=(col[0], col[1], col[2], 240), width=3)
            bb = draw.textbbox((0, 0), label, font=font)
            tw, th = bb[2] - bb[0], bb[3] - bb[1]
            draw.text((pt[0] - tw / 2, pt[1] - th / 2 - bb[1]), label, fill=txt_c, font=font)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        txt = f"Light Toe Tap -> {active_num} o'clock" if active_num else "Balance Center · Knee Over 2nd Toe"
        draw_cue_pill(draw, (915, 295), txt, accent=COBALT)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=0.65, foot_mode="shoe", torso_width=1.35,
        shadow_center=(605.0, FLOOR_Y + 2.0), shadow_rx=95.0,
        glows=[
            (l_kn, (32.0, 30.0), 0.35 + 0.60 * squat),
            (l_hip, (34.0, 30.0), 0.30 + 0.55 * squat),
            (l_an, (26.0, 22.0), 0.40 + 0.45 * squat),
        ],
        props_bg=[bg],
        overlays=[overlays],
    )


# 19. cat-cow-thread-needle (6.0s, yoga)
def pose_cat_cow_thread_needle(t: float) -> Pose:
    # Quadruped (hands right, knees left):
    # 0.00-0.08 tabletop -> 0.08-0.28 Cow -> 0.28-0.48 Cat -> 0.48-0.84 Thread-the-Needle -> 0.84-1.00 tabletop
    cow = piecewise_value(t, [(0.0, 0.0), (0.06, 0.0), (0.16, 1.0), (0.24, 0.0), (1.0, 0.0)])
    cat = piecewise_value(t, [(0.0, 0.0), (0.22, 0.0), (0.33, 1.0), (0.42, 0.0), (1.0, 0.0)])
    open_sky = piecewise_value(t, [(0.0, 0.0), (0.42, 0.0), (0.54, 1.0), (0.68, 0.0), (1.0, 0.0)])
    thread = piecewise_value(t, [(0.0, 0.0), (0.58, 0.0), (0.74, 1.0), (0.86, 1.0), (0.97, 0.0), (1.0, 0.0)])
    thread_drop = thread * thread

    pelvis = (534.0, 520.0 + cow * 6.0 - cat * 10.0 - thread_drop * 14.0)
    waist = (624.0, 518.0 + cow * 34.0 - cat * 46.0 + thread_drop * 28.0)
    chest = (714.0, 514.0 - cow * 12.0 - cat * 24.0 + thread_drop * 102.0)
    neck = (754.0 - cat * 10.0 - thread_drop * 8.0, chest[1] - 12.0 - cow * 22.0 + cat * 28.0 + thread_drop * 16.0)
    head = (792.0 - cat * 18.0 - thread_drop * 12.0, neck[1] - 8.0 - cow * 24.0 + cat * 34.0 + thread_drop * 20.0)

    # Knees grounded on mat
    l_hip = (pelvis[0] - 8.0, pelvis[1] + 2.0)
    r_hip = (pelvis[0] + 6.0, pelvis[1] + 8.0)
    l_kn = (526.0, FLOOR_Y - 18.0)
    r_kn = (540.0, FLOOR_Y - 14.0)
    l_an = (406.0, FLOOR_Y - 18.0)
    r_an = (420.0, FLOOR_Y - 14.0)
    l_toe = (376.0, FLOOR_Y - 14.0)
    r_toe = (390.0, FLOOR_Y - 10.0)

    # Supporting far (left) arm planted on mat (bends slightly during Thread-the-Needle)
    l_sh = (chest[0] - 8.0, chest[1] + 2.0)
    l_wr = (720.0, FLOOR_Y - 12.0)
    l_el, l_wr = solve_2bone_ik(l_sh, l_wr, 98.0, 96.0, bend_sign=+1)

    # Near (right) arm: grounded -> opens skyward -> threads smoothly under chest across mat (single continuous curve)
    r_sh = (chest[0] + 8.0, chest[1] + 8.0)
    r_wr_g = (734.0, FLOOR_Y - 12.0)
    r_el_g, r_wr_g = solve_2bone_ik(r_sh, r_wr_g, 98.0, 96.0, bend_sign=+1)
    ua_base = angle_deg_between(r_sh, r_el_g)
    fa_base = angle_deg_between(r_el_g, r_wr_g)
    ua = ua_base + open_sky * (-56.0 - ua_base) + thread * (132.0 - ua_base)
    fa = fa_base + open_sky * (-64.0 - fa_base) + thread * (178.0 - fa_base)
    r_el = fk_point(r_sh, ua, 98.0)
    r_wr = fk_point(r_el, fa, 96.0)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        if cow > 0.25:
            draw_arrow_linear(draw, (624, 445), (624, 515), color=CORAL)
            draw_cue_pill(draw, (640, 320), "Inhale Cow · Open Chest", accent=SAGE)
        elif cat > 0.25:
            draw_arrow_linear(draw, (624, 505), (624, 420), color=CORAL)
            draw_cue_pill(draw, (640, 320), "Exhale Cat · Spread Upper Back", accent=SAGE)
        elif open_sky > 0.25 or thread > 0.20:
            draw_arrow_arc(draw, (690, 625), 95, 58, 10, 165, color=CORAL, alpha=220)
            draw_cue_pill(draw, (640, 320), "Thread-the-Needle · Thoracic Twist", accent=SAGE)
        else:
            draw_cue_pill(draw, (640, 320), "Neutral Tabletop · Smooth Breath", accent=SAGE)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="barefoot",
        chest_expand=0.4 * max(cow, thread),
        shadow_center=(600.0, FLOOR_Y + 2.0), shadow_rx=215.0,
        glows=[
            (waist, (44.0, 32.0), 0.30 + 0.65 * max(cow, cat)),
            (chest, (44.0, 36.0), 0.25 + 0.72 * max(open_sky, thread)),
        ],
        overlays=[overlays],
    )


# 20. downward-dog-pedal (5.0s, yoga)
def pose_downward_dog_pedal(t: float) -> Pose:
    # Inverted-V on mat (hands right, feet left, hips high apex): alternating slow heel press!
    pedal_r = piecewise_value(t, [(0.0, 0.0), (0.12, 0.0), (0.34, 1.0), (0.46, 1.0), (0.56, 0.0), (1.0, 0.0)])
    pedal_l = piecewise_value(t, [(0.0, 0.0), (0.56, 0.0), (0.74, 1.0), (0.88, 1.0), (0.98, 0.0), (1.0, 0.0)])

    # High hip apex with gentle breath sway
    sway = (pedal_r - pedal_l) * 8.0
    pelvis = (608.0, 342.0 + abs(sway) * 0.5)
    # Long straight spine descending cleanly to planted hands at x=880
    hand_pos = (882.0, FLOOR_Y - 12.0)
    spine_ang = angle_deg_between(pelvis, hand_pos)
    waist = fk_point(pelvis, spine_ang, 72.0)
    chest = fk_point(pelvis, spine_ang, 154.0)
    neck = fk_point(chest, spine_ang + 2.0, 24.0)
    head = fk_point(neck, spine_ang + 4.0, 34.0)

    r_sh = (chest[0] + 6.0, chest[1] + 6.0)
    l_sh = (chest[0] - 6.0, chest[1] - 4.0)
    r_wr = (884.0, FLOOR_Y - 12.0)
    l_wr = (868.0, FLOOR_Y - 16.0)
    r_el = lerp_pt(r_sh, r_wr, 0.5)
    l_el = lerp_pt(l_sh, l_wr, 0.5)

    # Legs descending left to feet around x=410
    # When pedal_r == 1: right heel presses FLAT down, left knee bends softly forward (+heel lift)!
    r_hip = (pelvis[0] + 6.0, pelvis[1] + 6.0)
    l_hip = (pelvis[0] - 6.0, pelvis[1] - 4.0)

    r_heel_y = FLOOR_Y - 12.0 - 14.0 * (1.0 - pedal_r) - 26.0 * pedal_l
    l_heel_y = FLOOR_Y - 16.0 - 14.0 * (1.0 - pedal_l) - 26.0 * pedal_r

    r_an_t = (416.0 + 16.0 * pedal_l, r_heel_y)
    l_an_t = (400.0 + 16.0 * pedal_r, l_heel_y)
    r_kn, r_an = solve_2bone_ik(r_hip, r_an_t, 184.0, 180.0, bend_sign=-1)
    l_kn, l_an = solve_2bone_ik(l_hip, l_an_t, 184.0, 180.0, bend_sign=-1)
    r_toe = (r_an[0] + 40.0, FLOOR_Y - 10.0)
    l_toe = (l_an[0] + 40.0, FLOOR_Y - 14.0)

    press_calf = lerp_pt(r_kn, r_an, 0.45) if pedal_r >= pedal_l else lerp_pt(l_kn, l_an, 0.45)
    press_an = r_an if pedal_r >= pedal_l else l_an
    press_int = max(pedal_r, pedal_l)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Downward coral arrow pressing active heel toward mat
        if press_int > 0.20:
            draw_arrow_linear(draw, (press_an[0] - 34, press_an[1] - 78), (press_an[0] - 34, FLOOR_Y - 6), color=CORAL)
        # Diagonal hip-push-back guide
        draw_arrow_linear(draw, (648, 304), (586, 260), color=TEAL, alpha=195)
        draw_cue_pill(draw, (870, 290), "Long Spine · Slow Calf Pedal", accent=SAGE)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="barefoot",
        ponytail_swing=24.0,
        shadow_center=(640.0, FLOOR_Y + 4.0), shadow_rx=250.0,
        glows=[
            (press_calf, (32.0, 44.0), 0.35 + 0.62 * press_int),
            (press_an, (26.0, 26.0), 0.30 + 0.60 * press_int),
        ],
        overlays=[overlays],
    )


# 21. low-lunge-hip-opener (5.5s, yoga)
def pose_low_lunge_hip_opener(t: float) -> Pose:
    # Kneeling half-lunge facing right on mat with soft folded knee_pad under back knee
    # 0.00-0.14 upright 90/90 -> 0.14-0.44 forward hip glide -> 0.44-0.78 float arms overhead -> 0.78-1.00 return
    glide = piecewise_value(t, [(0.0, 0.0), (0.14, 0.0), (0.44, 1.0), (0.78, 1.0), (0.96, 0.0), (1.0, 0.0)])
    arms_up = piecewise_value(t, [(0.0, 0.0), (0.40, 0.0), (0.58, 1.0), (0.78, 1.0), (0.94, 0.0), (1.0, 0.0)])
    breath = periodic_wave(t * 2.0)

    pelvis = (552.0 + glide * 64.0, 566.0 + glide * 14.0)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=-2.0 - arms_up * 4.0)

    # Back leg (left): knee cushioned on knee_pad at (474, FLOOR_Y-22), shin flat back
    l_hip = (pelvis[0] - 8.0, pelvis[1] + 6.0)
    l_kn = (474.0, FLOOR_Y - 26.0)
    l_an = (348.0, FLOOR_Y - 18.0)
    l_toe = (316.0, FLOOR_Y - 14.0)

    # Front leg (right): foot planted at x=734, knee tracks cleanly over ankle during glide
    r_hip = (pelvis[0] + 10.0, pelvis[1] + 6.0)
    r_an = (734.0, FLOOR_Y - 14.0)
    r_kn, r_an = solve_2bone_ik(r_hip, r_an, 134.0, 128.0, bend_sign=-1)
    r_toe = (r_an[0] + 44.0, FLOOR_Y - 10.0)

    # Arms rest softly on front thigh -> sweep smoothly forward & overhead into crescent arc via continuous FK
    r_sh = (chest[0] + 8.0, chest[1] + 10.0)
    l_sh = (chest[0] - 8.0, chest[1] + 6.0)

    r_wr_rest = (r_kn[0] - 12.0, r_kn[1] - 16.0)
    r_el_rest, r_wr_rest = solve_2bone_ik(r_sh, r_wr_rest, 88.0, 82.0, bend_sign=+1)
    r_ua = lerp(angle_deg_between(r_sh, r_el_rest), -76.0, arms_up)
    r_fa = lerp(angle_deg_between(r_el_rest, r_wr_rest), -96.0, arms_up)
    r_el = fk_point(r_sh, r_ua, 88.0)
    r_wr = fk_point(r_el, r_fa, 82.0)

    l_wr_rest = (r_kn[0] - 24.0, r_kn[1] - 22.0)
    l_el_rest, l_wr_rest = solve_2bone_ik(l_sh, l_wr_rest, 88.0, 82.0, bend_sign=+1)
    l_ua = lerp(angle_deg_between(l_sh, l_el_rest), -84.0, arms_up)
    l_fa = lerp(angle_deg_between(l_el_rest, l_wr_rest), -104.0, arms_up)
    l_el = fk_point(l_sh, l_ua, 88.0)
    l_wr = fk_point(l_el, l_fa, 82.0)

    psoas_pt = lerp_pt(l_hip, l_kn, 0.28)

    def bg(draw: ImageDraw.ImageDraw) -> None:
        draw_knee_pad(draw, 474.0, FLOOR_Y)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        draw_arrow_linear(draw, (504, 540), (576, 540), color=CORAL)
        if arms_up > 0.20:
            draw_arrow_arc(draw, chest, 152, 152, -15, -75, color=SAGE, alpha=195)
            draw_cue_pill(draw, (915, 315), "Crescent Reach · Open Psoas", accent=SAGE)
        else:
            draw_cue_pill(draw, (915, 315), "Tuck Tailbone · Glide Forward", accent=SAGE)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="barefoot",
        chest_expand=0.45 * arms_up * (0.6 + 0.4 * breath),
        shadow_center=(575.0, FLOOR_Y + 2.0), shadow_rx=220.0,
        glows=[(psoas_pt, (40.0, 36.0), 0.35 + 0.62 * glide)],
        props_bg=[bg],
        overlays=[overlays],
    )


# 22. reclined-figure-four (5.5s, yoga)
def pose_reclined_figure_four(t: float) -> Pose:
    # Side-3/4 supine on mat (head left, knees right):
    # 0.00-0.12 feet flat -> 0.12-0.34 cross right ankle over left thigh (dorsiflexed!) -> 0.34-0.78 draw thigh toward chest -> 0.78-1.00 release
    cross = piecewise_value(t, [(0.0, 0.0), (0.12, 0.0), (0.34, 1.0), (0.82, 1.0), (0.96, 0.0), (1.0, 0.0)])
    pull = piecewise_value(t, [(0.0, 0.0), (0.34, 0.0), (0.54, 1.0), (0.76, 1.0), (0.92, 0.0), (1.0, 0.0)])
    rock = 10.0 * math.sin(2.0 * math.pi * t * 3.0) * pull

    pelvis = (615.0, FLOOR_Y - 28.0)
    waist = (535.0, FLOOR_Y - 26.0)
    chest = (452.0, FLOOR_Y - 32.0)
    neck = (410.0, FLOOR_Y - 34.0)
    head = (368.0, FLOOR_Y - 38.0)

    # Bottom leg (left): starts planted on mat, then lifts & draws smoothly 95px toward chest!
    l_hip = (pelvis[0] - 6.0, pelvis[1] - 4.0)
    l_kn_flat = (734.0, 594.0)
    l_kn_pulled = (618.0 - rock, 512.0)
    l_kn = lerp_pt(l_kn_flat, l_kn_pulled, pull)
    l_an_flat = (818.0, FLOOR_Y - 14.0)
    l_an_pulled = (734.0 - rock, 526.0)
    l_an = lerp_pt(l_an_flat, l_an_pulled, pull)
    l_toe = (l_an[0] + 34.0, l_an[1] - 18.0 * pull + 4.0 * (1.0 - pull))

    # Crossed leg (right): ankle lands cleanly across left thigh, knee flares visibly outward into Figure-4 triangle!
    r_hip = (pelvis[0] + 8.0, pelvis[1] + 4.0)
    r_an_flat = (804.0, FLOOR_Y - 12.0)
    r_an_cross = lerp_pt(l_hip, l_kn, 0.72)  # resting over left thigh just below knee
    r_an = lerp_pt(r_an_flat, r_an_cross, cross)
    r_kn_flat = (722.0, 600.0)
    r_kn_open = (lerp(722.0, l_kn[0] + 62.0, cross), lerp(600.0, l_kn[1] + 58.0, cross))
    r_kn = lerp_pt(r_kn_flat, r_kn_open, cross)
    # Actively dorsiflexed crossed foot (knee-safe cue!)
    r_toe = (r_an[0] + 22.0 * (1.0 - cross) - 18.0 * cross, r_an[1] - 32.0 * cross + 6.0 * (1.0 - cross))

    # Hands reach & interlace behind left thigh to gently draw figure-4 inward
    l_sh = (chest[0] - 6.0, chest[1] - 4.0)
    r_sh = (chest[0] + 6.0, chest[1] + 6.0)
    clasp_pt = lerp_pt(l_hip, l_kn, 0.45)
    r_wr = lerp_pt((550.0, FLOOR_Y - 16.0), (clasp_pt[0] + 4, clasp_pt[1] + 10), pull)
    l_wr = lerp_pt((542.0, FLOOR_Y - 22.0), (clasp_pt[0] - 8, clasp_pt[1] - 6), pull)
    r_el, r_wr = solve_2bone_ik(r_sh, r_wr, 92.0, 88.0, bend_sign=+1)
    l_el, l_wr = solve_2bone_ik(l_sh, l_wr, 92.0, 88.0, bend_sign=+1)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        if pull > 0.25:
            draw_arrow_arc(draw, (640, 480), 90, 68, 290, 200, color=CORAL, alpha=220)
            draw_cue_pill(draw, (640, 355), "Foot Flexed · Knee-Safe Piriformis", accent=SAGE)
        elif cross > 0.25:
            draw_cue_pill(draw, (640, 355), "Cross Ankle · Open Outer Knee", accent=SAGE)
        else:
            draw_cue_pill(draw, (640, 355), "Head & Shoulders Heavy on Mat", accent=SAGE)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="barefoot", torso_width=1.22,
        shadow_center=(580.0, FLOOR_Y + 2.0), shadow_rx=230.0,
        glows=[
            ((r_hip[0] + 18.0, r_hip[1] + 6.0), (44.0, 38.0), 0.25 + 0.72 * pull),
        ],
        overlays=[overlays],
    )


# 23. half-splits-hamstring (5.5s, yoga)
def pose_half_splits_hamstring(t: float) -> Pose:
    # Side profile kneeling lunge -> horizontal hip glide back over back knee -> soft 10 deg front knee + toes up + flat spine
    glide = piecewise_value(t, [(0.0, 0.0), (0.14, 0.0), (0.46, 1.0), (0.74, 1.0), (0.94, 0.0), (1.0, 0.0)])
    floss = 0.06 * math.sin(2.0 * math.pi * t * 3.0) if 0.46 <= t <= 0.74 else 0.0
    g = clamp(glide + floss, 0.0, 1.0)

    # Back knee anchored at x=500; hips glide horizontally back from x=626 -> x=496!
    pelvis = (626.0 - g * 130.0, 566.0 - g * 18.0)
    waist, chest, neck, head = _standing_base_upper(pelvis, lean_deg=14.0 + g * 34.0)

    # Back leg (left) kneeling on mat
    l_hip = (pelvis[0] - 8.0, pelvis[1] + 6.0)
    l_kn = (500.0, FLOOR_Y - 18.0)
    l_an = (376.0, FLOOR_Y - 16.0)
    l_toe = (344.0, FLOOR_Y - 12.0)

    # Front leg (right): heel planted at x=756; straightens cleanly with protective 10 deg soft micro-bend & toes UP!
    r_hip = (pelvis[0] + 10.0, pelvis[1] + 6.0)
    r_an = (756.0, FLOOR_Y - 16.0)
    r_kn, r_an = solve_2bone_ik(r_hip, r_an, 152.0, 148.0, bend_sign=-1)
    # Front toes pull sharply up toward shin (dorsiflexion) during hamstring glide
    r_toe = fk_point(r_an, lerp(6.0, -76.0, g), 44.0)

    # Hands supported calmly on pair of cork yoga blocks at x=664
    block_top = (664.0, FLOOR_Y - 82.0)
    r_sh = (chest[0] + 8.0, chest[1] + 10.0)
    l_sh = (chest[0] - 8.0, chest[1] + 4.0)
    r_el, r_wr = solve_2bone_ik(r_sh, (block_top[0] + 6, block_top[1]), 96.0, 92.0, bend_sign=+1)
    l_el, l_wr = solve_2bone_ik(l_sh, (block_top[0] - 12, block_top[1] - 6), 96.0, 92.0, bend_sign=+1)

    ham_pt = lerp_pt(r_hip, r_kn, 0.52)

    def bg(draw: ImageDraw.ImageDraw) -> None:
        draw_yoga_blocks(draw, 664.0, FLOOR_Y)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # Horizontal hip glide arrow
        if 0.14 <= t < 0.46:
            draw_arrow_linear(draw, (600, 494), (506, 494), color=CORAL)
        elif 0.74 <= t < 0.94:
            draw_arrow_linear(draw, (506, 494), (600, 494), color=CORAL)
        else:
            draw_arrow_linear(draw, (514, 494), (596, 494), color=TEAL, alpha=170, double_headed=True)
        # Upward toe-flex arrow when gliding back
        if g > 0.35:
            draw_arrow_arc(draw, r_an, 52, 52, 0, -82, color=CORAL, alpha=215)
            draw_dashed_line(draw, pelvis, head, color=TEAL, alpha=205)
            draw_cue_pill(draw, (860, 325), "Flat Spine · Soft Knee · Toes Up", accent=SAGE)
        else:
            draw_cue_pill(draw, (860, 325), "Hands on Blocks · Glide Back", accent=SAGE)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="barefoot",
        shadow_center=(580.0, FLOOR_Y + 2.0), shadow_rx=230.0,
        glows=[(ham_pt, (44.0, 28.0), 0.25 + 0.72 * g)],
        props_bg=[bg],
        overlays=[overlays],
    )


# 24. legs-up-wall (6.0s, yoga)
def pose_legs_up_wall(t: float) -> Pose:
    # Supine L-posture on mat + folded bolster under pelvis, head left, legs vertical up right wall (x=920)!
    # 0.00-0.42: 4s Slow Nasal Inhale (ribcage expands + blooming breath rings + gentle ankle flex)
    # 0.42-1.00: 6s Unhurried Exhale + 6 luminous venous-return orbs gliding continuously down legs!
    inhale = piecewise_value(t, [(0.0, 0.0), (0.42, 1.0), (1.0, 0.0)])
    ankle_wave = 14.0 * math.sin(2.0 * math.pi * t)

    # Folded bolster cushions pelvis 6 inches from right wall (wall_x = 920)
    pelvis = (808.0, FLOOR_Y - 40.0)
    waist = (722.0, FLOOR_Y - 30.0 - inhale * 14.0)
    chest = (632.0, FLOOR_Y - 34.0 - inhale * 18.0)
    neck = (588.0, FLOOR_Y - 34.0)
    head = (544.0, FLOOR_Y - 38.0)

    # Palms-up relaxed arms soften softly outward with breath
    l_sh = (chest[0] - 4.0, chest[1] - 6.0)
    l_el = (566.0 - inhale * 12.0, FLOOR_Y - 76.0 - inhale * 12.0)
    l_wr = (500.0 - inhale * 18.0, FLOOR_Y - 96.0 - inhale * 18.0)

    r_sh = (chest[0] + 6.0, chest[1] + 6.0)
    r_el = (644.0 + inhale * 10.0, FLOOR_Y - 12.0)
    r_wr = (712.0 + inhale * 14.0, FLOOR_Y - 14.0)

    # Both legs resting calmly vertically up wall_right (x = 920)
    r_hip = (pelvis[0] + 6.0, pelvis[1] - 4.0)
    l_hip = (pelvis[0] - 6.0, pelvis[1] - 10.0)
    r_kn = (868.0, 496.0)
    l_kn = (856.0, 490.0)
    r_an = (894.0, 276.0)
    l_an = (882.0, 270.0)
    r_toe = fk_point(r_an, 180.0 - 10.0 + ankle_wave, 44.0)
    l_toe = fk_point(l_an, 180.0 - 10.0 - ankle_wave, 44.0)

    def bg(draw: ImageDraw.ImageDraw) -> None:
        # Folded recovery bolster cushion beneath pelvis
        draw.rounded_rectangle((752, FLOOR_Y - 30, 868, FLOOR_Y + 2), radius=12, fill=PAD_FILL, outline=PAD_EDGE, width=3)

    def overlays(draw: ImageDraw.ImageDraw) -> None:
        # 1. Blooming concentric diaphragmatic breath rings rising prominently in upper stage (y < 760)
        bx, by = 648.0, 560.0 - inhale * 16.0
        for ring_i in range(4):
            prog = (t + ring_i * 0.25) % 1.0
            rad = 26.0 + prog * 135.0
            alpha = int(175 * (1.0 - prog))
            col = SAGE if ring_i % 2 == 0 else CORAL
            draw.ellipse((bx - rad, by - rad, bx + rad, by + rad), outline=(col[0], col[1], col[2], alpha), width=5)

        # 2. Six luminous venous-return circulation orbs gliding continuously down vertical legs (y = 220 -> 670)
        for orb_i in range(6):
            p = (t * 2.0 + orb_i / 6.0) % 1.0
            oy = lerp(220.0, 665.0, p)
            ox = lerp(886.0, 822.0, p) + (14.0 if orb_i % 2 == 0 else -14.0)
            # Soft halo + bright coral/sage core
            edge_fade = math.sin(math.pi * p)
            oa = int(225 * edge_fade)
            col = CORAL if orb_i % 2 == 0 else SAGE
            draw.ellipse((ox - 20, oy - 20, ox + 20, oy + 20), fill=(col[0], col[1], col[2], int(oa * 0.32)))
            draw.ellipse((ox - 10, oy - 10, ox + 10, oy + 10), fill=(col[0], col[1], col[2], oa))

        # 3. Downward venous-return guide arrow beside elevated legs
        draw_arrow_linear(draw, (782, 260), (748, 455), color=CORAL, alpha=215)

        # 4. Breathing cadence arc gauge in upper-left studio stage
        gauge_c = (310.0, 350.0)
        draw.ellipse((gauge_c[0] - 84, gauge_c[1] - 84, gauge_c[0] + 84, gauge_c[1] + 84), fill=(255, 255, 255, 225), outline=(221, 213, 201, 255), width=3)
        fill_r = 24.0 + inhale * 50.0
        draw.ellipse(
            (gauge_c[0] - fill_r, gauge_c[1] - fill_r, gauge_c[0] + fill_r, gauge_c[1] + fill_r),
            fill=(SAGE[0], SAGE[1], SAGE[2], int(75 + 95 * inhale)),
            outline=(SAGE[0], SAGE[1], SAGE[2], 230),
            width=4,
        )
        phase_txt = "INHALE 4s" if t < 0.42 else "EXHALE 6s"
        font = get_fonts().cue
        bb = draw.textbbox((0, 0), phase_txt, font=font)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        draw.text((gauge_c[0] - tw / 2, gauge_c[1] - th / 2 - bb[1]), phase_txt, fill=INK_PRIMARY, font=font)
        draw_cue_pill(draw, (310, 466), "Venous Return · Nervous Reset", accent=SAGE)

    return Pose(
        pelvis=pelvis, waist=waist, chest=chest, neck=neck, head=head,
        l_sh=l_sh, l_el=l_el, l_wr=l_wr, r_sh=r_sh, r_el=r_el, r_wr=r_wr,
        l_hip=l_hip, l_kn=l_kn, l_an=l_an, l_toe=l_toe,
        r_hip=r_hip, r_kn=r_kn, r_an=r_an, r_toe=r_toe,
        far_side="l", facing_dir=1.0, foot_mode="barefoot",
        chest_expand=0.85 * inhale,
        shadow_center=(680.0, FLOOR_Y + 2.0), shadow_rx=195.0,
        glows=[
            ((chest[0] + 24.0, chest[1] - 6.0), (48.0, 38.0), 0.30 + 0.65 * inhale),
            ((864.0, 470.0), (34.0, 62.0), 0.35 + 0.45 * (1.0 - inhale)),
        ],
        props_bg=[bg],
        overlays=[overlays],
    )


# ---------------------------------------------------------------------------
# 6. Canonical 24-Movement Specification Registry (100% synced with routine.js)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class MovementSpec:
    slug: str
    title: str
    category: str
    loop_seconds: float
    poster_t: float
    meta_label: str
    roadmap: str
    phases: Tuple[Tuple[float, str], ...]
    pose_fn: Callable[[float], Pose]
    static_prop_fn: Optional[Callable[[ImageDraw.ImageDraw], None]] = None


def _prop_wall_left(d: ImageDraw.ImageDraw) -> None:
    draw_wall(d, "left", 405)


def _prop_wall_right_900(d: ImageDraw.ImageDraw) -> None:
    draw_wall(d, "right", 865)


def _prop_wall_right_880(d: ImageDraw.ImageDraw) -> None:
    draw_wall(d, "right", 880)


def _prop_wall_right_920_mat(d: ImageDraw.ImageDraw) -> None:
    draw_wall(d, "right", 920)
    draw_yoga_mat(d, 380, 916, FLOOR_Y)


def _prop_step_and_wall(d: ImageDraw.ImageDraw) -> None:
    draw_wall(d, "right", 880)
    draw_low_step(d, 676, 868, FLOOR_Y - 56, FLOOR_Y)


def _prop_mat_center(d: ImageDraw.ImageDraw) -> None:
    draw_yoga_mat(d, 210, 1070, FLOOR_Y)


def _prop_wall_left_subtle(d: ImageDraw.ImageDraw) -> None:
    draw_wall(d, "left", 240)


MOVEMENT_SPECS: Tuple[MovementSpec, ...] = (
    MovementSpec(
        slug="dynamic-leg-swings",
        title="Dynamic Leg Swings & Ankle Mobilization",
        category="warmup",
        loop_seconds=4.5,
        poster_t=0.30,
        meta_label="4.5s · Mobility",
        roadmap="Forward Arc -> Back Sweep -> Ankle Rock",
        phases=(
            (0.00, "1. Tall Wall Balance"),
            (0.18, "2. Smooth Forward Pendulum"),
            (0.46, "3. Controlled Rear Sweep"),
            (0.76, "4. Ankle Dorsiflexion Rock"),
        ),
        pose_fn=pose_dynamic_leg_swings,
        static_prop_fn=_prop_wall_left,
    ),
    MovementSpec(
        slug="a-march-skip",
        title="A-March to Elastic A-Skip Coordination",
        category="balance",
        loop_seconds=4.0,
        poster_t=0.25,
        meta_label="4.0s · Cadence",
        roadmap="Knee 90° -> Toes Up -> Midfoot Strike",
        phases=(
            (0.00, "1. Right Knee Drive (90°/90°)"),
            (0.26, "2. Soft Midfoot Contact"),
            (0.50, "3. Left Knee Drive + Arm Cheek"),
            (0.76, "4. Elastic Tall Cadence"),
        ),
        pose_fn=pose_a_march_skip,
    ),
    MovementSpec(
        slug="easy-base-run",
        title="Easy Conversational Base Run (Zone 2)",
        category="running",
        loop_seconds=4.0,
        poster_t=0.38,
        meta_label="4.0s · Zone 2",
        roadmap="Relaxed Arms -> Quick Light Cadence",
        phases=(
            (0.00, "1. Tall Relaxed Posture"),
            (0.34, "2. Soft Midfoot Strike Under Hip"),
            (0.68, "3. Conversational 3:3 Breathing"),
        ),
        pose_fn=pose_easy_base_run,
    ),
    MovementSpec(
        slug="tempo-stride-run",
        title="Controlled Tempo & Form Strides",
        category="running",
        loop_seconds=4.0,
        poster_t=0.32,
        meta_label="4.0s · Threshold",
        roadmap="Ankle Lean -> Elbow Drive -> Glute Push",
        phases=(
            (0.00, "1. Forward Lean From Ankles"),
            (0.34, "2. Active Rear Elbow Drive"),
            (0.68, "3. Full Hip Extension & Crisp Turnover"),
        ),
        pose_fn=pose_tempo_stride_run,
    ),
    MovementSpec(
        slug="long-run-endurance",
        title="Long-Distance Endurance & Fueling Rhythm",
        category="running",
        loop_seconds=5.5,
        poster_t=0.78,
        meta_label="5.5s · Endurance",
        roadmap="Steady Zone 2 -> 60s Walk & Sip -> Resume",
        phases=(
            (0.00, "1. Economical Zone 2 Endurance"),
            (0.30, "2. Stacked Ribs Over Pelvis"),
            (0.58, "3. 60s Scheduled Walk & Hydrate"),
            (0.88, "4. Smooth Easy Jog Resume"),
        ),
        pose_fn=pose_long_run_endurance,
    ),
    MovementSpec(
        slug="standing-calf-cooldown",
        title="Standing Calf, Soleus & Hip Decompression",
        category="cooldown",
        loop_seconds=5.5,
        poster_t=0.62,
        meta_label="5.5s · Cooldown",
        roadmap="Straight Gastroc -> Bent Soleus -> Hip Tuck",
        phases=(
            (0.00, "1. Straight Back Heel Press (Gastroc)"),
            (0.38, "2. Soft Bent Back Knee (Deep Soleus)"),
            (0.74, "3. Tall Posterior Pelvic Tuck (Hip)"),
        ),
        pose_fn=pose_standing_calf_cooldown,
        static_prop_fn=_prop_wall_right_900,
    ),
    MovementSpec(
        slug="goblet-squat",
        title="Dumbbell Goblet Squat",
        category="strength",
        loop_seconds=5.0,
        poster_t=0.54,
        meta_label="5.0s · 3-1-1",
        roadmap="3s Lower -> 1s Pause -> Crisp Stand",
        phases=(
            (0.00, "1. Tall Rack at Sternum"),
            (0.08, "2. Slow 3s Controlled Descent"),
            (0.52, "3. 1s Bottom Pause (Knees Over Toes)"),
            (0.68, "4. Drive Evenly Through Whole Foot"),
        ),
        pose_fn=pose_goblet_squat,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="single-leg-rdl",
        title="Single-Leg Romanian Deadlift (SL-RDL)",
        category="strength",
        loop_seconds=5.5,
        poster_t=0.50,
        meta_label="5.5s · Unilateral",
        roadmap="3s Hinge -> Flat T-Hold -> Glute Drive",
        phases=(
            (0.00, "1. Soft 15° Standing Knee"),
            (0.12, "2. Slow Hip Hinge + Rear Leg Extend"),
            (0.48, "3. Balanced Horizontal T-Line Hold"),
            (0.68, "4. Squeeze Standing Glute to Tall"),
        ),
        pose_fn=pose_single_leg_rdl,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="reverse-lunge-knee-drive",
        title="Reverse Lunge to Runner's Knee Drive",
        category="strength",
        loop_seconds=5.0,
        poster_t=0.76,
        meta_label="5.0s · Power",
        roadmap="Step Back -> 90/90 Hover -> Knee Drive",
        phases=(
            (0.00, "1. Tall Upright Setup"),
            (0.10, "2. Controlled Reverse Lunge (90/90)"),
            (0.54, "3. Drive Front Heel to High Knee"),
            (0.74, "4. Single-Leg Runner Balance Hold"),
        ),
        pose_fn=pose_reverse_lunge_knee_drive,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="glute-bridge-hip-thrust",
        title="Loaded Glute Bridge / Hip Thrust",
        category="strength",
        loop_seconds=5.0,
        poster_t=0.48,
        meta_label="5.0s · 1-2-3",
        roadmap="Heel Drive -> 2s Peak Squeeze -> 3s Lower",
        phases=(
            (0.00, "1. Heels Planted, Ribs Down"),
            (0.10, "2. Drive Hips to Straight Diagonal"),
            (0.34, "3. 2s Peak Glute Squeeze"),
            (0.64, "4. Slow 3s Controlled Lower"),
        ),
        pose_fn=pose_glute_bridge_hip_thrust,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="straight-leg-calf-raise",
        title="Straight-Leg Single-Leg Calf Raise",
        category="strength",
        loop_seconds=5.0,
        poster_t=0.44,
        meta_label="5.0s · Achilles",
        roadmap="Rise Tall -> 1s Peak -> 3s Slow Lower",
        phases=(
            (0.00, "1. Single Forefoot on Step"),
            (0.10, "2. Smooth Rise Over Big Toe"),
            (0.36, "3. 1s Full-Height Pause"),
            (0.56, "4. Full 3s Slow Eccentric Lower"),
        ),
        pose_fn=pose_straight_leg_calf_raise,
        static_prop_fn=_prop_step_and_wall,
    ),
    MovementSpec(
        slug="bent-knee-soleus-raise",
        title="Bent-Knee Soleus Calf Raise",
        category="strength",
        loop_seconds=5.0,
        poster_t=0.45,
        meta_label="5.0s · Soleus",
        roadmap="Lock 28° Knee -> Lift Heels -> 3s Lower",
        phases=(
            (0.00, "1. Lock 28° Athletic Knee Bend"),
            (0.10, "2. Press Heels Straight Upward"),
            (0.36, "3. 1s Deep Soleus Squeeze"),
            (0.56, "4. 3s Slow Lower (Keep Knees Bent)"),
        ),
        pose_fn=pose_bent_knee_soleus_raise,
        static_prop_fn=_prop_wall_right_880,
    ),
    MovementSpec(
        slug="banded-hip-abduction",
        title="Banded Side-Lying Hip Abduction / Clamshell",
        category="strength",
        loop_seconds=4.5,
        poster_t=0.50,
        meta_label="4.5s · Glute Med",
        roadmap="Stacked Hips -> Abduct -> 2s Hold",
        phases=(
            (0.00, "1. Stacked Vertical Side-Lying"),
            (0.12, "2. Lift Top Leg Against Band"),
            (0.38, "3. 2s Peak Glute Medius Hold"),
            (0.66, "4. Slow Controlled Lower"),
        ),
        pose_fn=pose_banded_hip_abduction,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="dead-bug",
        title="Slow Controlled Dead Bug",
        category="core",
        loop_seconds=5.5,
        poster_t=0.28,
        meta_label="5.5s · Deep Core",
        roadmap="90/90 Tabletop -> Opposite Reach -> Switch",
        phases=(
            (0.00, "1. 90/90 Tabletop, Flat Low Back"),
            (0.08, "2. Exhale: Right Arm + Left Leg Reach"),
            (0.42, "3. Return Smoothly to Center"),
            (0.54, "4. Switch: Left Arm + Right Leg Reach"),
        ),
        pose_fn=pose_dead_bug,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="side-plank-leg-lift",
        title="Side Plank with Top Leg Lift",
        category="core",
        loop_seconds=4.5,
        poster_t=0.48,
        meta_label="4.5s · Lateral Core",
        roadmap="Elbow Stacked -> Lift Top Leg -> Control",
        phases=(
            (0.00, "1. Crisp Ear-to-Ankle Side Plank"),
            (0.12, "2. Controlled Top Leg Abduction"),
            (0.40, "3. 1s Steady Waist & Hip Hold"),
            (0.64, "4. Lower Leg Without Hip Sag"),
        ),
        pose_fn=pose_side_plank_leg_lift,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="bird-dog",
        title="Quadruped Bird-Dog (3-Second Hold)",
        category="core",
        loop_seconds=6.0,
        poster_t=0.32,
        meta_label="6.0s · Anti-Rotation",
        roadmap="Tabletop -> Extend & Hold 3s -> Switch",
        phases=(
            (0.00, "1. Neutral Quadruped Tabletop"),
            (0.08, "2. Right Arm + Left Heel (3s Hold)"),
            (0.46, "3. Quiet Return to Center"),
            (0.56, "4. Switch: Left Arm + Right Heel"),
        ),
        pose_fn=pose_bird_dog,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="single-leg-head-turns",
        title="Single-Leg Stance with Head Turns",
        category="balance",
        loop_seconds=5.0,
        poster_t=0.25,
        meta_label="5.0s · Vestibular",
        roadmap="Root Tripod -> Look Left -> Center -> Right",
        phases=(
            (0.00, "1. Root Foot Tripod, Level Hips"),
            (0.08, "2. Slow Head & Gaze Turn Left"),
            (0.36, "3. Smooth Return to Center"),
            (0.54, "4. Slow Head & Gaze Turn Right"),
        ),
        pose_fn=pose_single_leg_head_turns,
        static_prop_fn=_prop_wall_left_subtle,
    ),
    MovementSpec(
        slug="star-excursion-reach",
        title="Single-Leg Star Excursion (Clock) Reaches",
        category="balance",
        loop_seconds=5.5,
        poster_t=0.56,
        meta_label="5.5s · Clock 12-3-6",
        roadmap="Mini-Squat -> Tap 12 -> Tap 3 -> Tap 6",
        phases=(
            (0.00, "1. Balanced Center Stance"),
            (0.08, "2. Reach & Tap 12 o'clock (Front)"),
            (0.34, "3. Reach & Tap 3 o'clock (Lateral)"),
            (0.64, "4. Reach & Tap 6 o'clock (Diagonal)"),
        ),
        pose_fn=pose_star_excursion_reach,
    ),
    MovementSpec(
        slug="cat-cow-thread-needle",
        title="Cat-Cow & Thread-the-Needle Flow",
        category="yoga",
        loop_seconds=6.0,
        poster_t=0.78,
        meta_label="6.0s · Thoracic",
        roadmap="Inhale Cow -> Exhale Cat -> Thread Needle",
        phases=(
            (0.00, "1. Soft Tabletop Setup"),
            (0.06, "2. Inhale Cow (Chest Lifts)"),
            (0.24, "3. Exhale Cat (Upper Back Domes)"),
            (0.42, "4. Open Skyward & Thread-the-Needle"),
        ),
        pose_fn=pose_cat_cow_thread_needle,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="downward-dog-pedal",
        title="Downward-Facing Dog with Slow Calf Pedal",
        category="yoga",
        loop_seconds=5.0,
        poster_t=0.35,
        meta_label="5.0s · Posterior",
        roadmap="Long Inverted-V -> Press Right -> Press Left",
        phases=(
            (0.00, "1. Long Spine Inverted-V"),
            (0.12, "2. Press Right Heel Down Gently"),
            (0.46, "3. Soft Breath Transition"),
            (0.56, "4. Press Left Heel Down Gently"),
        ),
        pose_fn=pose_downward_dog_pedal,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="low-lunge-hip-opener",
        title="Low Crescent Lunge (Hip-Flexor Opener)",
        category="yoga",
        loop_seconds=5.5,
        poster_t=0.60,
        meta_label="5.5s · Hip Flexor",
        roadmap="Padded Knee -> Pelvic Tuck -> Crescent Lift",
        phases=(
            (0.00, "1. Padded Back Knee (90/90)"),
            (0.14, "2. Tuck Tailbone & Glide Forward"),
            (0.44, "3. Float Arms Into Crescent Arc"),
            (0.78, "4. Lower Softly & Ease Back"),
        ),
        pose_fn=pose_low_lunge_hip_opener,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="reclined-figure-four",
        title="Reclined Figure-4 Glute & Piriformis Release",
        category="yoga",
        loop_seconds=5.5,
        poster_t=0.62,
        meta_label="5.5s · Knee-Safe",
        roadmap="Cross & Flex Foot -> Draw In -> Slow Breath",
        phases=(
            (0.00, "1. Supine Relaxed Setup"),
            (0.12, "2. Cross Ankle (Keep Foot Flexed)"),
            (0.34, "3. Draw Bottom Thigh Softly Inward"),
            (0.78, "4. Uncross & Release Gently"),
        ),
        pose_fn=pose_reclined_figure_four,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="half-splits-hamstring",
        title="Half-Splits Runner's Hamstring Glide",
        category="yoga",
        loop_seconds=5.5,
        poster_t=0.55,
        meta_label="5.5s · Hamstrings",
        roadmap="Hands on Blocks -> Glide Back -> Soft Knee",
        phases=(
            (0.00, "1. Low Lunge, Hands on Blocks"),
            (0.14, "2. Glide Hips Back + Pull Toes Up"),
            (0.46, "3. Flat Spine Gentle Hamstring Glide"),
            (0.74, "4. Smooth Forward Return"),
        ),
        pose_fn=pose_half_splits_hamstring,
        static_prop_fn=_prop_mat_center,
    ),
    MovementSpec(
        slug="legs-up-wall",
        title="Legs-Up-The-Wall (Viparita Karani)",
        category="yoga",
        loop_seconds=6.0,
        poster_t=0.38,
        meta_label="6.0s · 4-6 Breath",
        roadmap="4s Nasal Inhale -> 6s Exhale -> Venous Flow",
        phases=(
            (0.00, "1. Slow 4s Nasal Inhale (Ribs Expand)"),
            (0.42, "2. Unhurried 6s Exhale (Venous Return)"),
            (0.76, "3. Deep Parasympathetic Recovery"),
        ),
        pose_fn=pose_legs_up_wall,
        static_prop_fn=_prop_wall_right_920_mat,
    ),
)

SPECS_BY_SLUG: Dict[str, MovementSpec] = {s.slug: s for s in MOVEMENT_SPECS}


# ---------------------------------------------------------------------------
# 7. Per-Movement Video + Poster Renderer & Branded PWA Icons
# ---------------------------------------------------------------------------

def render_single_movement(slug: str, out_dir_str: str) -> Tuple[str, int, int, str]:
    """Renders 1 movement MP4 (H.264 Constrained Baseline yuv420p +faststart) and its PNG poster."""
    spec = SPECS_BY_SLUG[slug]
    out_dir = Path(out_dir_str)
    videos_dir = out_dir / "videos"
    posters_dir = videos_dir / "posters"
    videos_dir.mkdir(parents=True, exist_ok=True)
    posters_dir.mkdir(parents=True, exist_ok=True)

    mp4_target = videos_dir / f"{slug}.mp4"
    poster_target = posters_dir / f"{slug}.png"
    mp4_tmp = mp4_target.with_name(f"{mp4_target.name}.{os.getpid()}.tmp")
    poster_tmp = poster_target.with_name(f"{poster_target.name}.{os.getpid()}.tmp")

    total_frames = round(spec.loop_seconds * FPS)
    poster_idx = round(spec.poster_t * total_frames) % total_frames

    base_img = build_base_studio(
        title=spec.title,
        category=spec.category,
        meta_label=spec.meta_label,
        static_prop_fn=spec.static_prop_fn,
    )

    poster_img: Optional[Image.Image] = None

    try:
        container = av.open(
            str(mp4_tmp),
            mode="w",
            format="mp4",
            options={"movflags": "+faststart", "fflags": "+bitexact"},
        )
        try:
            stream = container.add_stream("libx264", rate=FPS)
            stream.width = OUT_W
            stream.height = OUT_H
            stream.pix_fmt = "yuv420p"
            stream.time_base = Fraction(1, FPS)
            stream.options = {
                "profile": "baseline",
                "level": "3.1",
                "crf": "23",
                "preset": "veryfast",
                "threads": "1",
                "x264-params": "deterministic=1",
            }

            for i in range(total_frames):
                t = i / total_frames
                frame_2x = base_img.copy()
                draw = ImageDraw.Draw(frame_2x, "RGBA")
                pose = spec.pose_fn(t)
                draw_athlete(draw, pose)
                draw_bottom_hud(
                    draw,
                    t=t,
                    category=spec.category,
                    phases=spec.phases,
                    roadmap=spec.roadmap,
                    phase_override=pose.phase_override,
                )
                frame_1x = frame_2x.resize((OUT_W, OUT_H), Image.Resampling.LANCZOS)
                if i == poster_idx:
                    poster_img = frame_1x.copy()

                av_frame = av.VideoFrame.from_image(frame_1x)
                av_frame.pts = i
                av_frame.time_base = Fraction(1, FPS)
                for pkt in stream.encode(av_frame):
                    container.mux(pkt)

            for pkt in stream.encode():
                container.mux(pkt)
        finally:
            container.close()

        os.replace(mp4_tmp, mp4_target)

        assert poster_img is not None
        poster_img.save(str(poster_tmp), format="PNG", optimize=True)
        os.replace(poster_tmp, poster_target)

        mp4_bytes = mp4_target.read_bytes()
        sha = hashlib.sha256(mp4_bytes).hexdigest()[:12]
        return slug, len(mp4_bytes), poster_target.stat().st_size, sha
    except BaseException:
        for tmp in (mp4_tmp, poster_tmp):
            if tmp.exists():
                tmp.unlink()
        raise


def _draw_stride50_icon(size: int, rounded: bool) -> Image.Image:
    """2x-supersampled Stride50 athletic runner + '50' terracotta PWA emblem."""
    hi = size * 2
    mode = "RGBA" if rounded else "RGB"
    bg_init = (0, 0, 0, 0) if rounded else (224, 90, 63)
    canvas = Image.new(mode, (hi, hi), bg_init)

    # Diagonal warm sunlit terracotta gradient layer
    grad = Image.new("RGBA", (hi, hi))
    gdraw = ImageDraw.Draw(grad, "RGBA")
    top_c = (234, 108, 82)   # #EA6C52 sunlit terracotta
    bot_c = (204, 72, 46)    # #CC482E rich athletic terracotta
    for y in range(hi):
        ratio = y / max(1, hi - 1)
        r = int(lerp(top_c[0], bot_c[0], ratio))
        g = int(lerp(top_c[1], bot_c[1], ratio))
        b = int(lerp(top_c[2], bot_c[2], ratio))
        gdraw.line([(0, y), (hi, y)], fill=(r, g, b, 255))

    if rounded:
        mask = Image.new("L", (hi, hi), 0)
        mdraw = ImageDraw.Draw(mask)
        rad = int(round(hi * 0.22))
        mdraw.rounded_rectangle((0, 0, hi - 1, hi - 1), radius=rad, fill=255)
        canvas.paste(grad, (0, 0), mask)
    else:
        canvas.paste(grad.convert("RGB"), (0, 0))

    draw = ImageDraw.Draw(canvas, "RGBA")
    s = hi / 512.0  # coordinate helper normalized to 512-unit artwork

    # Subtle inner rim highlight inside safe zone
    if rounded:
        pad = int(round(14 * s))
        draw.rounded_rectangle(
            (pad, pad, hi - 1 - pad, hi - 1 - pad),
            radius=int(round(hi * 0.19)),
            outline=(250, 248, 245, 58),
            width=max(2, int(round(4 * s))),
        )
    else:
        pad = int(round(16 * s))
        draw.rounded_rectangle(
            (pad, pad, hi - 1 - pad, hi - 1 - pad),
            radius=int(round(hi * 0.14)),
            outline=(250, 248, 245, 48),
            width=max(2, int(round(4 * s))),
        )

    # Dynamic curved speed arcs behind runner (warm cream-coral)
    arc_col = (253, 227, 220, 175)
    draw.arc((74 * s, 118 * s, 310 * s, 354 * s), 135, 228, fill=arc_col, width=max(3, int(round(10 * s))))
    draw.arc((106 * s, 150 * s, 294 * s, 338 * s), 145, 222, fill=(253, 227, 220, 115), width=max(2, int(round(7 * s))))

    # Stylized alabaster female runner-in-stride silhouette (solid opaque tones prevent joint overlap artifacts)
    ivory = (250, 248, 245, 255)
    ivory_soft = (252, 224, 214, 255)

    def pt(x: float, y: float) -> Pt:
        return (x * s, y * s)

    # Head & flowing ponytail
    hx, hy = pt(274, 134)
    hr = 26 * s
    # Flowing athletic ponytail arc
    draw_tapered_segment(draw, pt(248, 128), pt(214, 134), 10 * s, 7 * s, ivory_soft)
    draw_tapered_segment(draw, pt(214, 134), pt(186, 158), 7 * s, 3 * s, ivory_soft)
    # Rear arm & rear leg drawn behind torso
    draw_tapered_segment(draw, pt(248, 188), pt(196, 212), 10 * s, 8 * s, ivory_soft)
    draw_tapered_segment(draw, pt(196, 212), pt(176, 244), 8 * s, 6.5 * s, ivory_soft)
    draw_tapered_segment(draw, pt(224, 260), pt(170, 326), 15 * s, 11 * s, ivory_soft)
    draw_tapered_segment(draw, pt(170, 326), pt(118, 344), 11 * s, 7.5 * s, ivory_soft)

    # Head, torso, forward arm & high driving front leg
    draw.ellipse((hx - hr, hy - hr, hx + hr, hy + hr), fill=ivory)
    draw_tapered_segment(draw, pt(262, 172), pt(226, 260), 22 * s, 18 * s, ivory)
    draw_tapered_segment(draw, pt(258, 184), pt(302, 212), 11 * s, 9 * s, ivory)
    draw_tapered_segment(draw, pt(302, 212), pt(334, 178), 9 * s, 7 * s, ivory)
    draw_tapered_segment(draw, pt(228, 260), pt(296, 272), 16 * s, 12 * s, ivory)
    draw_tapered_segment(draw, pt(296, 272), pt(276, 352), 12 * s, 8.5 * s, ivory)
    draw_tapered_segment(draw, pt(276, 352), pt(300, 358), 8 * s, 6 * s, ivory)

    # Crisp subtle ground stride baseline
    draw.rounded_rectangle(
        (96 * s, 392 * s, 304 * s, 404 * s),
        radius=max(2, int(round(6 * s))),
        fill=(250, 248, 245, 165),
    )

    # Bold "50" Masters athletic badge in lower-right inside safe zone
    badge_font = _pick_font(FONT_BOLD_CANDIDATES, max(16, int(round(94 * s))))
    badge_box = (314 * s, 314 * s, 444 * s, 428 * s)
    draw.rounded_rectangle(
        badge_box,
        radius=max(4, int(round(26 * s))),
        fill=(31, 94, 102, 248),  # Deep Slate Teal accent badge
        outline=(250, 248, 245, 225),
        width=max(2, int(round(5 * s))),
    )
    bb = draw.textbbox((0, 0), "56", font=badge_font)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    bx = (badge_box[0] + badge_box[2] - tw) / 2.0
    by = (badge_box[1] + badge_box[3] - th) / 2.0 - bb[1]
    draw.text((bx, by), "56", fill=ivory, font=badge_font)

    out = canvas.resize((size, size), Image.Resampling.LANCZOS)
    return out if rounded else out.convert("RGB")


def generate_pwa_icons(out_dir: Path) -> List[Tuple[str, int, Tuple[int, int], str]]:
    icons_dir = out_dir / "icons"
    icons_dir.mkdir(parents=True, exist_ok=True)
    specs = [
        ("icon-192.png", 192, True),
        ("icon-512.png", 512, True),
        ("apple-touch-icon.png", 180, False),
    ]
    results: List[Tuple[str, int, Tuple[int, int], str]] = []
    for fname, dim, rounded in specs:
        target = icons_dir / fname
        tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
        try:
            im = _draw_stride50_icon(dim, rounded=rounded)
            im.save(str(tmp), format="PNG", optimize=True)
            os.replace(tmp, target)
            results.append((fname, target.stat().st_size, (im.width, im.height), im.mode))
        except BaseException:
            if tmp.exists():
                tmp.unlink()
            raise
    return results


# ---------------------------------------------------------------------------
# 8. Built-In PyAV & Pillow Media Verification (--verify)
# ---------------------------------------------------------------------------

def _parse_mp4_boxes(path: Path) -> Tuple[List[str], bool]:
    file_size = path.stat().st_size
    boxes: List[str] = []
    offset = 0
    with path.open("rb") as f:
        while offset + 8 <= file_size:
            f.seek(offset)
            hdr = f.read(8)
            if len(hdr) < 8:
                break
            size, box_type = struct.unpack(">I4s", hdr)
            if size == 1:
                ext = f.read(8)
                if len(ext) < 8:
                    raise ValueError(f"{path.name}: truncated 64-bit box header")
                size = struct.unpack(">Q", ext)[0]
                if size < 16:
                    raise ValueError(f"{path.name}: invalid 64-bit box size {size}")
            elif size == 0:
                size = file_size - offset
            elif size < 8:
                raise ValueError(f"{path.name}: invalid box size {size}")
            if offset + size > file_size:
                raise ValueError(f"{path.name}: box extends past EOF")
            boxes.append(box_type.decode("ascii", errors="replace"))
            offset += size
    return boxes, (offset == file_size)


POSE_JOINT_FIELDS: Tuple[str, ...] = (
    "pelvis", "waist", "chest", "neck", "head",
    "l_sh", "l_el", "l_wr", "r_sh", "r_el", "r_wr",
    "l_hip", "l_kn", "l_an", "l_toe", "r_hip", "r_kn", "r_an", "r_toe",
)


def _max_pose_joint_dist(a: Pose, b: Pose) -> Tuple[float, str]:
    best_d = 0.0
    best_j = POSE_JOINT_FIELDS[0]
    for j in POSE_JOINT_FIELDS:
        pa = getattr(a, j)
        pb = getattr(b, j)
        d = math.hypot(pb[0] - pa[0], pb[1] - pa[1])
        if d > best_d:
            best_d = d
            best_j = j
    return best_d, best_j


def verify_kinematic_continuity(slugs: Sequence[str], samples: int = 2000) -> List[str]:
    """Verify dense 19-joint C^0 continuity, loop-seam smoothness, and stage bounds for each slug."""
    errors: List[str] = []
    for slug in slugs:
        spec = SPECS_BY_SLUG[slug]
        poses = [spec.pose_fn(k / samples) for k in range(samples)]
        steps = [_max_pose_joint_dist(poses[k], poses[(k + 1) % samples]) for k in range(samples)]

        max_d, max_j = max(steps, key=lambda x: x[0])
        if max_d > 5.0:
            errors.append(f"{slug}: dense C^0 step discontinuity {max_d:.2f}px on {max_j} (M={samples})")

        spikes = [
            (round(k / samples, 4), round(steps[k][0], 2), steps[k][1])
            for k in range(samples)
            if steps[k][0] > 3.0
            and steps[k][0] / max(steps[(k - 1) % samples][0], steps[(k + 1) % samples][0], 0.01) > 4.0
        ]
        if spikes:
            errors.append(f"{slug}: kinematic discontinuity spike(s) at M={samples}: {spikes[:5]}")

        seam_d, seam_j = _max_pose_joint_dist(spec.pose_fn(0.0), spec.pose_fn(1.0 - 1e-7))
        if seam_d > 1.0:
            errors.append(f"{slug}: loop-seam discontinuity {seam_d:.2f}px on {seam_j}")

        n_frames = round(spec.loop_seconds * FPS)
        f_poses = [spec.pose_fn(i / n_frames) for i in range(n_frames)]
        f_steps = [_max_pose_joint_dist(f_poses[i], f_poses[(i + 1) % n_frames]) for i in range(n_frames)]
        f_spikes = [
            (i, round(f_steps[i][0], 2), f_steps[i][1])
            for i in range(n_frames)
            if f_steps[i][0] > 10.0
            and f_steps[i][0] / max(f_steps[(i - 1) % n_frames][0], f_steps[(i + 1) % n_frames][0], 0.5) > 3.5
        ]
        if f_spikes:
            errors.append(f"{slug}: frame-rate jump spike(s): {f_spikes[:5]}")

        min_x = min(getattr(p, j)[0] for p in f_poses for j in POSE_JOINT_FIELDS)
        max_x = max(getattr(p, j)[0] for p in f_poses for j in POSE_JOINT_FIELDS)
        min_y = min(getattr(p, j)[1] for p in f_poses for j in POSE_JOINT_FIELDS)
        max_y = max(getattr(p, j)[1] for p in f_poses for j in POSE_JOINT_FIELDS)
        if min_x < 40.0 or max_x > RENDER_W - 40.0 or min_y < 108.0 or max_y > 804.0:
            errors.append(
                f"{slug}: joint bounds clipped stage (x=[{min_x:.1f},{max_x:.1f}], y=[{min_y:.1f},{max_y:.1f}])"
            )
    return errors


def verify_generated_media(out_dir: Path, slugs: Sequence[str], check_icons: bool = True) -> bool:
    videos_dir = out_dir / "videos"
    posters_dir = videos_dir / "posters"
    icons_dir = out_dir / "icons"
    errors: List[str] = []
    mp4_hashes: Dict[str, str] = {}
    poster_hashes: Dict[str, str] = {}

    if slugs:
        errors.extend(verify_kinematic_continuity(slugs))

    for slug in slugs:
        spec = SPECS_BY_SLUG[slug]
        mp4_path = videos_dir / f"{slug}.mp4"
        poster_path = posters_dir / f"{slug}.png"
        if not mp4_path.is_file():
            errors.append(f"{slug}: missing MP4 at {mp4_path}")
            continue
        if not poster_path.is_file():
            errors.append(f"{slug}: missing poster at {poster_path}")
            continue

        # SHA-256 uniqueness
        mh = hashlib.sha256(mp4_path.read_bytes()).hexdigest()
        if mh in mp4_hashes:
            errors.append(f"{slug}: duplicate MP4 SHA-256 with {mp4_hashes[mh]}")
        mp4_hashes[mh] = slug

        ph = hashlib.sha256(poster_path.read_bytes()).hexdigest()
        if ph in poster_hashes:
            errors.append(f"{slug}: duplicate poster SHA-256 with {poster_hashes[ph]}")
        poster_hashes[ph] = slug

        # Faststart box check
        box_ok = True
        try:
            boxes, eof_ok = _parse_mp4_boxes(mp4_path)
        except (ValueError, OSError) as exc:
            errors.append(f"{slug}: malformed MP4 container ({exc})")
            box_ok = False
        else:
            if not eof_ok or not boxes or boxes[0] != "ftyp":
                errors.append(f"{slug}: malformed MP4 boxes {boxes}")
                box_ok = False
            elif "moov" not in boxes or "mdat" not in boxes:
                errors.append(f"{slug}: missing required MP4 moov/mdat boxes ({boxes})")
                box_ok = False
            elif boxes.index("moov") >= boxes.index("mdat"):
                errors.append(f"{slug}: moov not before mdat ({boxes})")

        # PyAV decode & 6-point motion check
        if box_ok:
            try:
                with av.open(str(mp4_path)) as c:
                    vstreams = list(c.streams.video)
                    astreams = list(c.streams.audio)
                    if len(vstreams) != 1 or len(astreams) != 0:
                        errors.append(f"{slug}: unexpected streams video={len(vstreams)} audio={len(astreams)}")
                    else:
                        vs = vstreams[0]
                        dur = float(vs.duration * vs.time_base) if (vs.duration and vs.time_base) else 0.0
                        fps = float(vs.average_rate) if vs.average_rate else 0.0
                        expected_frames = round(spec.loop_seconds * FPS)
                        if vs.codec_context.name != "h264":
                            errors.append(f"{slug}: codec={vs.codec_context.name}")
                        if "Baseline" not in (vs.codec_context.profile or ""):
                            errors.append(f"{slug}: profile={vs.codec_context.profile}")
                        if (vs.codec_context.level or 99) > 31:
                            errors.append(f"{slug}: level={vs.codec_context.level}")
                        if vs.codec_context.pix_fmt != "yuv420p":
                            errors.append(f"{slug}: pix_fmt={vs.codec_context.pix_fmt}")
                        if (vs.width, vs.height) != (OUT_W, OUT_H):
                            errors.append(f"{slug}: size={vs.width}x{vs.height}")
                        if abs(fps - FPS) > 0.05:
                            errors.append(f"{slug}: fps={fps}")
                        if abs(dur - spec.loop_seconds) > 0.15:
                            errors.append(f"{slug}: duration={dur:.3f}s expected={spec.loop_seconds:.2f}s")

                        n = vs.frames or expected_frames
                        targets = {0, n // 5, (2 * n) // 5, (3 * n) // 5, (4 * n) // 5, max(0, n - 1)}
                        kept: Dict[int, Image.Image] = {}
                        decoded = 0
                        for idx, fr in enumerate(c.decode(video=0)):
                            if idx in targets:
                                kept[idx] = fr.to_image().convert("RGB")
                            decoded += 1
                        if abs(decoded - expected_frames) > 1:
                            errors.append(f"{slug}: decoded_frames={decoded} expected={expected_frames}")
                        imgs = [kept[k] for k in sorted(kept)]
                        max_body_mean = 0.0
                        max_body_pct = 0.0
                        for i in range(len(imgs)):
                            for j in range(i + 1, len(imgs)):
                                diff = ImageChops.difference(imgs[i], imgs[j])
                                body = diff.crop((0, 0, diff.width, max(1, diff.height - 80)))
                                bm = sum(ImageStat.Stat(body).mean) / 3.0
                                bg = body.convert("L")
                                bp = (sum(bg.histogram()[9:]) / (bg.width * bg.height)) * 100.0
                                max_body_mean = max(max_body_mean, bm)
                                max_body_pct = max(max_body_pct, bp)
                        if max_body_mean < 0.25 or max_body_pct < 0.25:
                            errors.append(
                                f"{slug}: insufficient upper-stage motion (mean={max_body_mean:.4f}, changed={max_body_pct:.3f}%)"
                            )
            except (av.FFmpegError, OSError, ValueError) as exc:
                errors.append(f"{slug}: PyAV decode failed ({exc})")

        # Poster Pillow integrity
        try:
            with Image.open(poster_path) as pim:
                pim.load()
                if (pim.width, pim.height) != (OUT_W, OUT_H):
                    errors.append(f"{slug}: poster size {pim.width}x{pim.height}")
                st = ImageStat.Stat(pim.convert("RGB"))
                if (sum(st.stddev) / 3.0) < 5.0:
                    errors.append(f"{slug}: poster appears blank")
        except (OSError, ValueError) as exc:
            errors.append(f"{slug}: poster decode failed ({exc})")

    if check_icons:
        expected_icons = [
            ("icon-192.png", (192, 192), "RGBA"),
            ("icon-512.png", (512, 512), "RGBA"),
            ("apple-touch-icon.png", (180, 180), "RGB"),
        ]
        for fname, dims, mode in expected_icons:
            ip = icons_dir / fname
            if not ip.is_file():
                errors.append(f"icons: missing {fname}")
                continue
            try:
                with Image.open(ip) as iim:
                    iim.load()
                    if (iim.width, iim.height) != dims or iim.mode != mode:
                        errors.append(f"icons/{fname}: got {iim.width}x{iim.height} {iim.mode}, expected {dims} {mode}")
                    st = ImageStat.Stat(iim.convert("RGB"))
                    if (sum(st.stddev) / 3.0) < 5.0:
                        errors.append(f"icons/{fname}: icon appears blank")
            except (OSError, ValueError) as exc:
                errors.append(f"icons/{fname}: icon decode failed ({exc})")

    if errors:
        print(f"VERIFY FAILED ({len(errors)} error(s)):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return False

    print(
        f"VERIFY OK: {len(slugs)} MP4s (H.264 Constrained Baseline yuv420p 640x480 24fps +faststart, "
        f"unique SHA-256, verified upper-stage motion & C^0 kinematics), {len(slugs)} PNG posters"
        + (", 3 PWA icons" if check_icons else "")
    )
    return True


# ---------------------------------------------------------------------------
# 9. CLI Entrypoint (Python 3.12 spawn-safe ProcessPoolExecutor)
# ---------------------------------------------------------------------------

def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    repo_root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(
        description="Generate Stride50 24 movement MP4s, 24 PNG posters, and 3 PWA icons."
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=repo_root / "public",
        help="Output public directory (default: <repo_root>/public)",
    )
    parser.add_argument(
        "--only",
        type=str,
        default=None,
        help="Comma-separated list of movement slugs to generate (default: all 24)",
    )
    parser.add_argument(
        "--icons-only",
        action="store_true",
        help="Generate only the 3 PWA PNG icons",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=min(4, os.cpu_count() or 1),
        help="Parallel worker count (default: min(4, cpu_count))",
    )
    parser.add_argument(
        "--verify",
        action="store_true",
        help="Verify generated MP4s, posters, and icons with PyAV + Pillow after generation",
    )
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Skip generation and run PyAV + Pillow verification on existing assets",
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    out_dir: Path = args.out_dir.resolve()
    t0 = time.monotonic()

    only_specified = args.only is not None
    if only_specified:
        raw_slugs = [s.strip() for s in args.only.split(",") if s.strip()]
        if not raw_slugs:
            print("Error: --only must specify at least one valid movement slug.", file=sys.stderr)
            return 2
        slugs = list(dict.fromkeys(raw_slugs))
        unknown = [s for s in slugs if s not in SPECS_BY_SLUG]
        if unknown:
            print(f"Error: unknown movement slug(s): {', '.join(unknown)}", file=sys.stderr)
            return 2
    else:
        slugs = [s.slug for s in MOVEMENT_SPECS]

    if args.verify_only:
        verify_slugs = [] if args.icons_only else slugs
        ok = verify_generated_media(out_dir, verify_slugs, check_icons=(args.icons_only or not only_specified))
        return 0 if ok else 1

    if not args.icons_only:
        workers = max(1, min(args.workers, len(slugs)))
        print(f"Stride50 Media Pipeline: rendering {len(slugs)} movement videos + posters (workers={workers}) -> {out_dir}")
        results: List[Tuple[str, int, int, str]] = []
        if workers == 1 or len(slugs) == 1:
            for slug in slugs:
                results.append(render_single_movement(slug, str(out_dir)))
        else:
            ctx = multiprocessing.get_context("spawn")
            with ProcessPoolExecutor(max_workers=workers, mp_context=ctx) as pool:
                futures = [pool.submit(render_single_movement, slug, str(out_dir)) for slug in slugs]
                for fut in futures:
                    results.append(fut.result())

        total_mp4 = sum(r[1] for r in results)
        total_png = sum(r[2] for r in results)
        for slug, mp4_sz, png_sz, sha in results:
            print(f"  [ok] {slug:<26} mp4={mp4_sz/1024:5.1f}KB  poster={png_sz/1024:4.1f}KB  sha256={sha}...")
        print(
            f"Rendered {len(results)} videos ({total_mp4/1024:.1f} KB) + {len(results)} posters ({total_png/1024:.1f} KB)."
        )

    if args.icons_only or not only_specified:
        icon_results = generate_pwa_icons(out_dir)
        for fname, sz, dims, mode in icon_results:
            print(f"  [icon] {fname:<22} {dims[0]}x{dims[1]} {mode:<4} ({sz/1024:.1f} KB)")

    elapsed = time.monotonic() - t0
    print(f"Media generation complete in {elapsed:.2f}s.")

    if args.verify:
        verify_slugs = [] if args.icons_only else slugs
        ok = verify_generated_media(out_dir, verify_slugs, check_icons=(args.icons_only or not only_specified))
        return 0 if ok else 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
