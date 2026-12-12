function normalizeBasePrefix(rawPath) {
  if (typeof rawPath !== "string" || !rawPath) return "";
  const trimmed = rawPath.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function extractExtPrefixFromUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  const idx = rawUrl.indexOf("/api/ext/");
  if (idx < 0) return null;
  const before = rawUrl.slice(0, idx);
  if (/^https?:\/\//i.test(before)) {
    try {
      return normalizeBasePrefix(new URL(before).pathname);
    } catch {
      return null;
    }
  }
  return normalizeBasePrefix(before);
}

function readOriginAndPrefix(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return {
      origin: parsed.origin,
      basePath: normalizeBasePrefix(parsed.pathname),
    };
  } catch {
    return null;
  }
}

/**
 * Resolve HTTP/WebSocket host origin and reverse-proxy base path for KT owner bridges.
 */
export function resolveKtHostBase(options) {
  const opts = options && typeof options === "object" ? options : {};
  const hostInfo = opts.hostInfo && typeof opts.hostInfo === "object" ? opts.hostInfo : null;
  const loc =
    opts.location ||
    (typeof window !== "undefined" && window.location ? window.location : null);
  const doc = opts.document || (typeof document !== "undefined" ? document : null);
  const kt = opts.kt || null;
  const moduleUrl =
    typeof opts.moduleUrl === "string"
      ? opts.moduleUrl
      : typeof import.meta !== "undefined" && typeof import.meta.url === "string"
        ? import.meta.url
        : "";

  let assetUrl = typeof opts.assetUrl === "string" ? opts.assetUrl : "";
  if (!assetUrl && kt && typeof kt.assetUrl === "function") {
    try {
      assetUrl = kt.assetUrl("index.js");
    } catch {
      assetUrl = "";
    }
  }

  let origin = "";
  let basePath = "";

  if (
    hostInfo &&
    hostInfo.sameOrigin === false &&
    typeof hostInfo.url === "string" &&
    hostInfo.url.trim()
  ) {
    const remote = readOriginAndPrefix(hostInfo.url);
    if (remote) {
      origin = remote.origin;
      basePath = remote.basePath;
    }
  }

  if (!origin && loc && loc.host) {
    const proto = loc.protocol === "https:" ? "https:" : "http:";
    origin = `${proto}//${loc.host}`;
  }
  if (!origin && /^https?:\/\//i.test(assetUrl)) {
    try {
      origin = new URL(assetUrl).origin;
    } catch {
      origin = "";
    }
  }
  if (!origin && /^https?:\/\//i.test(moduleUrl)) {
    try {
      origin = new URL(moduleUrl).origin;
    } catch {
      origin = "";
    }
  }

  if (!basePath) {
    const explicitBase =
      typeof opts.basePath === "string" ? normalizeBasePrefix(opts.basePath) : "";
    const fromAsset = extractExtPrefixFromUrl(assetUrl);
    const fromModule = extractExtPrefixFromUrl(moduleUrl);
    let fromBaseTag = null;
    const baseHref =
      typeof opts.baseHref === "string"
        ? opts.baseHref
        : doc && typeof doc.querySelector === "function"
          ? doc.querySelector("base[href]")?.getAttribute?.("href") || ""
          : "";
    if (baseHref) {
      try {
        const resolvedBase = new URL(baseHref, origin || "http://placeholder.local");
        fromBaseTag = normalizeBasePrefix(resolvedBase.pathname);
      } catch {
        fromBaseTag = null;
      }
    }
    basePath = explicitBase || fromAsset || fromModule || fromBaseTag || "";
  }

  const wsScheme = origin.startsWith("https:")
    ? "wss:"
    : loc && loc.protocol === "https:"
      ? "wss:"
      : "ws:";
  const authority = origin.replace(/^https?:\/\//i, "");
  const httpBase = origin ? `${origin}${basePath}` : basePath;
  const wsBase = authority ? `${wsScheme}//${authority}${basePath}` : basePath;

  return {
    origin,
    basePath,
    httpBase,
    wsBase,
  };
}

/**
 * Resolve the relative kt.api owner endpoint path ("../../extensions/owner/state" or "call").
 */
export function resolveOwnerApiPath(endpoint) {
  const action = endpoint === "call" ? "call" : "state";
  return `../../extensions/owner/${action}`;
}

/**
 * Build the /ws/extensions/owner WebSocket URL respecting reverse-proxy base paths.
 */
export function resolveOwnerWsUrl(options) {
  const { wsBase } = resolveKtHostBase(options);
  if (!wsBase || (!wsBase.startsWith("ws://") && !wsBase.startsWith("wss://"))) {
    return "";
  }
  return `${wsBase}/ws/extensions/owner`;
}

/**
 * Invoke KT's owner HTTP endpoint via kt.api.request while preserving explicit
 * owner, session_id, and creature_id targeting.
 */
export async function callOwnerEndpoint(kt, request) {
  if (!kt?.api?.request) {
    throw new Error("KT extension API bridge is unavailable");
  }
  const opts = request && typeof request === "object" ? request : {};
  const endpoint = opts.endpoint === "call" ? "call" : "state";
  const data = {
    owner: String(opts.owner || ""),
    session_id: String(opts.sessionId || ""),
    creature_id: String(opts.creatureId || ""),
  };
  if (endpoint === "call") {
    data.action = String(opts.action || "");
    data.args = opts.args && typeof opts.args === "object" ? opts.args : {};
  }
  return await kt.api.request({
    method: "POST",
    url: resolveOwnerApiPath(endpoint),
    data,
  });
}
