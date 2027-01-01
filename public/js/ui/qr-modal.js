/**
 * "Open on Phone" LAN URL & offline SVG QR code modal with plain-HTTP clipboard fallback.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

const ALLOWED_SVG_TAGS = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "circle",
  "line",
  "polygon",
  "polyline",
  "title",
  "desc",
]);

const TEXT_ONLY_SVG_TAGS = new Set(["title", "desc"]);

const ALLOWED_SVG_ATTRS = new Set([
  "viewBox",
  "width",
  "height",
  "shape-rendering",
  "d",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "x",
  "y",
  "rx",
  "ry",
  "cx",
  "cy",
  "r",
  "x1",
  "y1",
  "x2",
  "y2",
  "points",
  "transform",
  "fill-rule",
  "clip-rule",
  "opacity",
]);

function isSafeSvgAttributeValue(value) {
  return (
    typeof value === "string" &&
    !/[\u0000-\u001f\u007f\\]|\/\*|javascript\s*:|vbscript\s*:|data\s*:|url\s*\(|(?:-webkit-)?image-set\s*\(|expression\s*\(/i.test(
      value
    )
  );
}

function rebuildSafeSvgNode(srcNode) {
  if (
    !srcNode ||
    srcNode.nodeType !== 1 ||
    srcNode.namespaceURI !== SVG_NS ||
    !ALLOWED_SVG_TAGS.has(srcNode.localName)
  ) {
    return null;
  }

  const cleanEl = document.createElementNS(SVG_NS, srcNode.localName);

  for (const attr of Array.from(srcNode.attributes || [])) {
    const lowerName = attr.name.toLowerCase();
    if (
      attr.namespaceURI !== null ||
      lowerName.startsWith("on") ||
      lowerName === "href" ||
      lowerName === "xlink:href" ||
      lowerName === "style" ||
      !ALLOWED_SVG_ATTRS.has(attr.name) ||
      !isSafeSvgAttributeValue(attr.value)
    ) {
      continue;
    }
    cleanEl.setAttribute(attr.name, attr.value);
  }

  if (TEXT_ONLY_SVG_TAGS.has(srcNode.localName)) {
    cleanEl.textContent = srcNode.textContent || "";
    return cleanEl;
  }

  for (const child of Array.from(srcNode.childNodes || [])) {
    if (child.nodeType !== 1) {
      continue;
    }
    const cleanChild = rebuildSafeSvgNode(child);
    if (cleanChild) {
      cleanEl.appendChild(cleanChild);
    }
  }

  return cleanEl;
}

function parseSafeSvgElement(svgMarkup, ariaLabel) {
  if (typeof svgMarkup !== "string" || !svgMarkup.trim()) {
    return null;
  }
  try {
    const doc = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
    if (
      doc.getElementsByTagName("parsererror").length > 0 ||
      doc.querySelector("parsererror")
    ) {
      return null;
    }
    const root = doc.documentElement;
    if (!root || root.namespaceURI !== SVG_NS || root.localName !== "svg") {
      return null;
    }
    const cleanRoot = rebuildSafeSvgNode(root);
    if (!cleanRoot) {
      return null;
    }
    cleanRoot.setAttribute("role", "img");
    cleanRoot.setAttribute("aria-label", ariaLabel);
    return cleanRoot;
  } catch {
    return null;
  }
}

async function copyTextWithLanFallback(text) {
  // Primary modern Clipboard API when in secure context
  try {
    if (
      typeof window !== "undefined" &&
      window.isSecureContext &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }

  // Plain-HTTP LAN fallback via off-screen readonly textarea
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.append(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    textarea.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

export function renderPhoneQrModal(
  modalRootEl,
  { networkInfo = null, loading = false, error = null, onRetry, onClose }
) {
  if (!modalRootEl) {
    return;
  }

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.addEventListener("click", (evt) => {
    if (evt.target === backdrop) {
      onClose();
    }
  });

  const dialog = document.createElement("div");
  dialog.className = "modal-card";
  dialog.setAttribute("data-testid", "modal-phone-qr");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "qr-modal-title");

  const header = document.createElement("div");
  header.className = "modal-card__header";

  const title = document.createElement("h2");
  title.id = "qr-modal-title";
  title.className = "modal-card__title";
  title.textContent = "Open Stride56 on Your Phone";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "modal-close-btn";
  closeBtn.setAttribute("aria-label", "Close phone QR modal");
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", () => onClose());

  header.append(title, closeBtn);
  dialog.append(header);

  if (loading) {
    const loadingText = document.createElement("p");
    loadingText.textContent = "Detecting local Wi-Fi address and generating offline QR code…";
    dialog.append(loadingText);
  } else if (error) {
    const errBox = document.createElement("div");
    errBox.className = "warning-banner warning-banner--danger";
    errBox.setAttribute("role", "alert");
    errBox.textContent = error;

    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "btn btn--primary btn--lg btn--full";
    retryBtn.textContent = "Retry Network Lookup";
    retryBtn.addEventListener("click", () => onRetry());

    dialog.append(errBox, retryBtn);
  } else if (networkInfo) {
    const isStandalone = networkInfo.mode === "standalone";
    const intro = document.createElement("p");
    intro.textContent = isStandalone
      ? "Stride56 is running in Standalone On-Device Mode — all progress is saved privately on your phone and works offline with no laptop needed."
      : "Connect your phone to the same Wi-Fi network, point your camera at this QR code, and train directly in Safari or Chrome.";

    dialog.append(intro);

    if (!isStandalone) {
      const qrWrap = document.createElement("div");
      qrWrap.className = "qr-box";
      qrWrap.setAttribute("data-testid", "qr-code-svg");

      const svgEl = parseSafeSvgElement(
        networkInfo.qrSvg,
        `QR code to open Stride56 at ${networkInfo.primaryMobileUrl}`
      );
      if (svgEl) {
        qrWrap.append(svgEl);
      } else {
        const fallback = document.createElement("span");
        fallback.textContent = "QR preview unavailable — use the URL below.";
        qrWrap.append(fallback);
      }
      dialog.append(qrWrap);
    }

    const urlBox = document.createElement("div");
    urlBox.className = "lan-url-box";
    const urlCode = document.createElement("code");
    urlCode.className = "lan-url-code";
    urlCode.setAttribute("data-testid", "lan-url-text");
    urlCode.textContent = networkInfo.primaryMobileUrl || networkInfo.localhostUrl || "";
    urlBox.append(urlCode);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn--primary btn--lg btn--full";
    copyBtn.setAttribute("data-testid", "btn-copy-lan-url");
    copyBtn.setAttribute("aria-label", isStandalone ? "Copy app link" : "Copy mobile LAN URL");
    copyBtn.textContent = isStandalone ? "Copy App Link" : "Copy Mobile URL";

    let copyResetTimer = null;
    copyBtn.addEventListener("click", async () => {
      const targetUrl = networkInfo.primaryMobileUrl || networkInfo.localhostUrl || "";
      const copied = await copyTextWithLanFallback(targetUrl);
      copyBtn.textContent = copied
        ? isStandalone
          ? "Copied App Link ✓"
          : "Copied Mobile URL ✓"
        : "Select & Copy URL Above";
      if (copyResetTimer) clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => {
        copyBtn.textContent = isStandalone ? "Copy App Link" : "Copy Mobile URL";
      }, 2000);
    });

    dialog.append(urlBox, copyBtn);

    if (isStandalone && typeof navigator !== "undefined" && typeof navigator.share === "function") {
      const shareBtn = document.createElement("button");
      shareBtn.type = "button";
      shareBtn.className = "btn btn--outline btn--lg btn--full";
      shareBtn.setAttribute("data-testid", "btn-share-app-url");
      shareBtn.textContent = "Share Link to Phone";
      shareBtn.addEventListener("click", () => {
        const targetUrl = networkInfo.primaryMobileUrl || window.location.href;
        navigator
          .share({
            title: "Stride56 — Masters Runner Training",
            text: "Open your weekly running, strength, balance & yoga dashboard:",
            url: targetUrl,
          })
          .catch(() => {});
      });
      dialog.append(shareBtn);
    }

    const extraUrls = (networkInfo.lanUrls || []).filter(
      (u) => u !== networkInfo.primaryMobileUrl
    );
    if (extraUrls.length > 0) {
      const altBox = document.createElement("p");
      altBox.className = "weekly-summary__sub";
      altBox.textContent = `Other local addresses: ${extraUrls.join(", ")}`;
      dialog.append(altBox);
    }

    const installSteps = document.createElement("div");
    installSteps.className = "install-steps";
    const stepHeading = document.createElement("strong");
    stepHeading.textContent = "Add to Home Screen (Full-Screen App):";
    const iosStep = document.createElement("span");
    iosStep.textContent = "iPhone (Safari): Tap Share → Add to Home Screen → Add.";
    const androidStep = document.createElement("span");
    androidStep.textContent = "Android (Chrome): Tap Menu (⋮) → Add to Home screen / Install.";
    installSteps.append(stepHeading, iosStep, androidStep);
    dialog.append(installSteps);
  }

  backdrop.append(dialog);
  modalRootEl.replaceChildren(backdrop);
  closeBtn.focus();
}
