import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as routine from "../../public/js/domain/routine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const ROUTINE_PATH = path.join(REPO_ROOT, "public", "js", "domain", "routine.js");
const SCRIPTS_DIR = path.join(REPO_ROOT, "scripts");
const MEDIA_SCRIPT = path.join(SCRIPTS_DIR, "generate_media.py");
const VIDEOS_DIR = path.join(REPO_ROOT, "public", "videos");
const POSTERS_DIR = path.join(REPO_ROOT, "public", "videos", "posters");
const ICONS_DIR = path.join(REPO_ROOT, "public", "icons");

const EXPECTED_SLUGS = [
  "dynamic-leg-swings",
  "a-march-skip",
  "easy-base-run",
  "tempo-stride-run",
  "long-run-endurance",
  "standing-calf-cooldown",
  "goblet-squat",
  "single-leg-rdl",
  "reverse-lunge-knee-drive",
  "glute-bridge-hip-thrust",
  "straight-leg-calf-raise",
  "bent-knee-soleus-raise",
  "banded-hip-abduction",
  "dead-bug",
  "side-plank-leg-lift",
  "bird-dog",
  "single-leg-head-turns",
  "star-excursion-reach",
  "cat-cow-thread-needle",
  "downward-dog-pedal",
  "low-lunge-hip-opener",
  "reclined-figure-four",
  "half-splits-hamstring",
  "legs-up-wall"
];

const VALID_CATEGORIES = new Set([
  "running",
  "strength",
  "core",
  "balance",
  "yoga",
  "warmup",
  "cooldown",
  "rest"
]);

const EXPECTED_DAY_IDS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const EXPECTED_DAY_ACTIVITY_COUNTS = {
  mon: 7,
  tue: 5,
  wed: 6,
  thu: 7,
  fri: 1,
  sat: 4,
  sun: 6
};

const REQUIRED_ACTIVITY_FIELDS = [
  "id",
  "order",
  "slug",
  "title",
  "category",
  "setType",
  "targetSets",
  "warnAtSet",
  "maxSafeSets",
  "repsOrDuration",
  "restSeconds",
  "postActivityRestSeconds",
  "rpeTarget",
  "estimatedSeconds",
  "runnerRationale",
  "safetyNotes",
  "formCues",
  "jointFriendlyMod",
  "progression",
  "videoUrl",
  "posterUrl",
  "optional"
];

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function parsePngInfo(filePath) {
  assert.ok(fs.existsSync(filePath), `Missing PNG file: ${filePath}`);
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= 45, `${filePath}: PNG too small (${buf.length} bytes)`);
  assert.ok(buf.subarray(0, 8).equals(PNG_SIG), `${filePath}: invalid PNG signature`);
  assert.equal(buf.readUInt32BE(8), 13, `${filePath}: invalid IHDR chunk length`);
  assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", `${filePath}: first chunk must be IHDR`);
  assert.ok(
    buf.subarray(buf.length - 12).equals(PNG_IEND),
    `${filePath}: missing or corrupt trailing IEND chunk`
  );
  return {
    size: buf.length,
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    sha256: crypto.createHash("sha256").update(buf).digest("hex")
  };
}

