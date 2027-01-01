/**
 * LAN IPv4 Discovery & Offline QR Code Generation (Stride50).
 *
 * Discovers private LAN IPv4 interfaces for mobile phone/tablet access on local Wi-Fi,
 * supports PUBLIC_HOST overrides, and generates offline SVG + terminal QR codes via qrcode@1.5.4.
 */

import os from "node:os";
import QRCode from "qrcode";

const EXCLUDED_IFACE_RE =
  /^(lo|lo\d+|docker\d*|br-[a-f0-9]+|veth[\w.-]*|virbr\d*|cni\d*|flannel[\w.-]*|cali[\w.-]*|kube-[\w.-]+|podman\d*|lxc[\w.-]*|lxd[\w.-]*|vboxnet\d*|vmnet\d*|bridge\d*|utun\d*|tun\d*|tap\d*|awdl\d*|llw\d*|anpi\d*|wg\d*|tailscale\d*|zt[\w.-]*|vEthernet.*|Hyper-V.*|WSL.*)$/i;

const WIFI_PREFERRED_RE = /^(en0|wlan\d*|wlp[\w.-]*|wi-?fi.*)$/i;
const ETH_PREFERRED_RE = /^(en\d+|enp[\w.-]*|ens[\w.-]*|eno[\w.-]*|eth\d+|ethernet.*)$/i;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

const MAX_QR_CACHE_ENTRIES = 32;
const qrSvgCache = new Map();

/**
 * Returns true if the network interface name corresponds to loopback, container,
 * VPN, hypervisor, or virtual bridge interfaces that should not be advertised to phones.
 */
export function isVirtualOrExcludedInterface(name) {
  if (typeof name !== "string" || name.trim() === "") {
    return true;
  }
  return EXCLUDED_IFACE_RE.test(name.trim());
}

/**
 * Validates and classifies an IPv4 dotted-quad address.
 */
export function classifyIpv4(address) {
  if (typeof address !== "string") {
    return { valid: false, excluded: true, isPrivateRfc1918: false, rfc1918Tier: 0 };
  }
  const match = IPV4_RE.exec(address.trim());
  if (!match) {
    return { valid: false, excluded: true, isPrivateRfc1918: false, rfc1918Tier: 0 };
  }

  const octets = [];
  for (let i = 1; i <= 4; i += 1) {
    const raw = match[i];
    if (raw.length > 1 && raw.startsWith("0")) {
      return { valid: false, excluded: true, isPrivateRfc1918: false, rfc1918Tier: 0 };
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      return { valid: false, excluded: true, isPrivateRfc1918: false, rfc1918Tier: 0 };
    }
    octets.push(n);
  }

  const [a, b] = octets;

  // Hard-excluded ranges: unspecified 0.0.0.0/8, loopback 127.0.0.0/8,
  // link-local APIPA 169.254.0.0/16, multicast & reserved 224.0.0.0/4+
  if (a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224) {
    return { valid: true, excluded: true, isPrivateRfc1918: false, rfc1918Tier: 0 };
  }

  // RFC1918 private LAN tiers (192.168.x.x > 10.x.x.x > 172.16-31.x.x)
  if (a === 192 && b === 168) {
    return { valid: true, excluded: false, isPrivateRfc1918: true, rfc1918Tier: 3 };
  }
  if (a === 10) {
    return { valid: true, excluded: false, isPrivateRfc1918: true, rfc1918Tier: 2 };
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return { valid: true, excluded: false, isPrivateRfc1918: true, rfc1918Tier: 1 };
  }

  return { valid: true, excluded: false, isPrivateRfc1918: false, rfc1918Tier: 0 };
}

function scoreInterface(name, info) {
  let score =
    info.rfc1918Tier === 3
      ? 300
      : info.rfc1918Tier === 2
        ? 250
        : info.rfc1918Tier === 1
          ? 200
          : 100;

  if (WIFI_PREFERRED_RE.test(name)) {
    score += 60;
  } else if (ETH_PREFERRED_RE.test(name)) {
    score += 40;
  }

  return score;
}

/**
 * Discovers, filters, ranks, and deduplicates reachable LAN IPv4 interfaces.
 */
