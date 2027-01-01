/**
 * Gesture-unlocked Web Audio synthesis + guarded haptics + secure-context Wake Lock.
 * Safe under plain HTTP LAN (http://192.168.x.x:3000) and headless WebKit/Chromium.
 */

function supportsWakeLock() {
  try {
    return (
      typeof window !== "undefined" &&
      window.isSecureContext === true &&
      typeof navigator !== "undefined" &&
      "wakeLock" in navigator &&
      typeof navigator.wakeLock?.request === "function"
    );
  } catch {
    return false;
  }
}

export function createAudioHaptics({ initialPreferences = {} } = {}) {
  let soundEnabled = initialPreferences.soundEnabled !== false;
  let hapticsEnabled = initialPreferences.hapticsEnabled !== false;
  let audioCtx = null;
  let wakeLockSentinel = null;
  let wakeLockAcquiring = false;
  let desiredWakeLock = false;

  function unlockFromGesture() {
    try {
      const AudioCtor =
        typeof window !== "undefined"
          ? window.AudioContext || window.webkitAudioContext
          : null;
      if (!AudioCtor) {
        return false;
      }
      if (!audioCtx) {
        audioCtx = new AudioCtor();
      }
      if (audioCtx.state === "suspended" && typeof audioCtx.resume === "function") {
        audioCtx.resume().catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  function playTone({ freq, startOffset = 0, duration = 0.14, peakGain = 0.12, type = "sine" }) {
    if (!soundEnabled || !audioCtx || audioCtx.state !== "running") {
      return;
    }
    try {
      const now = audioCtx.currentTime + startOffset;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(peakGain, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    } catch {
      // Never throw on restricted audio hardware
    }
  }

  function vibrate(pattern) {
    if (!hapticsEnabled) {
      return false;
    }
    try {
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        return Boolean(navigator.vibrate(pattern));
      }
    } catch {
      // Ignore unsupported vibration environments
    }
    return false;
  }

  async function syncWakeLock(shouldHold) {
    desiredWakeLock = Boolean(shouldHold);
    if (!supportsWakeLock()) {
      return;
    }

    const isVisible =
      typeof document === "undefined" || document.visibilityState === "visible";

    if (desiredWakeLock && isVisible) {
      if (wakeLockSentinel || wakeLockAcquiring) {
        return;
      }
      wakeLockAcquiring = true;
      try {
        const sentinel = await navigator.wakeLock.request("screen");
        wakeLockSentinel = sentinel;
        sentinel.addEventListener?.("release", () => {
          if (wakeLockSentinel === sentinel) {
            wakeLockSentinel = null;
          }
        });
        if (!desiredWakeLock && wakeLockSentinel) {
          const toRelease = wakeLockSentinel;
          wakeLockSentinel = null;
          await toRelease.release().catch(() => {});
        }
      } catch {
        wakeLockSentinel = null;
      } finally {
        wakeLockAcquiring = false;
      }
      return;
    }

    if (wakeLockSentinel) {
      const toRelease = wakeLockSentinel;
      wakeLockSentinel = null;
      try {
        await toRelease.release();
      } catch {
        // Ignore release race
      }
    }
  }

  return {
    setPreferences(prefs = {}) {
      if (typeof prefs.soundEnabled === "boolean") {
        soundEnabled = prefs.soundEnabled;
      }
      if (typeof prefs.hapticsEnabled === "boolean") {
        hapticsEnabled = prefs.hapticsEnabled;
      }
    },

    isSoundEnabled() {
      return soundEnabled;
    },

    isHapticsEnabled() {
      return hapticsEnabled;
    },

    unlockFromGesture,

    playSetCue() {
      playTone({ freq: 440, duration: 0.08, peakGain: 0.05 });
    },

    playCountdownTick(secondsLeft) {
      const freq = secondsLeft === 1 ? 587.33 : 523.25;
      playTone({ freq, duration: 0.13, peakGain: 0.1 });
    },

    playRestComplete() {
      // Warm ascending C5 -> E5 + G5 chime
      playTone({ freq: 523.25, startOffset: 0, duration: 0.18, peakGain: 0.15 });
      playTone({ freq: 659.25, startOffset: 0.14, duration: 0.3, peakGain: 0.16 });
      playTone({ freq: 783.99, startOffset: 0.14, duration: 0.3, peakGain: 0.06 });
    },

    vibrateSetComplete() {
      return vibrate(20);
    },

    vibrateCountdownTick() {
      return vibrate(15);
    },

    vibrateRestComplete() {
      return vibrate([60, 50, 100]);
    },

    vibrateWarning() {
      return vibrate([40, 40, 40]);
    },

    syncWakeLock,
  };
}