const PY_MEDIA_PROBE = `
import json, math, os, struct, sys
sys.dont_write_bytecode = True
import av
from PIL import Image, ImageChops, ImageStat

videos_dir, posters_dir, icons_dir, scripts_dir = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
sys.path.insert(0, scripts_dir)
import generate_media as gm

def parse_mp4_boxes(path):
    boxes = []
    file_size = os.path.getsize(path)
    offset = 0
    with open(path, "rb") as f:
        while offset + 8 <= file_size:
            f.seek(offset)
            hdr = f.read(8)
            if len(hdr) < 8:
                break
            size, box_type = struct.unpack(">I4s", hdr)
            if size == 1:
                ext = f.read(8)
                if len(ext) < 8:
                    raise ValueError(f"Truncated 64-bit box header at offset {offset}")
                size = struct.unpack(">Q", ext)[0]
                if size < 16:
                    raise ValueError(f"Invalid 64-bit box size {size} at offset {offset}")
            elif size == 0:
                size = file_size - offset
            elif size < 8:
                raise ValueError(f"Invalid box size {size} at offset {offset}")
            if offset + size > file_size:
                raise ValueError(f"Box {box_type!r} extends past EOF ({offset + size} > {file_size})")
            boxes.append((box_type.decode("ascii", errors="replace"), offset, size))
            offset += size
    return boxes, (offset == file_size)

def probe_mp4(path):
    boxes, parsed_to_eof = parse_mp4_boxes(path)
    names = [b[0] for b in boxes]
    moov_idx = names.index("moov") if "moov" in names else -1
    mdat_idx = names.index("mdat") if "mdat" in names else -1

    with av.open(path) as c:
        vstreams = list(c.streams.video)
        astreams = list(c.streams.audio)
        if not vstreams:
            return {"error": "No video stream"}
        vs = vstreams[0]
        duration = (
            float(vs.duration * vs.time_base)
            if (vs.duration is not None and vs.time_base is not None)
            else (float(c.duration / av.time_base) if c.duration is not None else 0.0)
        )
        fps = float(vs.average_rate) if vs.average_rate else 0.0
        declared_frames = vs.frames or 0

        if declared_frames >= 6:
            targets = {
                0,
                declared_frames // 5,
                (2 * declared_frames) // 5,
                (3 * declared_frames) // 5,
                (4 * declared_frames) // 5,
                declared_frames - 1,
            }
            kept = {}
            decoded = 0
            for idx, fr in enumerate(c.decode(video=0)):
                if idx in targets:
                    kept[idx] = fr.to_image().convert("RGB")
                decoded += 1
            sample_imgs = [kept[k] for k in sorted(kept)]
        else:
            all_imgs = [fr.to_image().convert("RGB") for fr in c.decode(video=0)]
            decoded = len(all_imgs)
            idxs = sorted({
                0,
                decoded // 5,
                (2 * decoded) // 5,
                (3 * decoded) // 5,
                (4 * decoded) // 5,
                max(0, decoded - 1),
            })
            sample_imgs = [all_imgs[i] for i in idxs if i < decoded]

        max_mean = 0.0
        max_changed_pct = 0.0
        max_body_mean = 0.0
        max_body_changed_pct = 0.0

        for i in range(len(sample_imgs)):
            for j in range(i + 1, len(sample_imgs)):
                diff = ImageChops.difference(sample_imgs[i], sample_imgs[j])
                mean_d = sum(ImageStat.Stat(diff).mean) / 3.0
                g = diff.convert("L")
                changed_pct = (sum(g.histogram()[9:]) / (g.width * g.height)) * 100.0
                max_mean = max(max_mean, mean_d)
                max_changed_pct = max(max_changed_pct, changed_pct)

                body_h = max(1, diff.height - 80)
                body_diff = diff.crop((0, 0, diff.width, body_h))
                b_mean = sum(ImageStat.Stat(body_diff).mean) / 3.0
                bg = body_diff.convert("L")
                b_changed_pct = (sum(bg.histogram()[9:]) / (bg.width * bg.height)) * 100.0
                max_body_mean = max(max_body_mean, b_mean)
                max_body_changed_pct = max(max_body_changed_pct, b_changed_pct)

        return {
            "firstBox": names[0] if names else None,
            "moovIndex": moov_idx,
            "mdatIndex": mdat_idx,
            "faststart": (0 <= moov_idx < mdat_idx),
            "parsedToEof": parsed_to_eof,
            "videoStreams": len(vstreams),
            "audioStreams": len(astreams),
            "codec": vs.codec_context.name,
            "profile": vs.codec_context.profile,
            "level": vs.codec_context.level,
            "pixFmt": vs.codec_context.pix_fmt,
            "width": vs.width,
            "height": vs.height,
            "fps": round(fps, 4),
            "duration": round(duration, 4),
            "decodedFrames": decoded,
            "sampledCount": len(sample_imgs),
            "maxMeanDiff": round(max_mean, 4),
            "maxChangedPct": round(max_changed_pct, 4),
            "maxBodyMeanDiff": round(max_body_mean, 4),
            "maxBodyChangedPct": round(max_body_changed_pct, 4),
        }

def probe_png(path):
    with Image.open(path) as img:
        img.load()
        rgb = img.convert("RGB")
        st = ImageStat.Stat(rgb)
        return {
            "width": img.width,
            "height": img.height,
            "mode": img.mode,
            "format": img.format,
            "avgStddev": round(sum(st.stddev) / 3.0, 4),
        }

JOINTS = [
    "pelvis", "waist", "chest", "neck", "head",
    "l_sh", "l_el", "l_wr", "r_sh", "r_el", "r_wr",
    "l_hip", "l_kn", "l_an", "l_toe", "r_hip", "r_kn", "r_an", "r_toe",
]

def max_joint_dist(a, b):
    return max((math.hypot(getattr(b, j)[0] - getattr(a, j)[0], getattr(b, j)[1] - getattr(a, j)[1]), j) for j in JOINTS)

def probe_kinematics(spec, samples=2000):
    ps = [spec.pose_fn(k / samples) for k in range(samples)]
    st = [max_joint_dist(ps[k], ps[(k + 1) % samples]) for k in range(samples)]
    max_step = max(st, key=lambda x: x[0])
    dense_spikes = [
        {"t": round(k / samples, 4), "px": round(st[k][0], 2), "joint": st[k][1]}
        for k in range(samples)
        if st[k][0] > 3.0 and st[k][0] / max(st[(k - 1) % samples][0], st[(k + 1) % samples][0], 0.01) > 4.0
    ]
    seam_eps = max_joint_dist(spec.pose_fn(0.0), spec.pose_fn(1.0 - 1e-7))

    n_frames = round(spec.loop_seconds * gm.FPS)
    fp = [spec.pose_fn(i / n_frames) for i in range(n_frames)]
    fst = [max_joint_dist(fp[i], fp[(i + 1) % n_frames]) for i in range(n_frames)]
    frame_spikes = [
        {"frame": i, "px": round(fst[i][0], 2), "joint": fst[i][1]}
        for i in range(n_frames)
        if fst[i][0] > 10.0 and fst[i][0] / max(fst[(i - 1) % n_frames][0], fst[(i + 1) % n_frames][0], 0.5) > 3.5
    ]
    min_x = min(getattr(p, j)[0] for p in fp for j in JOINTS)
    max_x = max(getattr(p, j)[0] for p in fp for j in JOINTS)
    min_y = min(getattr(p, j)[1] for p in fp for j in JOINTS)
    max_y = max(getattr(p, j)[1] for p in fp for j in JOINTS)
    return {
        "loopSeconds": spec.loop_seconds,
        "maxDenseStep": round(max_step[0], 4),
        "maxDenseJoint": max_step[1],
        "denseSpikes": dense_spikes,
        "seamEpsDist": round(seam_eps[0], 4),
        "seamEpsJoint": seam_eps[1],
        "frameSpikes": frame_spikes,
        "minX": round(min_x, 2),
        "maxX": round(max_x, 2),
        "minY": round(min_y, 2),
        "maxY": round(max_y, 2),
    }

out = {"videos": {}, "posters": {}, "icons": {}, "kinematics": {}, "specOrder": [s.slug for s in gm.MOVEMENT_SPECS]}
for spec in gm.MOVEMENT_SPECS:
    out["kinematics"][spec.slug] = probe_kinematics(spec, samples=2000)
for fname in sorted(os.listdir(videos_dir)):
    if fname.endswith(".mp4"):
        out["videos"][fname[:-4]] = probe_mp4(os.path.join(videos_dir, fname))
for fname in sorted(os.listdir(posters_dir)):
    if fname.endswith(".png"):
        out["posters"][fname[:-4]] = probe_png(os.path.join(posters_dir, fname))
for fname in sorted(os.listdir(icons_dir)):
    if fname.endswith(".png"):
        out["icons"][fname] = probe_png(os.path.join(icons_dir, fname))

print(json.dumps(out))
`;