export function discoverLanInterfaces({ networkInterfaces = os.networkInterfaces } = {}) {
  let raw;
  try {
    raw = typeof networkInterfaces === "function" ? networkInterfaces() : networkInterfaces || {};
  } catch {
    return [];
  }

  if (!raw || typeof raw !== "object") {
    return [];
  }

  const candidates = [];

  for (const [name, entries] of Object.entries(raw)) {
    if (!Array.isArray(entries) || isVirtualOrExcludedInterface(name)) {
      continue;
    }

    for (const entry of entries) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const isIpv4 = entry.family === "IPv4" || entry.family === 4;
      if (!isIpv4 || entry.internal === true) {
        continue;
      }

      const info = classifyIpv4(entry.address);
      if (!info.valid || info.excluded) {
        continue;
      }

      candidates.push({
        name,
        address: entry.address.trim(),
        cidr: typeof entry.cidr === "string" ? entry.cidr : null,
        isPrivateRfc1918: info.isPrivateRfc1918,
        score: scoreInterface(name, info),
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
  });

  const seenAddresses = new Set();
  const result = [];
  for (const item of candidates) {
    if (seenAddresses.has(item.address)) {
      continue;
    }
    seenAddresses.add(item.address);
    result.push({
      name: item.name,
      address: item.address,
      cidr: item.cidr,
      isPrivateRfc1918: item.isPrivateRfc1918,
    });
  }

  return result;
}

function parseRawAuthority(authority, { allowUnbracketedIpv6 = false } = {}) {
  if (typeof authority !== "string" || authority === "") {
    return null;
  }
  // Reject any userinfo (including bare "@"), backslashes, or whitespace
  if (authority.includes("@") || authority.includes("\\") || /\s/.test(authority)) {
    return null;
  }

  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx === -1) {
      return null;
    }
    const hostPart = authority.slice(0, closeIdx + 1);
    const rest = authority.slice(closeIdx + 1);
    if (rest === "") {
      return { host: hostPart, explicitPort: null };
    }
    if (!rest.startsWith(":")) {
      return null;
    }
    const portStr = rest.slice(1);
    if (!/^\d+$/.test(portStr)) {
      return null;
    }
    const portNum = Number(portStr);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
    return { host: hostPart, explicitPort: portNum };
  }

  const firstColon = authority.indexOf(":");
  if (firstColon === -1) {
    return { host: authority, explicitPort: null };
  }

  const lastColon = authority.lastIndexOf(":");
  if (firstColon !== lastColon) {
    if (!allowUnbracketedIpv6) {
      return null;
    }
    return { host: `[${authority}]`, explicitPort: null };
  }

  // Exactly one colon -> must be host:port with non-empty integer port in 1..65535
  const hostPart = authority.slice(0, firstColon);
  const portStr = authority.slice(firstColon + 1);
  if (hostPart === "" || !/^\d+$/.test(portStr)) {
    return null;
  }
  const portNum = Number(portStr);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return null;
  }
  return { host: hostPart, explicitPort: portNum };
}

function isValidNormalizedHostname(hostname) {
  if (typeof hostname !== "string" || hostname.length === 0 || hostname.length > 253) {
    return false;
  }
  // Bracketed IPv6 literal already validated by WHATWG URL parser
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return true;
  }
  if (hostname.startsWith(".") || hostname.endsWith(".") || hostname.includes("..")) {
    return false;
  }
  const labels = hostname.split(".");
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
  );
}

/**
 * Normalizes a user-supplied PUBLIC_HOST override into a clean origin URL (http(s)://host[:port]).
 * Rejects ASCII/C1 control characters, userinfo, port :0, trailing empty colons, malformed hostnames,
 * and non-HTTP(S) schemes; preserves standard port 443 on `https://host` without appending the local HTTP port.
 * Returns null if blank or invalid.
 */
