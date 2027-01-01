# Stride56 for Mum: A Mobile Training Dashboard for Half-Marathon & Marathon Running

It delivers a 7-day Half-Marathon & Marathon training week, combining distance running, bone-density & tendon strength, anti-rotation core, balance & coordination, restorative runner's yoga, and full rest days, with video animations for each exercise.

---

## Quick Start (One-Command Local Mobile Server)

```bash
./start.sh
```

`./start.sh` checks Node.js (`>= 20`), ensures dependencies (`qrcode`) and all 24 movement `.mp4` videos exist, binds the local HTTP server to `0.0.0.0:3000`, and prints both your local Wi-Fi URL (`http://<LAN-IP>:3000`) and a scannable terminal QR code.

You can also start the Node server directly:

```bash
npm start
```

### Configuration Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP listening port (supports `0` for an ephemeral port). |
| `HOST` | `0.0.0.0` | Network interface bind address (`0.0.0.0` enables phone access over LAN Wi-Fi). |
| `PUBLIC_HOST` | *(auto-detected LAN IPv4)* | Optional override for the host/IP printed in the startup banner & QR code (e.g., `PUBLIC_HOST=192.168.1.42 ./start.sh`). |
| `DATA_FILE` | `./data/user-state.json` | Path to the atomic JSON persistence file for sets, recorded sessions, rest-day logs, and preferences. |
| `PUBLIC_DIR` | `./public` | Static frontend, icons, and video assets directory. |

---

## Open on Your Phone (Local Wi-Fi + QR Code)

1. **Connect to the Same Wi-Fi**: Ensure your computer and phone are on the same local Wi-Fi network (avoid Guest Wi-Fi networks with client isolation enabled).
2. **Scan the Startup QR Code**: Point your iPhone or Android camera at the QR code printed in the terminal when `./start.sh` launches.
3. **Or Use the In-App Phone QR Modal**: Open `http://localhost:3000` on your computer and tap **Phone** in the top-right header to scan the offline SVG QR code or copy the LAN URL (`http://<LAN-IP>:3000`).
4. **Firewall Tip**: If your phone cannot reach the URL, allow incoming TCP port `3000` on your computer's local firewall, or pass `PUBLIC_HOST=<your-wifi-ip> ./start.sh` if a VPN or virtual network adapter was picked first.

---

## Add to Home Screen (Install as a Full-Screen Phone App)

- **iPhone / iPad (Safari)**:
  1. Open `http://<LAN-IP>:3000` in **Safari**.
  2. Tap the **Share** button (`↑` inside a square).
  3. Scroll and tap **Add to Home Screen**, then tap **Add**.
- **Android (Chrome)**:
  1. Open `http://<LAN-IP>:3000` in **Chrome**.
  2. Tap the **⋮ Menu** in the top-right corner.
  3. Tap **Add to Home screen** (or **Install app**) and confirm **Add**.

---

## 7-Day Program

| Day | Session Focus | Primary Pillar | Key Highlights |
|---|---|---|---|
| **Monday** | Strength & Core A: Bone & Tendon Power | Strength & Core | Dynamic warm-up, Single-Leg Head Turns, Goblet Squat, Single-Leg RDL, Straight-Leg Calf Raise, Dead Bug, Side Plank Leg Lift |
| **Tuesday** | Easy Base Run + Balance & Coordination | Polarized Run & Balance | Dynamic leg swings, A-March/Skip coordination drills, conversational Zone 2 Easy Base Run, Star Excursion Reach, calf cool-down |
| **Wednesday** | Quality Run: Controlled Tempo & Strides | Polarized Run | Warm-up, 3 × 6 min controlled tempo intervals (120s rest), 4 × 20s relaxed strides (60s rest), cool-down |
| **Thursday** | Strength & Balance B: Hip, Soleus & Core | Strength & Balance | 72h after Strength A: Cat-Cow/Thread-Needle, Star Excursion Reach, Reverse Lunge Knee Drive, Glute Bridge/Hip Thrust, Bent-Knee Soleus Raise, Banded Hip Abduction, Bird Dog |
| **Friday** | **Full Rest & Tendon Remodeling Day** | Scheduled Rest | Celebrated 48h pre-Long-Run taper: 5-item recovery checklist (hydration, protein/carbs, sleep, optional walk, gear prep), readiness feeling, notes, optional Legs-Up-The-Wall |
| **Saturday** | Weekend Long Run (Half / Marathon Base) | Polarized Long Run | Dynamic warm-up, A-March drills, 4 × 18 min long-run segments with scheduled 60s walk + hydration rests, cool-down |
| **Sunday** | Runner's Restorative Yoga & Mobility | Restorative Yoga | Knee-safe runner's flow: Cat-Cow & Thread-the-Needle, Downward Dog Pedal, Low Lunge Hip Opener, Half Splits, Reclined Figure-4, Legs-Up-The-Wall |

---

**Standalone On-Device Mode**:
- All workout sets, live timer logs, scheduled rests, day swaps, and Friday rest-day check-ins persist privately on the phone in `localStorage`.
- All **24 movement videos**, posters, icons, and PWA shell assets use relative paths so the app works at both root URLs (`https://stride56.pages.dev/`) and subpaths (`https://<user>.github.io/stride56-for-mum/`).
- Includes **Export Backup / Import Backup** in the **Progress** tab so training history can be saved or transferred to a new phone anytime.

---

## Development, Media Generation & Verification Commands

```bash
# Start local mobile server (prints LAN URL + terminal QR)
./start.sh
# or directly:
npm start

# Regenerate all 24 movement H.264 MP4 videos, 24 PNG posters & 3 PWA icons
python3 scripts/generate_media.py

# Run unit & REST API test suite (Node built-in test runner)
node --test tests/unit/*.test.js

# Run full opaque-box E2E & media integrity suite (Playwright + PyAV)
python3 -m unittest discover -s tests/e2e -v
```
