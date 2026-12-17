// Common value normalizers shared by cards, presets and the novel reader.
export const PRESENTATION_STYLES = ["prose", "interactive", "game"];

// Only a positive, finite limit from the catalog constrains an upload.
export function normalizeByteLimit(value) {
  const bytes = Number(value);
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
}

export function validateFileSize(file, maxBytes) {
  if (!Number.isFinite(file?.size) || file.size <= 0) {
    return { ok: false, code: "empty" };
  }
  const limit = normalizeByteLimit(maxBytes);
  if (limit !== null && file.size > limit) {
    return { ok: false, code: "size", limit };
  }
  return { ok: true };
}

/**
 * Normalize a choices object ({ prompt, options }) preserving optional tag and summary
 * while staying backward-compatible with legacy string or {label, text} options.
 */
export function normalizeChoicesPayload(rawChoices) {
  if (!rawChoices || typeof rawChoices !== "object" || Array.isArray(rawChoices)) return null;
  const rawOptions = Array.isArray(rawChoices.options) ? rawChoices.options : [];
  const options = [];
  for (const item of rawOptions) {
    let tag = "";
    let label = "";
    let summary = "";
    let text = "";
    if (typeof item === "string") {
      label = item.trim();
      text = label;
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      if (typeof item.tag === "string") {
        tag = item.tag.trim();
      }
      label = String(item.label ?? item.text ?? item.value ?? "").trim();
      if (typeof item.summary === "string") {
        summary = item.summary.trim();
      }
      text = String(item.text ?? item.value ?? item.label ?? "").trim();
    }
    if (!label || !text || text.trimStart().startsWith("/")) continue;
    options.push({ tag, label, summary, text });
  }
  if (!options.length) return null;
  const prompt = String(rawChoices.prompt ?? rawChoices.question ?? "").trim();
  return { prompt, options };
}

/**
 * Normalize public card-authored state fields from backend stateFields array.
 * Strictly allowlists public display properties (never forwards options/private fields).
 */
export function normalizeStateFields(rawFields) {
  if (!Array.isArray(rawFields)) return [];
  const out = [];
  for (const item of rawFields) {
    if (!item || typeof item !== "object") continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    const label = typeof item.label === "string" ? item.label.trim() : "";
    const type = item.type;
    if (!key || !label) continue;
    if (type === "number") {
      if (typeof item.value !== "number" || !Number.isFinite(item.value)) continue;
      const entry = { key, label, type, value: item.value };
      if (typeof item.min === "number" && Number.isFinite(item.min)) entry.min = item.min;
      if (typeof item.max === "number" && Number.isFinite(item.max)) entry.max = item.max;
      out.push(entry);
    } else if (type === "list") {
      const listVal = Array.isArray(item.value)
        ? item.value.filter((v) => typeof v === "string")
        : [];
      out.push({ key, label, type, value: listVal });
    } else if (type === "enum" || type === "text") {
      out.push({
        key,
        label,
        type,
        value: typeof item.value === "string" ? item.value : String(item.value ?? ""),
      });
    }
  }
  return out;
}

/**
 * Sanitize a character name into a safe download filename for PNG, JSON, or CHARX export.
 * @param {string} name
 * @param {string} [format] Other or omitted formats use JSON.
 */
export function sanitizeDownloadFilename(name, format) {
  const ext = format === "png" ? ".png" : format === "charx" ? ".charx" : ".json";
  const cleaned = String(name || "")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 80)
    .trim();
  return `${cleaned || "character"}${ext}`;
}

export function normalizeOptionalId(rawId) {
  return typeof rawId === "string" && rawId.length > 0 ? rawId : null;
}

/**
 * Normalize session/launch presentation style into 'prose' | 'interactive' | 'game'.
 */
export function normalizePresentationStyle(rawStyle) {
  if (rawStyle === "prose" || rawStyle === "game" || rawStyle === "interactive") {
    return rawStyle;
  }
  return "interactive";
}

/**
 * Compute effective story choices availability (prose suppresses choices without clearing enableStoryChoices).
 */
export function resolveEffectiveStoryChoices(rawState) {
  const src = rawState && typeof rawState === "object" ? rawState : {};
  if (src.effectiveStoryChoices !== undefined) {
    return Boolean(src.effectiveStoryChoices);
  }
  return src.enableStoryChoices !== false && normalizePresentationStyle(src.presentationStyle) !== "prose";
}

export function nonNegativeInt(raw) {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

export function normalizeTavernGreetingCount(raw) {
  if (raw === null || raw === undefined || typeof raw === "boolean") {
    return 1;
  }
  if (typeof raw === "string" && !raw.trim()) {
    return 1;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 1;
  return Math.round(num);
}

export function normalizeStringList(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => item.trim());
}

/**
 * Normalize Tavern session displayPreview payloads ({ text, changed, matches } | null).
 */
export function normalizeDisplayPreview(rawPreview) {
  if (!rawPreview || typeof rawPreview !== "object" || Array.isArray(rawPreview)) {
    return null;
  }
  return {
    text: typeof rawPreview.text === "string" ? rawPreview.text : "",
    changed: Boolean(rawPreview.changed),
    matches: nonNegativeInt(rawPreview.matches),
  };
}

/**
 * Normalize Tavern quick-reply presets ({ id, label, text }).
 */
export function normalizeTavernQuickReplies(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const label = typeof item.label === "string" ? item.label.trim() : "";
    const text = typeof item.text === "string" ? item.text : "";
    if (!id || !label || !text.trim() || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label, text });
  }
  return out;
}

/**
 * Normalize Tavern group-chat guest entries ({ cardId, name, hasPortrait, entryContext, introduced }).
 */
export function normalizeTavernGuests(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const cardId = typeof item.cardId === "string" ? item.cardId.trim() : "";
    if (!cardId || seen.has(cardId)) continue;
    seen.add(cardId);
    const name =
      typeof item.name === "string" && item.name.trim() ? item.name.trim() : cardId;
    const entryContext =
      typeof item.entryContext === "string" ? item.entryContext.trim() : "";
    out.push({
      cardId,
      name,
      hasPortrait: Boolean(item.hasPortrait),
      entryContext,
      introduced: Boolean(item.introduced),
    });
  }
  return out;
}