// ---------------------------------------------------------------------------
// Suite 1: Pure ESM, Zero-DOM & Export Surface
// ---------------------------------------------------------------------------
describe("Suite 1: Pure ESM, Zero-DOM & Export Surface", () => {
  it("imports cleanly in headless Node without browser DOM globals", () => {
    assert.equal(typeof globalThis.window, "undefined");
    assert.equal(typeof globalThis.document, "undefined");
  });

  it("contains zero Node-only or DOM-only references in routine.js source", () => {
    const src = fs.readFileSync(ROUTINE_PATH, "utf8");
    assert.doesNotMatch(src, /from\s+["']node:/, "routine.js must not import node:* modules");
    assert.doesNotMatch(src, /\brequire\s*\(/, "routine.js must not use CommonJS require()");
    assert.doesNotMatch(src, /\bprocess\.(env|cwd|exit|argv|platform)\b/, "routine.js must not touch Node process");
    assert.doesNotMatch(
      src,
      /\b(window|document|localStorage|sessionStorage)\./,
      "routine.js must not reference browser DOM globals"
    );
  });

  it("exposes all required canonical exports and deep-frozen data structures", () => {
    assert.equal(typeof routine.ATHLETE_PROFILE, "object");
    assert.ok(routine.ATHLETE_PROFILE !== null);
    assert.ok(Array.isArray(routine.MOVEMENT_CATALOG));
    assert.equal(routine.MOVEMENT_CATALOG.length, 24);
    assert.equal(typeof routine.MOVEMENTS_BY_SLUG, "object");
    assert.ok(routine.MOVEMENTS_BY_SLUG !== null);
    assert.ok(!(routine.MOVEMENTS_BY_SLUG instanceof Map), "MOVEMENTS_BY_SLUG must be a plain object, not Map");
    assert.equal(Object.keys(routine.MOVEMENTS_BY_SLUG).length, 24);
    assert.equal(Object.keys(JSON.parse(JSON.stringify(routine.MOVEMENTS_BY_SLUG))).length, 24);
    assert.ok(Array.isArray(routine.WEEKLY_PLAN));
    assert.equal(routine.WEEKLY_PLAN.length, 7);
    assert.ok(Array.isArray(routine.VALID_CATEGORIES));
    assert.equal(routine.VALID_CATEGORIES.length, 8);

    assert.equal(typeof routine.getPlan, "function");
    assert.equal(typeof routine.getDayById, "function");
    assert.equal(typeof routine.getActivityById, "function");
    assert.equal(typeof routine.applyDayOrder, "function");
    assert.equal(typeof routine.getMovementBySlug, "function");

    assert.ok(Object.isFrozen(routine.ATHLETE_PROFILE));
    assert.ok(Object.isFrozen(routine.ATHLETE_PROFILE.goalDistances));
    assert.ok(Object.isFrozen(routine.MOVEMENT_CATALOG));
    assert.ok(Object.isFrozen(routine.MOVEMENT_CATALOG[0]));
    assert.ok(Object.isFrozen(routine.MOVEMENTS_BY_SLUG));
    assert.ok(Object.isFrozen(routine.WEEKLY_PLAN));
    assert.ok(Object.isFrozen(routine.WEEKLY_PLAN[0].activities[0]));
  });
});

// ---------------------------------------------------------------------------
// Suite 2: Athlete Profile & 7-Day Masters Female Runner Spacing Science
// ---------------------------------------------------------------------------
describe("Suite 2: Athlete Profile & 7-Day Masters Female Runner Spacing Science", () => {
  it("defines an accurate Masters female Half-Marathon & Marathon athlete profile", () => {
    const p = routine.ATHLETE_PROFILE;
    assert.equal(typeof p.name, "string");
    assert.ok(p.name.trim().length > 0);
    assert.equal(p.sex, "female");
    assert.ok(Array.isArray(p.goalDistances));
    assert.ok(p.goalDistances.includes("Half Marathon"));
    assert.ok(p.goalDistances.includes("Marathon"));
    assert.ok(Array.isArray(p.weeklyPillars));
    assert.equal(p.weeklyPillars.length, 6);
    for (const pillar of p.weeklyPillars) {
      assert.equal(typeof pillar, "string");
      assert.ok(pillar.trim().length > 0);
    }
    assert.ok(Array.isArray(p.coachNotes) && p.coachNotes.length >= 3);
    for (const note of p.coachNotes) {
      assert.equal(typeof note, "string");
      assert.ok(note.trim().length > 0);
    }
  });

  it("orders canonical 7 days mon..sun with dayIndex 0..6 and complete metadata", () => {
    assert.deepEqual(
      routine.WEEKLY_PLAN.map((d) => d.id),
      EXPECTED_DAY_IDS
    );
    assert.deepEqual(
      routine.WEEKLY_PLAN.map((d) => d.dayIndex),
      [0, 1, 2, 3, 4, 5, 6]
    );
    assert.deepEqual(
      routine.WEEKLY_PLAN.map((d) => d.originalDayIndex),
      [0, 1, 2, 3, 4, 5, 6]
    );
    const primaryAllowed = new Set(["running", "strength", "yoga", "rest"]);
    for (const day of routine.WEEKLY_PLAN) {
      for (const strKey of ["label", "shortLabel", "title", "subtitle", "whyTodayMatters", "coachTip", "intensityLabel", "rpeRange"]) {
        assert.equal(typeof day[strKey], "string", `${day.id}.${strKey} must be string`);
        assert.ok(day[strKey].trim().length > 0, `${day.id}.${strKey} must be non-empty`);
      }
      assert.ok(primaryAllowed.has(day.primaryCategory), `${day.id}: invalid primaryCategory ${day.primaryCategory}`);
      assert.ok(Array.isArray(day.secondaryCategories));
      for (const sc of day.secondaryCategories) {
        assert.ok(VALID_CATEGORIES.has(sc), `${day.id}: invalid secondary category ${sc}`);
      }
      assert.ok(Array.isArray(day.focusTags) && day.focusTags.length >= 2);
      assert.equal(typeof day.isRestDay, "boolean");
      assert.equal(typeof day.isRecoveryDay, "boolean");
      assert.ok(Number.isInteger(day.estimatedMinutes) && day.estimatedMinutes > 0);
    }
  });

  it("spaces Mon & Thu strength days 72h apart (>=48h) and 48h before Sat Long Run with gastroc+soleus pairing", () => {
    const strengthDays = routine.WEEKLY_PLAN.filter((d) => d.primaryCategory === "strength");
    assert.deepEqual(
      strengthDays.map((d) => d.id),
      ["mon", "thu"]
    );
    const [mon, thu] = strengthDays;
    const diff = Math.abs(thu.dayIndex - mon.dayIndex);
    const circularGap = Math.min(diff, 7 - diff);
    assert.equal(circularGap, 3, "Mon and Thu strength sessions must be 72h (3 days) apart");
    assert.ok(circularGap >= 2, "Strength sessions must be >=48h apart");

    const sat = routine.getDayById("sat");
    assert.ok(sat.dayIndex - thu.dayIndex >= 2, "Thursday strength must be >=48h before Saturday Long Run");

    assert.ok(
      mon.activities.some((a) => a.slug === "straight-leg-calf-raise"),
      "Monday must train gastrocnemius via straight-leg-calf-raise"
    );
    assert.ok(
      thu.activities.some((a) => a.slug === "bent-knee-soleus-raise"),
      "Thursday must train deep soleus via bent-knee-soleus-raise"
    );
  });

  it("schedules 3 polarized runs (Tue Easy, Wed Tempo+Strides, Sat Long Run with 60s hydration rests)", () => {
    const runDays = routine.WEEKLY_PLAN.filter((d) => d.primaryCategory === "running");
    assert.deepEqual(
      runDays.map((d) => d.id),
      ["tue", "wed", "sat"]
    );
    assert.ok(routine.getDayById("tue").activities.some((a) => a.slug === "easy-base-run"));
    assert.ok(routine.getDayById("wed").activities.some((a) => a.slug === "tempo-stride-run"));

    const longRun = routine.getActivityById("sat", "sat-3");
    assert.ok(longRun);
    assert.equal(longRun.slug, "long-run-endurance");
    assert.equal(longRun.targetSets, 4);
    assert.equal(longRun.maxSafeSets, 5);
    assert.equal(longRun.restSeconds, 60);
  });

  it("places sole Full Rest Day on Friday pre-Long Run and sole Restorative Yoga Day on Sunday post-Long Run", () => {
    const restDays = routine.WEEKLY_PLAN.filter((d) => d.isRestDay);
    assert.equal(restDays.length, 1);
    const fri = restDays[0];
    assert.equal(fri.id, "fri");
    assert.equal(fri.dayIndex, 4);
    assert.equal(fri.primaryCategory, "rest");
    assert.ok(fri.restDayConfig && typeof fri.restDayConfig === "object");
    assert.equal(typeof fri.restDayConfig.recoveryHeadline, "string");
    assert.ok(fri.restDayConfig.rationale.trim().length > 20);
    assert.equal(fri.restDayConfig.checklistItems.length, 5);

    const itemIds = new Set();
    for (const item of fri.restDayConfig.checklistItems) {
      assert.match(item.id, /^[a-z0-9-]+$/, `Checklist item id must be kebab-case: ${item.id}`);
      assert.ok(!itemIds.has(item.id), `Duplicate checklist item id: ${item.id}`);
      itemIds.add(item.id);
      assert.ok(item.label.trim().length > 0);
      assert.ok(item.detail.trim().length > 0);
    }

    for (const day of routine.WEEKLY_PLAN) {
      if (day.id !== "fri") {
        assert.equal(day.restDayConfig, null, `${day.id} must have restDayConfig: null`);
      }
    }

    assert.equal(fri.activities.length, 1);
    const friAct = fri.activities[0];
    assert.equal(friAct.id, "fri-1");
    assert.equal(friAct.slug, "legs-up-wall");
    assert.equal(friAct.optional, true);
    assert.equal(friAct.targetSets, 1);
    assert.equal(friAct.maxSafeSets, 2);
    assert.equal(friAct.restSeconds, 0);

    const recoveryDays = routine.WEEKLY_PLAN.filter((d) => d.isRecoveryDay);
    assert.equal(recoveryDays.length, 1);
    const sun = recoveryDays[0];
    assert.equal(sun.id, "sun");
    assert.equal(sun.dayIndex, 6);
    assert.equal(sun.primaryCategory, "yoga");
    assert.equal(sun.isRestDay, false);
    assert.equal(sun.activities.length, 6);
    assert.deepEqual(
      sun.activities.map((a) => a.slug),
      [
        "cat-cow-thread-needle",
        "downward-dog-pedal",
        "low-lunge-hip-opener",
        "half-splits-hamstring",
        "reclined-figure-four",
        "legs-up-wall"
      ]
    );
  });

  it("includes >=3 weekly balance/coordination days and >=2 spine-neutral core days", () => {
    const balanceDays = routine.WEEKLY_PLAN.filter((d) =>
      d.activities.some((a) => a.category === "balance")
    );
    assert.ok(balanceDays.length >= 3, `Expected >=3 balance days, got ${balanceDays.length}`);

    const coreDays = routine.WEEKLY_PLAN.filter((d) =>
      d.activities.some((a) => a.category === "core")
    );
    assert.ok(coreDays.length >= 2, `Expected >=2 core days, got ${coreDays.length}`);

    const coreSlugs = new Set(
      routine.WEEKLY_PLAN.flatMap((d) => d.activities)
        .filter((a) => a.category === "core")
        .map((a) => a.slug)
    );
    assert.deepEqual(coreSlugs, new Set(["dead-bug", "side-plank-leg-lift", "bird-dog"]));
  });
});

// ---------------------------------------------------------------------------
// Suite 3: 24-Movement Catalog & 36-Activity 1:1 Bijection, Schema & Bounds
// ---------------------------------------------------------------------------
describe("Suite 3: 24-Movement Catalog & 36-Activity 1:1 Bijection, Schema & Bounds", () => {
  it("contains the exact 24 canonical movement slugs with complete metadata and valid bounds", () => {
    assert.equal(routine.MOVEMENT_CATALOG.length, 24);
    assert.deepEqual(
      routine.MOVEMENT_CATALOG.map((m) => m.slug),
      EXPECTED_SLUGS
    );

    const seen = new Set();
    for (const m of routine.MOVEMENT_CATALOG) {
      assert.match(m.slug, /^[a-z0-9-]+$/);
      assert.ok(!seen.has(m.slug), `Duplicate slug: ${m.slug}`);
      seen.add(m.slug);
      assert.equal(routine.MOVEMENTS_BY_SLUG[m.slug], m, `MOVEMENTS_BY_SLUG reference mismatch for ${m.slug}`);

      for (const k of ["title", "targetMuscles", "equipment", "jointFriendlyMod", "progression"]) {
        assert.equal(typeof m[k], "string", `${m.slug}.${k} must be string`);
        assert.ok(m[k].trim().length > 0, `${m.slug}.${k} must be non-empty`);
      }
      assert.ok(VALID_CATEGORIES.has(m.category), `${m.slug}: invalid category ${m.category}`);
      assert.ok(Array.isArray(m.formCues) && m.formCues.length === 3, `${m.slug}: formCues must have length 3`);
      for (const cue of m.formCues) {
        assert.equal(typeof cue, "string");
        assert.ok(cue.trim().length > 0);
      }
      assert.equal(m.videoUrl, `/videos/${m.slug}.mp4`);
      assert.equal(m.posterUrl, `/videos/posters/${m.slug}.png`);
      assert.equal(typeof m.loopSeconds, "number");
      assert.ok(Number.isFinite(m.loopSeconds) && m.loopSeconds >= 4.0 && m.loopSeconds <= 6.0);
    }
    assert.equal(routine.MOVEMENTS_BY_SLUG["legs-up-wall"].category, "yoga");
  });

  it("maps all 36 weekly activity instances 1:1 with all 24 catalog movements and passes all schema bounds", () => {
    const allActivities = [];
    const seenIds = new Set();
    const referencedSlugs = new Set();

    for (const day of routine.WEEKLY_PLAN) {
      assert.equal(
        day.activities.length,
        EXPECTED_DAY_ACTIVITY_COUNTS[day.id],
        `Unexpected activity count on ${day.id}`
      );
      day.activities.forEach((a, idx) => {
        allActivities.push(a);
        assert.equal(a.order, idx + 1, `${a.id}: order must be sequential 1..N`);
        assert.equal(a.id, `${day.id}-${idx + 1}`, `${a.id}: id must follow <dayId>-<order>`);
        assert.ok(!seenIds.has(a.id), `Duplicate activity id: ${a.id}`);
        seenIds.add(a.id);

        for (const field of REQUIRED_ACTIVITY_FIELDS) {
          assert.ok(Object.hasOwn(a, field), `${a.id}: missing required field "${field}"`);
        }
        assert.equal(typeof a.targetMuscles, "string");
        assert.ok(a.targetMuscles.trim().length > 0);
        assert.equal(typeof a.equipment, "string");
        assert.ok(a.equipment.trim().length > 0);

        assert.ok(Object.hasOwn(routine.MOVEMENTS_BY_SLUG, a.slug), `${a.id}: dangling slug "${a.slug}"`);
        const mov = routine.MOVEMENTS_BY_SLUG[a.slug];
        referencedSlugs.add(a.slug);

        assert.ok(VALID_CATEGORIES.has(a.category), `${a.id}: invalid category "${a.category}"`);
        assert.ok(a.setType === "sets" || a.setType === "continuous", `${a.id}: invalid setType "${a.setType}"`);
        if (a.setType === "continuous") {
          assert.equal(a.targetSets, 1, `${a.id}: continuous activity must have targetSets === 1`);
          assert.equal(a.restSeconds, 0, `${a.id}: continuous activity must have restSeconds === 0`);
        } else {
          assert.ok(a.targetSets >= 2, `${a.id}: sets activity must have targetSets >= 2`);
          assert.ok(a.restSeconds > 0, `${a.id}: sets activity must have restSeconds > 0`);
        }

        for (const intKey of ["warnAtSet", "targetSets", "maxSafeSets", "restSeconds", "postActivityRestSeconds", "estimatedSeconds"]) {
          assert.ok(Number.isInteger(a[intKey]), `${a.id}.${intKey} must be integer`);
        }
        assert.ok(
          1 <= a.warnAtSet && a.warnAtSet <= a.targetSets && a.targetSets <= a.maxSafeSets && a.maxSafeSets <= 10,
          `${a.id}: invalid set bounds warn=${a.warnAtSet} target=${a.targetSets} max=${a.maxSafeSets}`
        );
        assert.ok(a.restSeconds >= 0 && a.restSeconds <= 600);
        assert.ok(a.postActivityRestSeconds >= 0 && a.postActivityRestSeconds <= 600);
        assert.ok(a.estimatedSeconds > 0);

        for (const strKey of ["title", "repsOrDuration", "rpeTarget", "runnerRationale", "safetyNotes", "jointFriendlyMod", "progression"]) {
          assert.equal(typeof a[strKey], "string");
          assert.ok(a[strKey].trim().length > 0, `${a.id}.${strKey} must be non-empty`);
        }
        assert.ok(Array.isArray(a.formCues) && a.formCues.length === 3);
        assert.equal(a.videoUrl, `/videos/${a.slug}.mp4`);
        assert.equal(a.videoUrl, mov.videoUrl);
        assert.equal(a.posterUrl, `/videos/posters/${a.slug}.png`);
        assert.equal(a.posterUrl, mov.posterUrl);
        assert.equal(typeof a.optional, "boolean");
      });
    }

    assert.equal(allActivities.length, 36);
    assert.equal(referencedSlugs.size, 24, "All 24 catalog movements must be used at least once");
    assert.deepEqual(referencedSlugs, new Set(EXPECTED_SLUGS));

    const optionalActs = allActivities.filter((a) => a.optional);
    assert.deepEqual(
      optionalActs.map((a) => a.id),
      ["fri-1"]
    );
    assert.equal(allActivities.length - optionalActs.length, 35);

    // Key prescribed parameters spot-checks from PROJECT.md Contract 1
    const mon3 = routine.getActivityById("mon", "mon-3");
    assert.equal(mon3.slug, "goblet-squat");
    assert.equal(mon3.targetSets, 3);
    assert.equal(mon3.maxSafeSets, 4);
    assert.equal(mon3.restSeconds, 90);

    const wed3 = routine.getActivityById("wed", "wed-3");
    assert.equal(wed3.slug, "tempo-stride-run");
    assert.equal(wed3.targetSets, 3);
    assert.equal(wed3.maxSafeSets, 4);
    assert.equal(wed3.restSeconds, 120);

    const wed4 = routine.getActivityById("wed", "wed-4");
    assert.equal(wed4.slug, "tempo-stride-run");
    assert.equal(wed4.targetSets, 4);
    assert.equal(wed4.maxSafeSets, 5);
    assert.equal(wed4.restSeconds, 60);
  });
});

// ---------------------------------------------------------------------------
// Suite 4: Helper Functions, Edge Cases & Strict Non-Mutation
// ---------------------------------------------------------------------------
describe("Suite 4: Helper Functions, Edge Cases & Strict Non-Mutation", () => {
  it("getPlan() returns profile, 7 days, and 24 exerciseLibrary items without mutating WEEKLY_PLAN", () => {
    const plan = routine.getPlan();
    assert.equal(plan.profile.sex, "female");
    assert.equal(plan.days.length, 7);
    assert.equal(plan.exerciseLibrary.length, 24);
    assert.deepEqual(
      plan.days.map((d) => d.id),
      EXPECTED_DAY_IDS
    );

    plan.days.reverse();
    assert.deepEqual(
      routine.WEEKLY_PLAN.map((d) => d.id),
      EXPECTED_DAY_IDS
    );

    const swapped = routine.getPlan(["mon", "tue", "wed", "fri", "thu", "sat", "sun"]);
    assert.deepEqual(
      swapped.days.map((d) => d.id),
      ["mon", "tue", "wed", "fri", "thu", "sat", "sun"]
    );
    assert.equal(swapped.days[3].label, "Thursday");
    assert.equal(swapped.days[3].shortLabel, "Thu");
    assert.equal(swapped.days[3].dayIndex, 3);
    assert.equal(swapped.days[3].isRestDay, true);
    assert.equal(swapped.days[4].label, "Friday");
    assert.equal(swapped.days[4].shortLabel, "Fri");
    assert.equal(swapped.days[4].dayIndex, 4);
    assert.equal(swapped.days[4].primaryCategory, "strength");
  });

  it("getDayById(), getActivityById(), and getMovementBySlug() handle valid, cross-day, invalid, and prototype keys safely", () => {
    for (const id of EXPECTED_DAY_IDS) {
      const day = routine.getDayById(id);
      assert.ok(day);
      assert.equal(day.id, id);
    }
    for (const bad of ["funday", "MON", "", null, undefined, 123, "constructor", "__proto__", "toString"]) {
      assert.equal(routine.getDayById(bad), null);
      assert.equal(routine.getMovementBySlug(bad), null);
    }

    assert.equal(routine.getActivityById("mon", "mon-3")?.slug, "goblet-squat");
    assert.equal(routine.getActivityById("fri", "fri-1")?.slug, "legs-up-wall");
    assert.equal(routine.getActivityById("sat", "sat-3")?.slug, "long-run-endurance");
    assert.equal(routine.getActivityById("sun", "sun-6")?.slug, "legs-up-wall");

    // Cross-day lookup MUST return null
    assert.equal(routine.getActivityById("mon", "tue-1"), null);
    assert.equal(routine.getActivityById("fri", "sun-6"), null);
    assert.equal(routine.getActivityById("mon", "unknown"), null);
    assert.equal(routine.getActivityById("unknown", "mon-1"), null);
    assert.equal(routine.getActivityById(null, "mon-1"), null);
    assert.equal(routine.getActivityById("mon", null), null);

    assert.equal(routine.getMovementBySlug("goblet-squat")?.title, "Dumbbell Goblet Squat");
  });

  it("applyDayOrder() handles swaps, reverses, nulls, partials, duplicates, unknown IDs, and never mutates inputs", () => {
    const sourceDays = [...routine.WEEKLY_PLAN];
    const swapOrder = ["tue", "mon", "wed", "thu", "fri", "sat", "sun"];
    const orderCopy = [...swapOrder];

    const swapped = routine.applyDayOrder(sourceDays, swapOrder);
    assert.notEqual(swapped, sourceDays);
    assert.deepEqual(
      swapped.map((d) => d.id),
      swapOrder
    );
    assert.deepEqual(
      swapped.map((d) => d.dayIndex),
      [0, 1, 2, 3, 4, 5, 6]
    );
    assert.deepEqual(
      sourceDays.map((d) => d.id),
      EXPECTED_DAY_IDS
    );
    assert.deepEqual(swapOrder, orderCopy);

    // Reverse
    const rev = routine.applyDayOrder(routine.WEEKLY_PLAN, [...EXPECTED_DAY_IDS].reverse());
    assert.deepEqual(
      rev.map((d) => d.id),
      ["sun", "sat", "fri", "thu", "wed", "tue", "mon"]
    );

    // Null / undefined / empty / non-array
    for (const fallbackArg of [null, undefined, [], "mon", {}]) {
      const out = routine.applyDayOrder(routine.WEEKLY_PLAN, fallbackArg);
      assert.deepEqual(
        out.map((d) => d.id),
        EXPECTED_DAY_IDS
      );
    }

    // Partial order preserves all remaining days in canonical relative order
    const partial = routine.applyDayOrder(routine.WEEKLY_PLAN, ["sat", "mon"]);
    assert.deepEqual(
      partial.map((d) => d.id),
      ["sat", "mon", "tue", "wed", "thu", "fri", "sun"]
    );

    // Duplicates deduplicated cleanly
    const dupes = routine.applyDayOrder(routine.WEEKLY_PLAN, ["thu", "thu", "mon", "thu"]);
    assert.deepEqual(
      dupes.map((d) => d.id),
      ["thu", "mon", "tue", "wed", "fri", "sat", "sun"]
    );

    // Unknown / non-string / prototype keys ignored
    const noisy = routine.applyDayOrder(routine.WEEKLY_PLAN, [
      "bogus",
      null,
      42,
      "__proto__",
      "constructor",
      "fri",
      "unknown",
      "mon"
    ]);
    assert.deepEqual(
      noisy.map((d) => d.id),
      ["fri", "mon", "tue", "wed", "thu", "sat", "sun"]
    );

    // Non-array days returns []
    assert.deepEqual(routine.applyDayOrder(null, ["mon"]), []);
  });
});

// ---------------------------------------------------------------------------
// Suite 5: On-Disk Media Assets, Pure-Node PNG Dimensions & SHA-256 Uniqueness
// ---------------------------------------------------------------------------
describe("Suite 5: On-Disk Media Assets, Pure-Node PNG Dimensions & SHA-256 Uniqueness", () => {
  it("has all 24 non-empty MP4s with 24 mutually distinct SHA-256 hashes", () => {
    const hashToSlug = new Map();
    for (const slug of EXPECTED_SLUGS) {
      const mp4Path = path.join(VIDEOS_DIR, `${slug}.mp4`);
      assert.ok(fs.existsSync(mp4Path), `Missing MP4: ${mp4Path}`);
      const stat = fs.statSync(mp4Path);
      assert.ok(stat.isFile(), `${mp4Path} is not a regular file`);
      assert.ok(stat.size >= 8192, `${slug}.mp4 too small (${stat.size} bytes < 8192)`);
      const sha = crypto.createHash("sha256").update(fs.readFileSync(mp4Path)).digest("hex");
      assert.ok(
        !hashToSlug.has(sha),
        `Duplicate MP4 SHA-256 between "${hashToSlug.get(sha)}" and "${slug}"`
      );
      hashToSlug.set(sha, slug);
    }
    assert.equal(hashToSlug.size, 24);
  });

  it("has all 24 valid 640x480 PNG posters with 24 mutually distinct SHA-256 hashes", () => {
    const hashToSlug = new Map();
    for (const slug of EXPECTED_SLUGS) {
      const posterPath = path.join(POSTERS_DIR, `${slug}.png`);
      const info = parsePngInfo(posterPath);
      assert.equal(info.width, 640, `${slug}.png width must be 640`);
      assert.equal(info.height, 480, `${slug}.png height must be 480`);
      assert.ok(info.size >= 1024, `${slug}.png too small (${info.size} bytes)`);
      assert.ok(
        !hashToSlug.has(info.sha256),
        `Duplicate poster SHA-256 between "${hashToSlug.get(info.sha256)}" and "${slug}"`
      );
      hashToSlug.set(info.sha256, slug);
    }
    assert.equal(hashToSlug.size, 24);
  });

  it("has all 3 branded Stride50 PWA PNG icons with exact dimensions and unique hashes", () => {
    const expectedIcons = [
      { name: "icon-192.png", width: 192, height: 192, minSize: 512 },
      { name: "icon-512.png", width: 512, height: 512, minSize: 1024 },
      { name: "apple-touch-icon.png", width: 180, height: 180, minSize: 512 }
    ];
    const hashes = new Set();
    for (const spec of expectedIcons) {
      const iconPath = path.join(ICONS_DIR, spec.name);
      const info = parsePngInfo(iconPath);
      assert.equal(info.width, spec.width, `${spec.name}: expected width ${spec.width}, got ${info.width}`);
      assert.equal(info.height, spec.height, `${spec.name}: expected height ${spec.height}, got ${info.height}`);
      assert.ok(info.size >= spec.minSize, `${spec.name}: too small (${info.size} bytes)`);
      hashes.add(info.sha256);
    }
    assert.equal(hashes.size, 3);
  });
});

// ---------------------------------------------------------------------------
// Suites 6 & 7: Batched PyAV Codec/Faststart/Motion & Pillow Integrity Verification
// ---------------------------------------------------------------------------
describe("Suites 6 & 7: Deep PyAV Video Inspection, Motion Delta & Pillow Image Integrity", () => {
  let probe = null;

  before(() => {
    const raw = execFileSync("python3", ["-B", "-c", PY_MEDIA_PROBE, VIDEOS_DIR, POSTERS_DIR, ICONS_DIR, SCRIPTS_DIR], {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60_000
    });
    probe = JSON.parse(raw);
  });

  it("verifies all 24 MP4s have valid ISO BMFF faststart (moov < mdat), H.264 Baseline yuv420p 640x480 24fps, 0 audio, and exact duration/frame parity", () => {
    assert.ok(probe && probe.videos, "Missing probe.videos payload");
    for (const m of routine.MOVEMENT_CATALOG) {
      const info = probe.videos[m.slug];
      assert.ok(info, `Probe missing video entry for ${m.slug}`);
      assert.equal(info.error, undefined, `${m.slug}: probe error ${info.error}`);
      assert.equal(info.parsedToEof, true, `${m.slug}: MP4 box structure did not parse cleanly to EOF`);
      assert.equal(info.firstBox, "ftyp", `${m.slug}: first box must be ftyp, got ${info.firstBox}`);
      assert.equal(
        info.faststart,
        true,
        `${m.slug}: moov (${info.moovIndex}) must precede mdat (${info.mdatIndex})`
      );
      assert.equal(info.videoStreams, 1, `${m.slug}: expected 1 video stream`);
      assert.equal(info.audioStreams, 0, `${m.slug}: expected 0 audio streams`);
      assert.equal(info.codec, "h264", `${m.slug}: expected h264 codec, got ${info.codec}`);
      assert.ok(
        typeof info.profile === "string" && info.profile.includes("Baseline"),
        `${m.slug}: expected Baseline profile, got ${info.profile}`
      );
      assert.ok(
        info.level !== null && info.level <= 31,
        `${m.slug}: expected H.264 level <= 31, got ${info.level}`
      );
      assert.equal(info.pixFmt, "yuv420p", `${m.slug}: expected yuv420p, got ${info.pixFmt}`);
      assert.equal(info.width, 640, `${m.slug}: expected width 640`);
      assert.equal(info.height, 480, `${m.slug}: expected height 480`);
      assert.ok(Math.abs(info.fps - 24.0) < 0.05, `${m.slug}: expected 24 fps, got ${info.fps}`);
      assert.ok(
        info.duration >= 4.0 && info.duration <= 6.0,
        `${m.slug}: duration ${info.duration}s out of [4.0, 6.0]`
      );
      assert.ok(
        Math.abs(info.duration - m.loopSeconds) <= 0.15,
        `${m.slug}: duration ${info.duration}s drifted from routine.js loopSeconds=${m.loopSeconds}s`
      );
      const expectedFrames = Math.round(m.loopSeconds * 24);
      assert.ok(
        Math.abs(info.decodedFrames - expectedFrames) <= 1,
        `${m.slug}: decodedFrames=${info.decodedFrames} != expected ${expectedFrames}`
      );
    }
  });

  it("verifies all 24 MP4s exhibit measurable non-static motion across 6 frames in BOTH full frame and upper kinematic region (y < 400)", () => {
    for (const m of routine.MOVEMENT_CATALOG) {
      const info = probe.videos[m.slug];
      assert.ok(info.sampledCount >= 6, `${m.slug}: expected 6 sampled frames, got ${info.sampledCount}`);
      assert.ok(
        info.maxMeanDiff >= 0.4,
        `${m.slug}: full-frame maxMeanDiff too low (${info.maxMeanDiff} < 0.4)`
      );
      assert.ok(
        info.maxChangedPct >= 0.3,
        `${m.slug}: full-frame maxChangedPct too low (${info.maxChangedPct}% < 0.3%)`
      );
      assert.ok(
        info.maxBodyMeanDiff >= 0.15,
        `${m.slug}: upper-stage (y<400) maxBodyMeanDiff too low (${info.maxBodyMeanDiff} < 0.15)`
      );
      assert.ok(
        info.maxBodyChangedPct >= 0.15,
        `${m.slug}: upper-stage (y<400) maxBodyChangedPct too low (${info.maxBodyChangedPct}% < 0.15%)`
      );
    }
  });

  it("verifies all 24 PNG posters and 3 PWA icons decode cleanly via Pillow and are visually non-blank", () => {
    for (const slug of EXPECTED_SLUGS) {
      const p = probe.posters[slug];
      assert.ok(p, `Probe missing poster ${slug}`);
      assert.equal(p.format, "PNG");
      assert.equal(p.width, 640);
      assert.equal(p.height, 480);
      assert.ok(p.avgStddev >= 5.0, `${slug}.png appears blank (avgStddev=${p.avgStddev})`);
    }

    const expectedIcons = [
      { name: "icon-192.png", width: 192, height: 192, mode: "RGBA" },
      { name: "icon-512.png", width: 512, height: 512, mode: "RGBA" },
      { name: "apple-touch-icon.png", width: 180, height: 180, mode: "RGB" }
    ];
    for (const spec of expectedIcons) {
      const ic = probe.icons[spec.name];
      assert.ok(ic, `Probe missing icon ${spec.name}`);
      assert.equal(ic.format, "PNG");
      assert.equal(ic.width, spec.width);
      assert.equal(ic.height, spec.height);
      assert.equal(ic.mode, spec.mode, `${spec.name}: expected mode ${spec.mode}, got ${ic.mode}`);
      assert.ok(ic.avgStddev >= 5.0, `${spec.name} appears blank (avgStddev=${ic.avgStddev})`);
    }
  });

  it("verifies dense M=2000 19-joint C^0 kinematic continuity, seamless loop seams, and stage bounds across all 24 MOVEMENT_SPECS", () => {
    assert.ok(probe && probe.kinematics, "Missing probe.kinematics payload");
    assert.deepEqual(probe.specOrder, EXPECTED_SLUGS, "MOVEMENT_SPECS slug order must match routine.js");

    for (const m of routine.MOVEMENT_CATALOG) {
      const k = probe.kinematics[m.slug];
      assert.ok(k, `Missing kinematics probe entry for ${m.slug}`);
      assert.equal(
        k.loopSeconds,
        m.loopSeconds,
        `${m.slug}: generate_media.py loopSeconds=${k.loopSeconds} != routine.js ${m.loopSeconds}`
      );
      assert.ok(
        k.maxDenseStep <= 5.0,
        `${m.slug}: dense C^0 max step ${k.maxDenseStep}px (${k.maxDenseJoint}) exceeded 5.0px`
      );
      assert.deepEqual(
        k.denseSpikes,
        [],
        `${m.slug}: detected kinematic discontinuity spike(s): ${JSON.stringify(k.denseSpikes)}`
      );
      assert.ok(
        k.seamEpsDist <= 1.0,
        `${m.slug}: loop-seam jump ${k.seamEpsDist}px on ${k.seamEpsJoint} (expected <= 1.0px)`
      );
      assert.deepEqual(
        k.frameSpikes,
        [],
        `${m.slug}: detected frame-rate jump spike(s): ${JSON.stringify(k.frameSpikes)}`
      );
      assert.ok(
        k.minX >= 40 && k.maxX <= 1240 && k.minY >= 108 && k.maxY <= 804,
        `${m.slug}: joint bounds clipped stage (x=[${k.minX},${k.maxX}], y=[${k.minY},${k.maxY}])`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Suite 8: Media CLI Validation & Corrupt-MP4 Negative Verification Regressions
// ---------------------------------------------------------------------------
describe("Suite 8: Media CLI Validation & Corrupt-MP4 Negative Verification Regressions", () => {
  function runMediaCli(args) {
    const res = spawnSync("python3", ["-B", "-W", "always", MEDIA_SCRIPT, ...args], {
      encoding: "utf8",
      timeout: 30_000
    });
    assert.equal(res.error, undefined, `Failed to spawn generate_media.py: ${res.error}`);
    return res;
  }

  function parseTopLevelMp4Boxes(buf) {
    const boxes = new Map();
    let pos = 0;
    while (pos + 8 <= buf.length) {
      const size = buf.readUInt32BE(pos);
      const type = buf.subarray(pos + 4, pos + 8).toString("latin1");
      assert.ok(size >= 8 && pos + size <= buf.length, `Unexpected MP4 box ${type} size=${size} at ${pos}`);
      boxes.set(type, buf.subarray(pos, pos + size));
      pos += size;
    }
    return boxes;
  }

  it("rejects empty/whitespace --only values with exit status 2 without creating output directories", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stride50-cli-empty-only-"));
    try {
      for (const badOnly of [",", "", " , "]) {
        const targetOut = path.join(tmpDir, `out-${Buffer.from(badOnly).toString("hex") || "empty"}`);
        const res = runMediaCli(["--only", badOnly, "--out-dir", targetOut]);
        assert.equal(res.status, 2, `--only ${JSON.stringify(badOnly)} must exit 2, got ${res.status}`);
        assert.match(res.stderr, /--only must specify at least one valid movement slug/i);
        assert.doesNotMatch(res.stderr, /Traceback|AttributeError/);
        assert.equal(fs.existsSync(targetOut), false, `Output dir must not be created for --only ${JSON.stringify(badOnly)}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports all corrupt/missing slugs cleanly without Traceback or AttributeError on 0-byte, header-only, and reordered/corrupt-bitstream MP4s", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stride50-cli-corrupt-mp4-"));
    try {
      const srcMp4 = fs.readFileSync(path.join(VIDEOS_DIR, "goblet-squat.mp4"));
      const srcPoster = path.join(POSTERS_DIR, "goblet-squat.png");
      const boxes = parseTopLevelMp4Boxes(srcMp4);
      assert.ok(boxes.has("ftyp") && boxes.has("moov") && boxes.has("mdat"));

      // Case 1: 0-byte goblet-squat.mp4 + missing bird-dog.mp4 (multi-slug non-abort)
      const zeroDir = path.join(tmpDir, "zero-multi");
      fs.mkdirSync(path.join(zeroDir, "videos", "posters"), { recursive: true });
      fs.writeFileSync(path.join(zeroDir, "videos", "goblet-squat.mp4"), Buffer.alloc(0));
      fs.copyFileSync(srcPoster, path.join(zeroDir, "videos", "posters", "goblet-squat.png"));

      const zeroRes = runMediaCli([
        "--verify-only",
        "--only",
        "goblet-squat,bird-dog",
        "--out-dir",
        zeroDir
      ]);
      assert.equal(zeroRes.status, 1, `Expected exit 1 on 0-byte/missing MP4, got ${zeroRes.status}`);
      assert.match(zeroRes.stderr, /VERIFY FAILED/);
      assert.match(zeroRes.stderr, /goblet-squat: malformed MP4 boxes \[\]/);
      assert.match(zeroRes.stderr, /bird-dog: missing MP4/);
      assert.doesNotMatch(zeroRes.stderr, /Traceback|AttributeError/);
      assert.doesNotMatch(zeroRes.stdout, /Traceback|AttributeError/);

      // Case 2: header-only MP4 (ftyp only, missing moov/mdat)
      const headerOnlyDir = path.join(tmpDir, "header-only");
      fs.mkdirSync(path.join(headerOnlyDir, "videos", "posters"), { recursive: true });
      fs.writeFileSync(path.join(headerOnlyDir, "videos", "goblet-squat.mp4"), boxes.get("ftyp"));
      fs.copyFileSync(srcPoster, path.join(headerOnlyDir, "videos", "posters", "goblet-squat.png"));

      const headerRes = runMediaCli([
        "--verify-only",
        "--only",
        "goblet-squat",
        "--out-dir",
        headerOnlyDir
      ]);
      assert.equal(headerRes.status, 1, `Expected exit 1 on header-only MP4, got ${headerRes.status}`);
      assert.match(headerRes.stderr, /VERIFY FAILED/);
      assert.match(headerRes.stderr, /goblet-squat: missing required MP4 moov\/mdat boxes/);
      assert.doesNotMatch(headerRes.stderr, /Traceback|AttributeError/);
      assert.doesNotMatch(headerRes.stdout, /Traceback|AttributeError/);

      // Case 3: reordered non-faststart / corrupt-bitstream MP4 (ftyp + mdat + moov)
      const reorderedDir = path.join(tmpDir, "reordered-corrupt");
      fs.mkdirSync(path.join(reorderedDir, "videos", "posters"), { recursive: true });
      const reorderedMp4 = Buffer.concat([boxes.get("ftyp"), boxes.get("mdat"), boxes.get("moov")]);
      fs.writeFileSync(path.join(reorderedDir, "videos", "goblet-squat.mp4"), reorderedMp4);
      fs.copyFileSync(srcPoster, path.join(reorderedDir, "videos", "posters", "goblet-squat.png"));

      const reorderedRes = runMediaCli([
        "--verify-only",
        "--only",
        "goblet-squat",
        "--out-dir",
        reorderedDir
      ]);
      assert.equal(reorderedRes.status, 1, `Expected exit 1 on reordered/corrupt MP4, got ${reorderedRes.status}`);
      assert.match(reorderedRes.stderr, /VERIFY FAILED/);
      assert.match(reorderedRes.stderr, /goblet-squat: moov not before mdat/);
      assert.match(reorderedRes.stderr, /goblet-squat: PyAV decode failed/);
      assert.doesNotMatch(reorderedRes.stderr, /Traceback|AttributeError/);
      assert.doesNotMatch(reorderedRes.stdout, /Traceback|AttributeError/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