export function normalizePublicHostUrl(publicHost, port) {
  if (typeof publicHost !== "string") {
    return null;
  }
  if (/[\x00-\x1f\x7f-\x9f]/.test(publicHost)) {
    return null;
  }
  const trimmed = publicHost.trim();
  if (trimmed === "" || /\s/.test(trimmed) || trimmed.includes("\\")) {
    return null;
  }

  const numericPort = Number(port);
  const validPort = Number.isInteger(numericPort) && numericPort > 0 && numericPort <= 65535;

  let scheme;
  let rawAuthority;
  let allowUnbracketedIpv6 = false;

  const schemeMatch = /^(https?):\/\//i.exec(trimmed);
  if (schemeMatch) {
    scheme = `${schemeMatch[1].toLowerCase()}:`;
    const afterScheme = trimmed.slice(schemeMatch[0].length);
    const delimMatch = /[/?#]/.exec(afterScheme);
    rawAuthority = delimMatch ? afterScheme.slice(0, delimMatch.index) : afterScheme;
  } else {
    if (trimmed.includes("://") || trimmed.includes("?") || trimmed.includes("#")) {
      return null;
    }
    const stripped = trimmed.replace(/\/+$/, "");
    if (stripped === "" || stripped.includes("/")) {
      return null;
    }
    scheme = "http:";
    rawAuthority = stripped;
    allowUnbracketedIpv6 = true;
  }

  const auth = parseRawAuthority(rawAuthority, { allowUnbracketedIpv6 });
  if (!auth) {
    return null;
  }

  let candidate;
  if (auth.explicitPort !== null) {
    candidate = `${scheme}//${auth.host}:${auth.explicitPort}`;
  } else if (scheme === "https:") {
    // Preserve standard HTTPS port 443 rather than injecting the local HTTP port
    candidate = `https://${auth.host}`;
  } else {
    candidate = validPort ? `http://${auth.host}:${numericPort}` : `http://${auth.host}`;
  }

  try {
    const validated = new URL(candidate);
    if (
      (validated.protocol !== "http:" && validated.protocol !== "https:") ||
      !isValidNormalizedHostname(validated.hostname) ||
      validated.username !== "" ||
      validated.password !== "" ||
      validated.port === "0"
    ) {
      return null;
    }
    if (schemeMatch) {
      const fullParsed = new URL(trimmed);
      if (
        (fullParsed.protocol !== "http:" && fullParsed.protocol !== "https:") ||
        !isValidNormalizedHostname(fullParsed.hostname) ||
        fullParsed.username !== "" ||
        fullParsed.password !== "" ||
        fullParsed.port === "0"
      ) {
        return null;
      }
    }
    return validated.origin;
  } catch {
    return null;
  }
}

/**
 * Generates an offline, responsive SVG QR code matching the Stride50 daylight palette.
 */
export async function generateQrSvg(url) {
  if (typeof url !== "string" || url.trim() === "") {
    throw new Error("Cannot generate QR SVG for an empty URL.");
  }

  const cached = qrSvgCache.get(url);
  if (cached !== undefined) {
    return cached;
  }

  const rawSvg = await QRCode.toString(url, {
    type: "svg",
    errorCorrectionLevel: "M",
    margin: 2,
    color: {
      dark: "#1C1917",
      light: "#FFFFFF",
    },
  });
  const svg = rawSvg.trim();

  if (qrSvgCache.size >= MAX_QR_CACHE_ENTRIES) {
    const oldestKey = qrSvgCache.keys().next().value;
    qrSvgCache.delete(oldestKey);
  }
  qrSvgCache.set(url, svg);

  return svg;
}

/**
 * Generates a compact UTF-8 half-block terminal QR code for startup banner display.
 */
export async function generateTerminalQr(url) {
  if (typeof url !== "string" || url.trim() === "") {
    throw new Error("Cannot generate terminal QR for an empty URL.");
  }
  return QRCode.toString(url, {
    type: "terminal",
    small: true,
    errorCorrectionLevel: "M",
    margin: 1,
  });
}

/**
 * Builds the complete Contract 3 `/api/network-info` payload.
 */
export async function getNetworkInfo({
  port,
  host = "0.0.0.0",
  publicHost = null,
  networkInterfaces = os.networkInterfaces,
} = {}) {
  const numericPort = Number(port);
  const formatHttpOrigin = (hostName) =>
    numericPort === 80 ? `http://${hostName}` : `http://${hostName}:${numericPort}`;
  const localhostUrl = formatHttpOrigin("localhost");
  const interfaces = discoverLanInterfaces({ networkInterfaces });
  const discoveredUrls = interfaces.map((iface) => formatHttpOrigin(iface.address));
  const overrideUrl = normalizePublicHostUrl(publicHost, numericPort);

  const lanUrls = overrideUrl
    ? [overrideUrl, ...discoveredUrls.filter((u) => u !== overrideUrl)]
    : discoveredUrls;

  const primaryMobileUrl = overrideUrl || discoveredUrls[0] || localhostUrl;
  const qrSvg = await generateQrSvg(primaryMobileUrl);

  return {
    port: numericPort,
    host,
    localhostUrl,
    lanUrls,
    primaryMobileUrl,
    qrSvg,
    interfaces,
  };
}
