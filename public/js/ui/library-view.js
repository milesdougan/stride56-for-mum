/**
 * Filterable 24-movement Exercise Library with real inline <video> technique demos
 * (uses data-testid="library-video-<slug>" — NEVER collides with activity video-player-<id>).
 */

import { resolveAssetUrl } from "../services/local-store.js";

const VALID_SPEEDS = [0.5, 0.75, 1];
const ACCEPTED_PLAYBACK_RATES = [0.5, 0.75, 1, 1.25];

const PRIMARY_FILTERS = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "strength", label: "Strength" },
  { id: "core", label: "Core" },
  { id: "balance", label: "Balance" },
  { id: "yoga", label: "Yoga" },
  { id: "warmup", label: "Warm-Up" },
  { id: "cooldown", label: "Cool-Down" },
];

function findFirstScheduledActivity(days, slug) {
  for (const day of days || []) {
    for (const act of day.activities || []) {
      if (act.slug === slug) {
        return { day, activity: act };
      }
    }
  }
  return null;
}

function createLibraryCardElement({
  movement,
  scheduledMatch,
  defaultPlaybackRate = 1,
  videoUiState = null,
  onVideoUiChange = null,
  onJumpToActivity,
}) {
  const card = document.createElement("article");
  card.className = "library-card";
  card.setAttribute("data-testid", `library-exercise-card-${movement.slug}`);
  card.dataset.category = movement.category;
  card.dataset.slug = movement.slug;

  const badgeRow = document.createElement("div");
  badgeRow.className = "activity-card__badges";

  const catPill = document.createElement("span");
  catPill.className = "pill pill--category";
  catPill.dataset.category = movement.category;
  catPill.textContent =
    PRIMARY_FILTERS.find((f) => f.id === movement.category)?.label || movement.category;
  badgeRow.append(catPill);

  if (scheduledMatch) {
    const schedPill = document.createElement("span");
    schedPill.className = "pill pill--neutral";
    schedPill.textContent = scheduledMatch.day.shortLabel;
    badgeRow.append(schedPill);
  }

  const title = document.createElement("h3");
  title.className = "library-card__title";
  title.textContent = movement.title;

  const muscles = document.createElement("p");
  muscles.className = "view-header__subtitle";
  muscles.textContent = `${movement.targetMuscles}${
    movement.equipment ? ` · ${movement.equipment}` : ""
  }`;

  // Technique Video with Loop + WebKitGTK ended fallback + Speed Controls + Error Retry
  const stage = document.createElement("div");
  stage.className = "video-stage";

  let currentRate = ACCEPTED_PLAYBACK_RATES.includes(videoUiState?.playbackRate)
    ? videoUiState.playbackRate
    : ACCEPTED_PLAYBACK_RATES.includes(defaultPlaybackRate)
    ? defaultPlaybackRate
    : 1;
  let loopEnabled = videoUiState?.loop !== false;

  const video = document.createElement("video");
  video.setAttribute("data-testid", `library-video-${movement.slug}`);
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "");
  video.setAttribute("controls", "");
  video.setAttribute("preload", "metadata");
  video.setAttribute("muted", "");
  if (loopEnabled) {
    video.setAttribute("loop", "");
  }
  const resolvedPoster = resolveAssetUrl(movement.posterUrl);
  const resolvedVideo = resolveAssetUrl(movement.videoUrl);
  video.poster = resolvedPoster;
  video.src = resolvedVideo;
  video.playsInline = true;
  video.muted = true;
  video.loop = loopEnabled;
  video.defaultPlaybackRate = currentRate;
  video.playbackRate = currentRate;
  video.setAttribute("aria-label", `${movement.title} library technique video`);

  const fallback = document.createElement("div");
  fallback.className = "video-error-fallback";
  fallback.setAttribute("role", "alert");
  fallback.hidden = true;
  const fMsg = document.createElement("p");
  fMsg.className = "video-error-fallback__msg";
  fMsg.textContent = "Video unavailable right now — review cues below or retry.";
  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "btn btn--outline";
  retryBtn.textContent = "Retry Video";
  retryBtn.addEventListener("click", () => {
    fallback.hidden = true;
    video.removeAttribute("src");
    video.load();
    video.src = resolvedVideo;
    video.load();
  });
  fallback.append(fMsg, retryBtn);

  video.addEventListener("ended", () => {
    if (loopEnabled) {
      try {
        video.currentTime = 0;
        video.play()?.catch?.(() => {});
      } catch {
        // Ignore playback errors
      }
    }
  });
  const syncRate = () => {
    try {
      video.defaultPlaybackRate = currentRate;
      video.playbackRate = currentRate;
    } catch {
      // Ignore
    }
  };
  video.addEventListener("loadedmetadata", syncRate);
  video.addEventListener("play", syncRate);
  video.addEventListener("error", () => {
    fallback.hidden = false;
  });
  video.addEventListener("loadeddata", () => {
    fallback.hidden = true;
  });

  stage.append(video, fallback);

  const controlsBar = document.createElement("div");
  controlsBar.className = "video-controls-bar";

  const loopBtn = document.createElement("button");
  loopBtn.type = "button";
  loopBtn.className = "video-ctrl-btn";
  loopBtn.setAttribute("aria-pressed", String(loopEnabled));
  loopBtn.textContent = loopEnabled ? "Loop: On" : "Loop: Off";
  loopBtn.addEventListener("click", () => {
    loopEnabled = !loopEnabled;
    video.loop = loopEnabled;
    if (loopEnabled) {
      video.setAttribute("loop", "");
    } else {
      video.removeAttribute("loop");
    }
    loopBtn.setAttribute("aria-pressed", String(loopEnabled));
    loopBtn.textContent = loopEnabled ? "Loop: On" : "Loop: Off";
    onVideoUiChange?.(movement.slug, { loop: loopEnabled, playbackRate: currentRate });
  });
  controlsBar.append(loopBtn);

  const speedBtns = [];
  for (const speed of VALID_SPEEDS) {
    const sBtn = document.createElement("button");
    sBtn.type = "button";
    sBtn.className = "video-ctrl-btn";
    sBtn.setAttribute("aria-pressed", String(currentRate === speed));
    sBtn.textContent = `${speed}×`;
    sBtn.addEventListener("click", () => {
      currentRate = speed;
      syncRate();
      for (const item of speedBtns) {
        item.btn.setAttribute("aria-pressed", String(item.speed === currentRate));
      }
      onVideoUiChange?.(movement.slug, { loop: loopEnabled, playbackRate: currentRate });
    });
    speedBtns.push({ speed, btn: sBtn });
    controlsBar.append(sBtn);
  }

  // Form Cues + Mod
  const details = document.createElement("details");
  details.className = "form-cues-drawer";
  const summary = document.createElement("summary");
  summary.textContent = "Form Cues & Joint-Friendly Mod";

  const content = document.createElement("div");
  content.className = "form-cues-content";

  const ol = document.createElement("ol");
  ol.className = "form-cues-list";
  for (const cue of movement.formCues || []) {
    const li = document.createElement("li");
    li.textContent = cue;
    ol.append(li);
  }

  const modP = document.createElement("p");
  const modStrong = document.createElement("strong");
  modStrong.textContent = "Joint-Friendly Mod: ";
  modP.append(modStrong, document.createTextNode(movement.jointFriendlyMod || ""));

  const progP = document.createElement("p");
  const progStrong = document.createElement("strong");
  progStrong.textContent = "Progression: ";
  progP.append(progStrong, document.createTextNode(movement.progression || ""));

  content.append(ol, modP, progP);
  details.append(summary, content);

  card.append(badgeRow, title, muscles, stage, controlsBar, details);

  if (scheduledMatch) {
    const jumpBtn = document.createElement("button");
    jumpBtn.type = "button";
    jumpBtn.className = "btn btn--soft btn--full";
    jumpBtn.textContent = `View in ${scheduledMatch.day.label} Workout →`;
    jumpBtn.addEventListener("click", () =>
      onJumpToActivity(scheduledMatch.day.id, scheduledMatch.activity.id)
    );
    card.append(jumpBtn);
  }

  return card;
}

