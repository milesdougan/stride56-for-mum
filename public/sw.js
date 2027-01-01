const CACHE_VERSION = "stride50-shell-v1";
const SCOPE_ROOT_URL = new URL("./", self.location).href;
const SCOPE_PATH = new URL("./", self.location).pathname;

const APP_SHELL_URLS = [
  "./",
  "./manifest.webmanifest",
  "./css/tokens.css",
  "./css/app.css",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  "./js/main.js",
  "./js/domain/routine.js",
  "./js/domain/timer.js",
  "./js/domain/rest-timer.js",
  "./js/domain/set-warnings.js",
  "./js/services/local-store.js",
  "./js/services/api-client.js",
  "./js/services/audio-haptics.js",
  "./js/ui/week-strip.js",
  "./js/ui/workout-player.js",
  "./js/ui/rest-overlay.js",
  "./js/ui/rest-day-view.js",
  "./js/ui/week-plan-view.js",
  "./js/ui/library-view.js",
  "./js/ui/progress-view.js",
  "./js/ui/qr-modal.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) => cache.addAll(APP_SHELL_URLS))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_VERSION)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

function toScopedRelPath(pathname) {
  if (SCOPE_PATH === "/") {
    return pathname;
  }
  if (pathname === SCOPE_PATH.slice(0, -1)) {
    return "/";
  }
  if (pathname.startsWith(SCOPE_PATH)) {
    return `/${pathname.slice(SCOPE_PATH.length)}`;
  }
  return null;
}

function isStaticShellAsset(relPath) {
  return (
    relPath.startsWith("/css/") ||
    relPath.startsWith("/js/") ||
    relPath.startsWith("/icons/") ||
    relPath.startsWith("/videos/posters/") ||
    relPath === "/manifest.webmanifest" ||
    relPath === "/manifest.json"
  );
}

function createOfflineTextResponse() {
  return new Response("Offline", {
    status: 503,
    statusText: "Service Unavailable",
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;

  // Never intercept non-GET methods (POST, PATCH, DELETE, HEAD)
  if (request.method !== "GET") {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Strict pass-through for cross-origin requests
  if (url.origin !== self.location.origin) {
    return;
  }

  // REST API: network-first no-store, never cache state, clean 503 JSON offline fallback
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
    event.respondWith(
      fetch(request, { cache: "no-store" }).catch(
        () =>
          new Response(
            JSON.stringify({
              error: "OFFLINE",
              message:
                "Local Stride56 server is unreachable. Check your Wi-Fi connection and retry.",
            }),
            {
              status: 503,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store",
              },
            }
          )
      )
    );
    return;
  }

  const relPath = toScopedRelPath(url.pathname);
  if (relPath === null) {
    return;
  }

  // Strict pass-through for service worker script itself
  if (relPath === "/sw.js") {
    return;
  }

  // Strict pass-through for RFC 9110 Byte-Range & MP4 streams (iOS Safari / Android Chrome 206 compliance)
  if (
    request.headers.has("range") ||
    (relPath.startsWith("/videos/") && relPath.endsWith(".mp4"))
  ) {
    return;
  }

  // Document navigations: network-first with cached scope root or 503 offline fallback.
  // Never let direct navigations to non-HTML static assets overwrite cached root.
  const isDocumentPath = relPath === "/" || relPath === "/index.html";
  if (isDocumentPath || (request.mode === "navigate" && !isStaticShellAsset(relPath))) {
    let resolveCacheWrite;
    const cacheWriteDone = new Promise((resolve) => {
      resolveCacheWrite = resolve;
    });
    event.waitUntil(cacheWriteDone);

    event.respondWith(
      fetch(request)
        .then((response) => {
          const contentType =
            response && response.headers && typeof response.headers.get === "function"
              ? (response.headers.get("content-type") || "").toLowerCase()
              : "";
          const canCacheRootHtml =
            isDocumentPath &&
            response &&
            response.ok &&
            response.status === 200 &&
            response.type === "basic" &&
            contentType.includes("text/html");

          if (canCacheRootHtml) {
            try {
              const copy = response.clone();
              caches
                .open(CACHE_VERSION)
                .then((cache) => cache.put(SCOPE_ROOT_URL, copy))
                .catch(() => undefined)
                .finally(resolveCacheWrite);
            } catch {
              resolveCacheWrite();
            }
          } else {
            resolveCacheWrite();
          }
          return response;
        })
        .catch(() => {
          resolveCacheWrite();
          return caches
            .match(SCOPE_ROOT_URL)
            .catch(() => undefined)
            .then((cached) => cached || createOfflineTextResponse());
        })
    );
    return;
  }

  // Static app shell & poster images: stale-while-revalidate (strict status === 200)
  if (isStaticShellAsset(relPath)) {
    const revalidatePromise = fetch(request)
      .then((response) => {
        if (response && response.ok && response.status === 200 && response.type === "basic") {
          const copy = response.clone();
          return caches
            .open(CACHE_VERSION)
            .then((cache) => cache.put(request, copy))
            .catch(() => undefined)
            .then(() => response);
        }
        return response;
      })
      .catch(() => null);

    // Register SWR background revalidation synchronously inside the fetch listener
    event.waitUntil(revalidatePromise.then(() => undefined));

    event.respondWith(
      caches
        .match(request)
        .catch(() => undefined)
        .then((cached) => {
          if (cached) {
            return cached;
          }
          return revalidatePromise.then(
            (networkResponse) => networkResponse || createOfflineTextResponse()
          );
        })
    );
  }
});