export function createLibraryView({
  exerciseLibrary,
  days,
  libraryUiState,
  defaultPlaybackRate,
  libraryVideoUiBySlug = null,
  actions,
}) {
  const activeFilter = libraryUiState?.category || "all";
  const searchQuery = libraryUiState?.query || "";

  const container = document.createElement("div");
  container.className = "screen-stack";

  const header = document.createElement("div");
  header.className = "view-header";
  const titleWrap = document.createElement("div");
  const h2 = document.createElement("h2");
  h2.className = "view-header__title";
  h2.textContent = "Movement Technique Library";
  const sub = document.createElement("p");
  sub.className = "view-header__subtitle";
  sub.textContent = `${exerciseLibrary.length} locally streamed technique videos with form cues & joint-friendly mods`;
  titleWrap.append(h2, sub);
  header.append(titleWrap);

  const controls = document.createElement("div");
  controls.className = "library-controls";

  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "library-search";
  searchInput.setAttribute("data-testid", "library-search-input");
  searchInput.setAttribute("aria-label", "Search movements by name, muscle, or equipment");
  searchInput.placeholder = "Search (squat, soleus, yoga)…";
  searchInput.value = searchQuery;

  const chipRow = document.createElement("div");
  chipRow.className = "filter-chip-row";
  chipRow.setAttribute("role", "group");
  chipRow.setAttribute("aria-label", "Filter library by category");

  const counts = { all: exerciseLibrary.length };
  for (const m of exerciseLibrary) {
    counts[m.category] = (counts[m.category] || 0) + 1;
  }

  const grid = document.createElement("div");
  grid.className = "library-grid";

  const renderMatchingCards = (filterId, query) => {
    const q = String(query || "").trim().toLowerCase();
    const filtered = exerciseLibrary.filter((m) => {
      if (filterId !== "all" && m.category !== filterId) {
        return false;
      }
      if (!q) return true;
      const haystack = `${m.title} ${m.category} ${m.targetMuscles} ${m.equipment}`.toLowerCase();
      return haystack.includes(q);
    });

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "history-empty";
      empty.textContent = "No movements match that filter. Try clearing the search or choosing All.";
      grid.replaceChildren(empty);
      return;
    }

    grid.replaceChildren(
      ...filtered.map((m) =>
        createLibraryCardElement({
          movement: m,
          scheduledMatch: findFirstScheduledActivity(days, m.slug),
          defaultPlaybackRate,
          videoUiState: libraryVideoUiBySlug?.get(m.slug) || null,
          onVideoUiChange: actions.onLibraryVideoUiChange,
          onJumpToActivity: actions.onJumpToActivity,
        })
      )
    );
  };

  let currentFilter = activeFilter;
  let currentQuery = searchQuery;
  const chipButtons = [];

  for (const filter of PRIMARY_FILTERS) {
    const count = counts[filter.id] || 0;
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "filter-chip";
    chip.setAttribute("data-testid", `library-filter-${filter.id}`);
    chip.setAttribute("aria-pressed", String(currentFilter === filter.id));
    chip.textContent = `${filter.label} (${count})`;
    chip.addEventListener("click", () => {
      currentFilter = filter.id;
      for (const item of chipButtons) {
        item.btn.setAttribute("aria-pressed", String(item.id === currentFilter));
      }
      actions.onUpdateLibraryState({ category: currentFilter, query: currentQuery });
      renderMatchingCards(currentFilter, currentQuery);
    });
    chipButtons.push({ id: filter.id, btn: chip });
    chipRow.append(chip);
  }

  searchInput.addEventListener("input", () => {
    currentQuery = searchInput.value;
    actions.onUpdateLibraryState({ category: currentFilter, query: currentQuery });
    renderMatchingCards(currentFilter, currentQuery);
  });

  controls.append(searchInput, chipRow);
  container.append(header, controls, grid);

  renderMatchingCards(currentFilter, currentQuery);
  return container;
}
