/**
 * Pure helper utilities for kt-roleplay UI components.
 * Keeps file encoding, validation, placeholder preview, safe persona extraction,
 * choice fence parsing, and novel projection allowlisting side-effect-free.
 */

export const DEFAULT_MAX_CARD_BYTES = 12 * 1024 * 1024;
export const DEFAULT_MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_WORLDBOOK_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_PRESET_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_NOVEL_MEDIA_BYTES = 8 * 1024 * 1024;
export const PRESENTATION_STYLES = ["prose", "interactive", "game"];

export function validateWorldbookFile(file, maxBytes) {
  if (!file || typeof file.size !== "number" || file.size <= 0) {
    return { ok: false, code: "size" };
  }
  const limit = Number(maxBytes);
  if (Number.isFinite(limit) && limit > 0 && file.size > limit) {
    return { ok: false, code: "size" };
  }
  return { ok: true };
}

export function stripWorldbookExtension(filename) {
  const raw = String(filename || "").trim();
  const stripped = raw.toLowerCase().endsWith(".json") ? raw.slice(0, -5).trim() : raw;
  return (stripped || "Worldbook").slice(0, 120);
}

export function normalizeWorldbookDiagnostics(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const totalEntries = Number(raw.totalEntries);
  const supportedEntries = Number(raw.supportedEntries);
  if (!Number.isFinite(totalEntries) || !Number.isFinite(supportedEntries)) return null;
  const rawIssues = Array.isArray(raw.issues) ? raw.issues : [];
  const issues = rawIssues
    .filter((item) => item && typeof item === "object" && typeof item.code === "string" && item.code)
    .map((item) => ({
      code: item.code,
      count: Math.max(0, Number(item.count) || 0),
    }))
    .filter((item) => item.count > 0);
  const skippedEntries = Math.max(
    0,
    totalEntries - supportedEntries,
    issues.reduce((sum, item) => sum + item.count, 0),
  );
  return {
    totalEntries: Math.max(0, totalEntries),
    supportedEntries: Math.max(0, supportedEntries),
    skippedEntries,
    issues,
  };
}

export function normalizeWorldbookEntries(rawEntries) {
  if (!Array.isArray(rawEntries)) return [];
  return rawEntries.map((item, idx) => {
    const src = item && typeof item === "object" ? item : {};
    const index = Number.isInteger(src.index) ? src.index : idx;
    const keys = Array.isArray(src.keys) ? src.keys.filter((k) => typeof k === "string" && k.trim()) : [];
    const secondaryKeys = Array.isArray(src.secondaryKeys)
      ? src.secondaryKeys.filter((k) => typeof k === "string" && k.trim())
      : [];
    return {
      index,
      name: typeof src.name === "string" ? src.name.trim() : "",
      content: typeof src.content === "string" ? src.content : "",
      keys,
      secondaryKeys,
      position: typeof src.position === "string" ? src.position : null,
      enabled: Boolean(src.enabled),
      issue: typeof src.issue === "string" && src.issue ? src.issue : null,
    };
  });
}

const STORY_OR_INSTRUCTION_LINE_RE =
  /(\{\{(char|user|original)\}\}|<\/?[a-z_]+>|^(system|instruction|rules?|scenario|example|dialogue|plot)\s*:|^\s*["“「*])/i;

/**
 * Validate a selected character card file without rejecting unexpected filename extensions.
 */
export function validateCardFile(file, maxBytes, maxArchiveBytes) {
  const name = String(file?.name || "").toLowerCase();
  const mime = String(file?.type || "").toLowerCase();
  const isArchiveHint =
    name.endsWith(".charx") || name.endsWith(".zip") || mime === "application/zip";
  const isPngHint = name.endsWith(".png") || mime === "image/png";
  const inferredKind = isArchiveHint ? "charx" : isPngHint ? "png" : "json";
  if (!file || typeof file.size !== "number" || file.size <= 0) {
    return { ok: false, code: "size", kind: inferredKind };
  }
  const archiveCeiling = Number(maxArchiveBytes);
  const cardCeiling = Number(maxBytes);
  const ceiling =
    Number.isFinite(archiveCeiling) && archiveCeiling > 0
      ? archiveCeiling
      : Number.isFinite(cardCeiling) && cardCeiling > 0
        ? cardCeiling
        : 0;
  if (ceiling > 0 && file.size > ceiling) {
    return {
      ok: false,
      code: "size",
      kind: Number.isFinite(archiveCeiling) && archiveCeiling > 0 ? "charx" : inferredKind,
    };
  }
  return { ok: true, kind: inferredKind };
}

/**
 * Read a browser File into ASCII Base64 in bounded chunks.
 */
export async function readFileAsBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

/**
 * Preview-only expansion for {{char}} and {{user}} placeholders.
 */
export function expandPlaceholders(text, charName = "", userName = "") {
  const src = typeof text === "string" ? text : "";
  if (!src) return "";
  return src.replace(/\{\{(char|user)\}\}/g, (_, key) => {
    if (key === "char") return charName || "{{char}}";
    return userName || "{{user}}";
  });
}

/**
 * Extract a conservative, user-editable persona draft from a card.
 * Never passes plot-heavy or instruction-laden descriptions verbatim as confirmed appearance.
 */
export function extractSafePersonaDraft(cardDetail) {
  const fields = cardDetail?.fields || {};
  const rawName = String(fields.name || cardDetail?.name || "").trim();
  const rawPersonality = String(fields.personality || "").trim();
  const rawDescription = String(fields.description || "").trim();

  const safeLines = [];
  let charCount = 0;
  for (const rawLine of rawDescription.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (STORY_OR_INSTRUCTION_LINE_RE.test(line)) continue;
    if (charCount + line.length > 260) break;
    safeLines.push(line);
    charCount += line.length;
  }

  return {
    name: rawName,
    appearance: safeLines.join(" "),
    personality: rawPersonality.slice(0, 400),
    voice: "",
  };
}

/**
 * Build the list of opening greetings from card fields.
 */
export function collectGreetings(fields) {
  if (!fields || typeof fields !== "object") return [];
  const list = [];
  if (typeof fields.first_mes === "string") {
    list.push(fields.first_mes);
  }
  if (Array.isArray(fields.alternate_greetings)) {
    for (const item of fields.alternate_greetings) {
      if (typeof item === "string") list.push(item);
    }
  }
  return list;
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
        tag = item.tag.trim().slice(0, 24);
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
 * Parse a closed ```kt_roleplay.choices``` fenced block into prompt + clickable options.
 * Returns null on invalid payloads so the caller falls back to raw text.
 */
export function parseChoiceFence(source) {
  if (typeof source !== "string" || !source.trim()) return null;
  try {
    const parsed = JSON.parse(source);
    return normalizeChoicesPayload(parsed);
  } catch {
    return null;
  }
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
 */
export function sanitizeDownloadFilename(name, format = "json") {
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

/**
 * Decode an ASCII Base64 string into raw bytes for local Blob download.
 */
export function base64ToUint8Array(base64) {
  const binary = atob(String(base64 || ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const STRING_CARD_FIELDS = [
  "name",
  "description",
  "personality",
  "scenario",
  "first_mes",
  "mes_example",
  "creator_notes",
  "creator",
  "system_prompt",
  "post_history_instructions",
];

const ARRAY_CARD_FIELDS = ["alternate_greetings", "tags"];

/**
 * Normalize raw CardFields from edit_draft into a clean mutable draft object.
 */
export function cloneEditableFields(rawFields) {
  const src = rawFields && typeof rawFields === "object" ? rawFields : {};
  const out = {};
  for (const key of STRING_CARD_FIELDS) {
    out[key] = typeof src[key] === "string" ? src[key] : "";
  }
  for (const key of ARRAY_CARD_FIELDS) {
    out[key] = Array.isArray(src[key]) ? src[key].map((v) => String(v ?? "")) : [];
  }
  return out;
}

/**
 * Compute minimal patch of changed CardFields between original draft and edited draft.
 * Preserves multi-line newlines in text/greetings without stripping internal line breaks.
 */
export function diffCardFields(originalFields, editedFields) {
  const orig = cloneEditableFields(originalFields);
  const next = cloneEditableFields(editedFields);
  const patch = {};
  for (const key of STRING_CARD_FIELDS) {
    if (next[key] !== orig[key]) {
      patch[key] = next[key];
    }
  }
  for (const key of ARRAY_CARD_FIELDS) {
    const a = orig[key];
    const b = next[key];
    if (a.length !== b.length || a.some((val, idx) => val !== b[idx])) {
      patch[key] = [...b];
    }
  }
  return patch;
}

const STATE_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/**
 * Convert backend StateField[] into interactive form rows for the editor.
 */
export function cloneStateDefinitionsToForm(defs) {
  if (!Array.isArray(defs)) return [];
  return defs.map((item) => {
    const type = item?.type === "number" || item?.type === "enum" || item?.type === "list" ? item.type : "text";
    const visibility = item?.visibility === "private" ? "private" : "public";
    if (type === "number") {
      return {
        key: String(item?.key || ""),
        label: String(item?.label || ""),
        type,
        visibility,
        initialText: item?.initial !== undefined && item?.initial !== null ? String(item.initial) : "0",
        minText: item?.min !== undefined && item?.min !== null ? String(item.min) : "",
        maxText: item?.max !== undefined && item?.max !== null ? String(item.max) : "",
        options: [],
        listItems: [],
      };
    }
    if (type === "enum") {
      const options = Array.isArray(item?.options) ? item.options.map(String) : [];
      const initial = typeof item?.initial === "string" && options.includes(item.initial) ? item.initial : options[0] || "";
      return {
        key: String(item?.key || ""),
        label: String(item?.label || ""),
        type,
        visibility,
        initialText: initial,
        minText: "",
        maxText: "",
        options,
        listItems: [],
      };
    }
    if (type === "list") {
      return {
        key: String(item?.key || ""),
        label: String(item?.label || ""),
        type,
        visibility,
        initialText: "",
        minText: "",
        maxText: "",
        options: [],
        listItems: Array.isArray(item?.initial) ? item.initial.map(String) : [],
      };
    }
    return {
      key: String(item?.key || ""),
      label: String(item?.label || ""),
      type: "text",
      visibility,
      initialText: typeof item?.initial === "string" ? item.initial : "",
      minText: "",
      maxText: "",
      options: [],
      listItems: [],
    };
  });
}

function parseOptionalFiniteNumber(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return { present: false, ok: true, value: undefined };
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return { present: true, ok: false, value: NaN };
  return { present: true, ok: true, value: num };
}

/**
 * Validate interactive state definition rows and build strict StateField[] payload.
 * Returns { ok: true, definitions } or { ok: false, code, index, key }.
 */
export function buildStateDefinitionsPayload(rows) {
  if (!Array.isArray(rows)) return { ok: true, definitions: [] };
  const seenKeys = new Set();
  const definitions = [];

  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx] || {};
    const key = String(row.key ?? "").trim();
    const label = String(row.label ?? "").trim();
    const type = row.type;
    const visibility = row.visibility === "private" ? "private" : "public";

    if (!STATE_KEY_RE.test(key)) {
      return { ok: false, code: "key", index: idx, key };
    }
    if (seenKeys.has(key)) {
      return { ok: false, code: "duplicateKey", index: idx, key };
    }
    seenKeys.add(key);

    if (!label) {
      return { ok: false, code: "label", index: idx, key };
    }

    if (type === "number") {
      const minRes = parseOptionalFiniteNumber(row.minText);
      const maxRes = parseOptionalFiniteNumber(row.maxText);
      const initRes = parseOptionalFiniteNumber(row.initialText);
      if (!initRes.present || !initRes.ok) {
        return { ok: false, code: "numberInitial", index: idx, key };
      }
      if (!minRes.ok || !maxRes.ok) {
        return { ok: false, code: "numberBounds", index: idx, key };
      }
      if (minRes.present && maxRes.present && maxRes.value < minRes.value) {
        return { ok: false, code: "numberRangeOrder", index: idx, key };
      }
      if (
        (minRes.present && initRes.value < minRes.value) ||
        (maxRes.present && initRes.value > maxRes.value)
      ) {
        return { ok: false, code: "numberOutOfBounds", index: idx, key };
      }
      const out = { key, label, type: "number", initial: initRes.value, visibility };
      if (minRes.present) out.min = minRes.value;
      if (maxRes.present) out.max = maxRes.value;
      definitions.push(out);
    } else if (type === "enum") {
      const options = Array.isArray(row.options) ? row.options.map((v) => String(v)) : [];
      if (!options.length || new Set(options).size !== options.length) {
        return { ok: false, code: "enumOptions", index: idx, key };
      }
      const initial = String(row.initialText ?? "");
      if (!options.includes(initial)) {
        return { ok: false, code: "enumInitial", index: idx, key };
      }
      definitions.push({ key, label, type: "enum", initial, visibility, options });
    } else if (type === "list") {
      const listVal = Array.isArray(row.listItems) ? row.listItems.map((v) => String(v)) : [];
      definitions.push({ key, label, type: "list", initial: listVal, visibility });
    } else {
      definitions.push({
        key,
        label,
        type: "text",
        initial: String(row.initialText ?? ""),
        visibility,
      });
    }
  }

  return { ok: true, definitions };
}

/**
 * Compare original backend StateField[] with edited definitions to decide
 * whether stateDefinitions should be sent on save_copy.
 */
export function areStateDefinitionsEqual(origDefs, nextDefs) {
  const canonicalOrig = buildStateDefinitionsPayload(cloneStateDefinitionsToForm(origDefs));
  if (!canonicalOrig.ok) return false;
  return JSON.stringify(canonicalOrig.definitions) === JSON.stringify(nextDefs || []);
}

/**
 * Validate a selected PNG file for local portrait asset embedding.
 */
export function validatePortraitPngFile(file, maxBytes = DEFAULT_MAX_CARD_BYTES) {
  if (!file || typeof file.size !== "number" || file.size <= 0 || file.size > maxBytes) {
    return { ok: false, code: "size" };
  }
  const name = String(file.name || "").toLowerCase();
  const mime = String(file.type || "").toLowerCase();
  if (!name.endsWith(".png") && mime !== "image/png") {
    return { ok: false, code: "type" };
  }
  return { ok: true };
}

/**
 * Filter card state definitions strictly to public text/enum/number fields
 * eligible for portrait matching rules (never exposes private or list fields).
 */
export function extractPublicPortraitFields(stateDefinitions) {
  if (!Array.isArray(stateDefinitions)) return [];
  return stateDefinitions
    .filter(
      (f) =>
        f &&
        typeof f === "object" &&
        f.visibility === "public" &&
        (f.type === "text" || f.type === "number" || f.type === "enum") &&
        typeof f.key === "string" &&
        f.key.trim(),
    )
    .map((f) => ({
      key: f.key,
      label: String(f.label || f.key),
      type: f.type,
      min: typeof f.min === "number" && Number.isFinite(f.min) ? f.min : undefined,
      max: typeof f.max === "number" && Number.isFinite(f.max) ? f.max : undefined,
      options: f.type === "enum" && Array.isArray(f.options) ? f.options.map(String) : [],
    }));
}

/**
 * Convert backend portrait_draft.portraits into interactive form rows.
 */
export function clonePortraitsToForm(rawPortraits, publicFields = []) {
  if (!Array.isArray(rawPortraits)) return [];
  const fallbackField = publicFields[0]?.key || "";
  return rawPortraits.map((item) => {
    const hasField = typeof item?.field === "string" && item.field.length > 0;
    return {
      key: String(item?.key || ""),
      isDefault: !hasField,
      field: hasField ? item.field : fallbackField,
      equalsText:
        hasField && item?.equals !== undefined && item?.equals !== null ? String(item.equals) : "",
      data: typeof item?.data === "string" ? item.data : "",
    };
  });
}

/**
 * Validate portrait editor rows against backend PortraitAsset rules and build payload.
 * Returns { ok: true, portraits } or { ok: false, code, index, key }.
 */
export function buildPortraitsPayload(rows, publicFields = [], maxBytes = DEFAULT_MAX_CARD_BYTES) {
  if (!Array.isArray(rows)) return { ok: true, portraits: [] };
  const fieldMap = new Map(publicFields.map((f) => [f.key, f]));
  const seenKeys = new Set();
  const seenConditions = new Set();
  const portraits = [];
  let totalBase64Len = 0;

  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx] || {};
    const key = String(row.key ?? "").trim();
    if (!STATE_KEY_RE.test(key)) {
      return { ok: false, code: "key", index: idx, key };
    }
    if (seenKeys.has(key)) {
      return { ok: false, code: "duplicateKey", index: idx, key };
    }
    seenKeys.add(key);

    const data = typeof row.data === "string" ? row.data.trim() : "";
    if (!data) {
      return { ok: false, code: "missingImage", index: idx, key };
    }
    totalBase64Len += data.length;
    if (totalBase64Len > 4 * Math.ceil(maxBytes / 3)) {
      return { ok: false, code: "totalSize", index: idx, key };
    }

    if (row.isDefault) {
      if (seenConditions.has("__DEFAULT__")) {
        return { ok: false, code: "duplicateDefault", index: idx, key };
      }
      seenConditions.add("__DEFAULT__");
      portraits.push({ key, data });
      continue;
    }

    const fieldKey = String(row.field || "").trim();
    const fieldDef = fieldMap.get(fieldKey);
    if (!fieldDef) {
      return { ok: false, code: "invalidField", index: idx, key };
    }

    let equalsValue;
    if (fieldDef.type === "number") {
      const raw = String(row.equalsText ?? "").trim();
      const num = Number(raw);
      if (!raw || !Number.isFinite(num)) {
        return { ok: false, code: "invalidNumber", index: idx, key };
      }
      if (
        (fieldDef.min !== undefined && num < fieldDef.min) ||
        (fieldDef.max !== undefined && num > fieldDef.max)
      ) {
        return { ok: false, code: "numberOutOfBounds", index: idx, key };
      }
      equalsValue = num;
    } else if (fieldDef.type === "enum") {
      const val = String(row.equalsText ?? "");
      if (!fieldDef.options.includes(val)) {
        return { ok: false, code: "invalidEnum", index: idx, key };
      }
      equalsValue = val;
    } else {
      equalsValue = String(row.equalsText ?? "");
    }

    const condSig = `${fieldKey}\u0000${typeof equalsValue}:${String(equalsValue)}`;
    if (seenConditions.has(condSig)) {
      return { ok: false, code: "duplicateCondition", index: idx, key };
    }
    seenConditions.add(condSig);
    portraits.push({ key, field: fieldKey, equals: equalsValue, data });
  }

  return { ok: true, portraits };
}

export function normalizeMediaList(rawMedia) {
  if (!Array.isArray(rawMedia)) return [];
  const out = [];
  for (const item of rawMedia) {
    if (!item || typeof item !== "object") continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key) continue;
    out.push({
      key,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : key,
      kind: typeof item.kind === "string" ? item.kind.trim() : "",
    });
  }
  return out;
}

export function normalizeMediaIssues(rawIssues) {
  if (!rawIssues || typeof rawIssues !== "object" || Array.isArray(rawIssues)) return [];
  const out = [];
  for (const [code, rawCount] of Object.entries(rawIssues)) {
    const count = Number(rawCount);
    if (!code || !Number.isFinite(count) || count <= 0) continue;
    out.push({ code, count: Math.floor(count) });
  }
  return out;
}

/**
 * Detect supported image kind (png | jpeg | webp) and validate file size for novel media uploads.
 */
export function validateMediaImageFile(file, maxBytes) {
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Number(maxBytes)
    : DEFAULT_MAX_NOVEL_MEDIA_BYTES;
  if (!file || typeof file.size !== "number" || file.size <= 0 || file.size > limit) {
    return { ok: false, code: "size", kind: "" };
  }
  const name = String(file.name || "").toLowerCase();
  const mime = String(file.type || "").toLowerCase();
  let kind = "";
  if (mime === "image/png" || name.endsWith(".png")) {
    kind = "png";
  } else if (mime === "image/jpeg" || mime === "image/jpg" || name.endsWith(".jpg") || name.endsWith(".jpeg")) {
    kind = "jpeg";
  } else if (mime === "image/webp" || name.endsWith(".webp")) {
    kind = "webp";
  }
  if (!kind) {
    return { ok: false, code: "type", kind: "" };
  }
  return { ok: true, code: "", kind };
}

/**
 * Read a validated PNG/JPEG/WebP image file into a strict data URL matching novel_media.py.
 */
export async function readFileAsImageDataUrl(file, maxBytes) {
  const check = validateMediaImageFile(file, maxBytes);
  if (!check.ok) {
    throw new Error(check.code === "type" ? "Unsupported image type" : "Image file exceeds size limit");
  }
  const base64 = await readFileAsBase64(file);
  return `data:image/${check.kind};base64,${base64}`;
}

/**
 * Normalize a character sheet structure ({ meters, entries, lists }) without mutating input.
 */
export function normalizeSheet(rawSheet) {
  const src = rawSheet && typeof rawSheet === "object" && !Array.isArray(rawSheet) ? rawSheet : {};
  const rawMeters = Array.isArray(src.meters) ? src.meters : [];
  const rawEntries = Array.isArray(src.entries) ? src.entries : [];
  const rawLists = Array.isArray(src.lists) ? src.lists : [];

  const meters = [];
  for (const item of rawMeters) {
    if (!item || typeof item !== "object") continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    const current = Number(item.current);
    if (!key || !Number.isFinite(current)) continue;
    const rawMax = item.max === null || item.max === undefined ? null : Number(item.max);
    meters.push({
      key,
      label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : key,
      current,
      max: rawMax !== null && Number.isFinite(rawMax) ? rawMax : null,
      unit: typeof item.unit === "string" ? item.unit : "",
      visibility: item.visibility === "private" ? "private" : "public",
    });
  }

  const entries = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== "object") continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key) continue;
    entries.push({
      key,
      label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : key,
      value: typeof item.value === "string" ? item.value : String(item.value ?? ""),
      visibility: item.visibility === "private" ? "private" : "public",
    });
  }

  const lists = [];
  for (const item of rawLists) {
    if (!item || typeof item !== "object") continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key) continue;
    const items = Array.isArray(item.items) ? item.items.map((v) => String(v ?? "")).filter(Boolean) : [];
    lists.push({
      key,
      label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : key,
      items,
      visibility: item.visibility === "private" ? "private" : "public",
    });
  }

  return { meters, entries, lists };
}

/**
 * Normalize an actor's layered perspective memory ({ impressions, facts_witnessed, beliefs, summary }).
 */
export function normalizeActorMemory(rawMemory) {
  const src = rawMemory && typeof rawMemory === "object" && !Array.isArray(rawMemory) ? rawMemory : {};
  const rawImpressions =
    src.impressions && typeof src.impressions === "object" && !Array.isArray(src.impressions)
      ? src.impressions
      : {};
  const impressions = {};
  for (const [target, note] of Object.entries(rawImpressions)) {
    const cleanTarget = String(target || "").trim();
    const cleanNote = String(note ?? "").trim();
    if (cleanTarget && cleanNote) {
      impressions[cleanTarget] = cleanNote;
    }
  }
  const factsWitnessed = Array.isArray(src.facts_witnessed)
    ? src.facts_witnessed.map((v) => String(v ?? "").trim()).filter(Boolean)
    : [];
  const beliefs = Array.isArray(src.beliefs)
    ? src.beliefs.map((v) => String(v ?? "").trim()).filter(Boolean)
    : [];
  const summary = typeof src.summary === "string" ? src.summary.trim() : "";
  return {
    impressions,
    facts_witnessed: factsWitnessed,
    beliefs,
    summary,
  };
}

/**
 * Normalize novel chapter choices object ({ prompt, options }) into clickable options.
 */
export function normalizeNovelChoices(rawChoices) {
  return normalizeChoicesPayload(rawChoices);
}

/**
 * Normalize a novel chapter record for the Novel Reader stage and TOC.
 */
export function normalizeNovelChapter(rawChapter, fallbackIndex) {
  const src = rawChapter && typeof rawChapter === "object" ? rawChapter : {};
  const parsedNum = Number(src.number);
  const number = Number.isInteger(parsedNum) && parsedNum >= 0 ? parsedNum : fallbackIndex;
  const prose = typeof src.prose === "string" ? src.prose : "";
  const cleanProse = typeof src.cleanProse === "string" ? src.cleanProse : prose;
  const displayProse = typeof src.displayProse === "string" ? src.displayProse : null;
  const actors = Array.isArray(src.actors)
    ? src.actors.map((a) => String(a ?? "").trim()).filter(Boolean)
    : [];
  return {
    number,
    title: typeof src.title === "string" ? src.title.trim() : "",
    prose,
    cleanProse,
    displayProse,
    actors,
    imageUrl: typeof src.imageUrl === "string" && src.imageUrl.trim() ? src.imageUrl.trim() : "",
    imageCaption: typeof src.imageCaption === "string" ? src.imageCaption.trim() : "",
    choices: normalizeNovelChoices(src.choices),
  };
}

/**
 * Split literary prose into non-empty paragraph blocks while preserving exact
 * JS UTF-16 [start, end) offsets inside cleanProse (cleanProse.slice(start, end) === text).
 */
export function buildOffsetParagraphs(cleanProse) {
  const src = typeof cleanProse === "string" ? cleanProse : "";
  if (!src) return [];
  const paragraphs = [];
  const sepRe = /\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*/g;
  let cursor = 0;

  const pushSlice = (rawStart, rawEnd) => {
    let start = rawStart;
    let end = rawEnd;
    while (
      start < end &&
      (src[start] === "\r" || src[start] === "\n" || src[start] === " " || src[start] === "\t")
    ) {
      start += 1;
    }
    while (
      end > start &&
      (src[end - 1] === "\r" || src[end - 1] === "\n" || src[end - 1] === " " || src[end - 1] === "\t")
    ) {
      end -= 1;
    }
    if (end > start) {
      paragraphs.push({
        start,
        end,
        text: src.slice(start, end),
      });
    }
  };

  let match;
  while ((match = sepRe.exec(src)) !== null) {
    pushSlice(cursor, match.index);
    cursor = match.index + match[0].length;
  }
  pushSlice(cursor, src.length);
  return paragraphs;
}

/**
 * Convert a JS UTF-16 string offset into a Python Unicode code-point index.
 */
export function utf16OffsetToCodePoint(text, utf16Offset) {
  const src = typeof text === "string" ? text : "";
  const clamped = Math.max(0, Math.min(src.length, Math.floor(Number(utf16Offset) || 0)));
  return [...src.slice(0, clamped)].length;
}

/**
 * Split one paragraph into plain text and highlighted/preview <mark> segments.
 */
export function splitParagraphSegments(
  paragraph,
  selectionLock,
  previewText,
  chapterNumber,
  firstTouchedStart,
) {
  const text = typeof paragraph?.text === "string" ? paragraph.text : "";
  const pStart = Number(paragraph?.start) || 0;
  const pEnd = Number(paragraph?.end) || 0;
  if (
    !selectionLock ||
    selectionLock.number !== chapterNumber ||
    selectionLock.end <= pStart ||
    selectionLock.start >= pEnd
  ) {
    return [{ kind: "text", text, isPreview: false, origStart: pStart, origEnd: pEnd }];
  }

  const localStart = Math.max(0, selectionLock.start - pStart);
  const localEnd = Math.min(text.length, selectionLock.end - pStart);
  if (localEnd <= localStart) {
    return [{ kind: "text", text, isPreview: false, origStart: pStart, origEnd: pEnd }];
  }

  const segments = [];
  if (localStart > 0) {
    segments.push({
      kind: "text",
      text: text.slice(0, localStart),
      isPreview: false,
      origStart: pStart,
      origEnd: pStart + localStart,
    });
  }

  const hasPreview = typeof previewText === "string";
  const isFirst = firstTouchedStart === pStart;
  if (hasPreview) {
    if (isFirst) {
      segments.push({
        kind: "mark",
        text: previewText,
        isPreview: true,
        origStart: pStart + localStart,
        origEnd: pStart + localEnd,
      });
    }
  } else {
    segments.push({
      kind: "mark",
      text: text.slice(localStart, localEnd),
      isPreview: false,
      origStart: pStart + localStart,
      origEnd: pStart + localEnd,
    });
  }

  if (localEnd < text.length) {
    segments.push({
      kind: "text",
      text: text.slice(localEnd),
      isPreview: false,
      origStart: pStart + localEnd,
      origEnd: pEnd,
    });
  }

  return segments;
}

/**
 * Normalize novel latest-scene revision & variant switcher state.
 */
export function normalizeNovelRevision(rawRevision) {
  if (!rawRevision || typeof rawRevision !== "object" || Array.isArray(rawRevision)) {
    return null;
  }
  const sceneNumber = Number(rawRevision.sceneNumber);
  if (!Number.isInteger(sceneNumber) || sceneNumber < 1) {
    return null;
  }
  const variants = Array.isArray(rawRevision.variants)
    ? rawRevision.variants
        .filter((v) => v && typeof v === "object")
        .map((v, idx) => ({
          index: Number.isInteger(Number(v.index)) ? Number(v.index) : idx,
          id: typeof v.id === "string" ? v.id : String(idx),
          mode: typeof v.mode === "string" ? v.mode : "initial",
          instruction: typeof v.instruction === "string" ? v.instruction : "",
        }))
    : [];
  const rawCount = Number(rawRevision.variantCount);
  const variantCount = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : variants.length;
  const rawActive = Number(rawRevision.activeIndex);
  const activeIndex =
    Number.isInteger(rawActive) && rawActive >= 0
      ? Math.min(rawActive, Math.max(0, variantCount - 1))
      : 0;
  return {
    sceneNumber,
    canDirectorRewrite: Boolean(rawRevision.canDirectorRewrite),
    canFullRerun: Boolean(rawRevision.canFullRerun),
    hasCachedReports: Boolean(rawRevision.hasCachedReports),
    lastPlayerInput:
      typeof rawRevision.lastPlayerInput === "string" ? rawRevision.lastPlayerInput : "",
    activeIndex,
    variantCount,
    variants,
  };
}

/**
 * Normalize latest-scene or branch-overview records projected by Novel ui_state().
 */
export function normalizeNovelBranchOverview(rawOverview) {
  if (!Array.isArray(rawOverview)) return [];
  const entries = [];
  for (const rawEntry of rawOverview) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      continue;
    }
    const sceneNumber = Number(rawEntry.sceneNumber);
    if (!Number.isInteger(sceneNumber) || sceneNumber < 1) {
      continue;
    }
    const rawVariants = Array.isArray(rawEntry.variants) ? rawEntry.variants : [];
    const variants = rawVariants
      .filter((v) => v && typeof v === "object" && !Array.isArray(v))
      .map((v, idx) => {
        const parsedIdx = Number(v.index);
        const index = Number.isInteger(parsedIdx) && parsedIdx >= 0 ? parsedIdx : idx;
        return {
          index,
          id: typeof v.id === "string" && v.id ? v.id : String(index),
          label: typeof v.label === "string" ? v.label : "",
          mode: typeof v.mode === "string" && v.mode ? v.mode : "initial",
          active: Boolean(v.active),
          summary: typeof v.summary === "string" ? v.summary : "",
          createdAt: typeof v.createdAt === "string" ? v.createdAt : "",
        };
      });
    const activeFromVariant = variants.find((v) => v.active) || null;
    const activeVariantId =
      typeof rawEntry.activeVariantId === "string" && rawEntry.activeVariantId
        ? rawEntry.activeVariantId
        : activeFromVariant?.id || "";
    const parsedActiveIdx = Number(rawEntry.activeIndex);
    const fallbackActiveIdx = variants.findIndex(
      (v) => v.active || (activeVariantId && v.id === activeVariantId),
    );
    const activeIndex =
      Number.isInteger(parsedActiveIdx) && parsedActiveIdx >= 0
        ? Math.min(parsedActiveIdx, Math.max(0, variants.length - 1))
        : Math.max(0, fallbackActiveIdx);
    const normalizedVariants = variants.map((v, idx) => ({
      ...v,
      active:
        Boolean(v.active) ||
        (activeVariantId ? v.id === activeVariantId : idx === activeIndex),
    }));
    entries.push({
      sceneNumber,
      activeVariantId,
      activeIndex,
      canSwitch:
        rawEntry.canSwitch !== undefined
          ? Boolean(rawEntry.canSwitch)
          : normalizedVariants.length > 1,
      variants: normalizedVariants,
    });
  }
  return entries;
}

/**
 * Split literary prose into non-empty paragraph blocks for clean reader typography.
 */
export function splitNovelProseParagraphs(text) {
  return buildOffsetParagraphs(text).map((p) => p.text);
}

function buildNovelExportText(novelState, format, useFormatted, labels) {
  const view = novelState && typeof novelState === "object" ? novelState : {};
  const textLabels = labels && typeof labels === "object" ? labels : {};
  const outFormat = format === "txt" ? "txt" : "md";
  const preferFormatted = Boolean(useFormatted);
  const title =
    (typeof view.title === "string" && view.title.trim()) || textLabels.defaultTitle || "Novel";
  const rawChapters = Array.isArray(view.chapters) ? view.chapters : [];
  const chapters = rawChapters
    .filter((ch) => ch && typeof ch === "object")
    .map((ch, idx) => normalizeNovelChapter(ch, idx))
    .sort((a, b) => a.number - b.number);
  const lines = outFormat === "txt" ? [title, ""] : [`# ${title}`, ""];

  if (typeof view.premise === "string" && view.premise.trim()) {
    const premise = view.premise.trim();
    if (outFormat === "txt") {
      lines.push(premise, "");
    } else {
      lines.push(`> ${premise.replace(/\n+/g, "\n> ")}`, "");
    }
  }

  for (const chapter of chapters) {
    const num = Number.isInteger(chapter.number) ? chapter.number : 0;
    const chTitle = chapter.title
      ? chapter.title
      : num === 0
        ? textLabels.prologueLabel || "Prologue"
        : `${textLabels.chapterPrefix || "Chapter"} ${num}`;
    const heading = num === 0 ? chTitle : `${num}. ${chTitle}`;
    if (outFormat === "txt") {
      lines.push(heading, "");
    } else {
      lines.push(`## ${heading}`, "");
    }
    if (chapter.imageCaption) {
      lines.push(
        outFormat === "txt" ? `[${chapter.imageCaption}]` : `*${chapter.imageCaption}*`,
        "",
      );
    }
    const canonical = (chapter.cleanProse || chapter.prose || "").trim();
    const formatted = typeof chapter.displayProse === "string" ? chapter.displayProse.trim() : "";
    const body = preferFormatted && formatted ? formatted : canonical;
    if (body) {
      lines.push(body, "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * Render an active-branch novel state into clean Markdown or plain text for client download.
 */
export function formatNovelExport(novelState, format, useFormatted) {
  return buildNovelExportText(novelState, format, useFormatted, null);
}

/**
 * Render an entire novel session into clean, portable Markdown for local export.
 */
export function exportNovelMarkdown(novelView, labels) {
  return buildNovelExportText(novelView, "md", false, labels);
}

/**
 * Project novel root ui_state() into a normalized, safe frontend model.
 */
export function projectNovelView(state) {
  const src = state && typeof state === "object" ? state : {};
  const pendingRaw = src.pendingScene && typeof src.pendingScene === "object" ? src.pendingScene : null;
  const pendingNumber = pendingRaw ? Number(pendingRaw.number) : NaN;
  const pendingScene =
    Number.isInteger(pendingNumber) && pendingNumber > 0
      ? {
          number: pendingNumber,
          waiting: Array.isArray(pendingRaw.waiting)
            ? pendingRaw.waiting.map((a) => String(a ?? "").trim()).filter(Boolean)
            : [],
          reported: Array.isArray(pendingRaw.reported)
            ? pendingRaw.reported.map((a) => String(a ?? "").trim()).filter(Boolean)
            : [],
        }
      : null;

  const rawCast = Array.isArray(src.cast) ? src.cast : [];
  const cast = rawCast
    .filter((entry) => entry && typeof entry === "object")
    .map((entry, idx) => {
      const visible = {};
      const rawStatus =
        entry.visibleStatus && typeof entry.visibleStatus === "object" ? entry.visibleStatus : {};
      for (const [k, v] of Object.entries(rawStatus)) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          visible[k] = v;
        }
      }
      const actorId =
        typeof entry.actor === "string" && entry.actor.trim()
          ? entry.actor.trim()
          : `npc_${idx + 1}`;
      const name = String(entry.name || actorId);
      const cardId = typeof entry.cardId === "string" ? entry.cardId : "";
      const customPortraitUrl =
        typeof entry.customPortraitUrl === "string" && entry.customPortraitUrl.trim()
          ? entry.customPortraitUrl.trim()
          : "";
      return {
        actor: actorId,
        name,
        cardId,
        ephemeral: entry.ephemeral !== undefined ? Boolean(entry.ephemeral) : !cardId,
        retired: Boolean(entry.retired),
        hasPortrait: Boolean(entry.hasPortrait || customPortraitUrl),
        portraitKey: typeof entry.portraitKey === "string" ? entry.portraitKey : "",
        customPortraitUrl,
        visibleStatus: visible,
        stateFields: normalizeStateFields(entry.stateFields),
        sheet: normalizeSheet(entry.sheet),
        privateSheet: normalizeSheet(entry.privateSheet),
        memory: normalizeActorMemory(entry.memory),
      };
    })
    .filter((entry) => entry.name);

  const playerMode = src.playerMode === "director" ? "director" : "protagonist";
  const rawPlayer = src.player && typeof src.player === "object" ? src.player : null;
  const player =
    playerMode === "protagonist" && rawPlayer
      ? {
          actor: typeof rawPlayer.actor === "string" && rawPlayer.actor ? rawPlayer.actor : "__player__",
          name: typeof rawPlayer.name === "string" && rawPlayer.name.trim() ? rawPlayer.name.trim() : "Player",
          persona: typeof rawPlayer.persona === "string" ? rawPlayer.persona : "",
          sheet: normalizeSheet(rawPlayer.sheet),
        }
      : null;

  const rawWorldbooks = Array.isArray(src.worldbooks) ? src.worldbooks : [];
  const worldbooks = rawWorldbooks
    .filter((wb) => wb && typeof wb === "object")
    .map((wb, idx) => ({
      id: typeof wb.id === "string" ? wb.id : `wb_${idx}`,
      name: typeof wb.name === "string" && wb.name.trim() ? wb.name.trim() : `Worldbook ${idx + 1}`,
      entries: Math.max(0, Number(wb.entries) || 0),
    }));

  const rawNarrator = src.narrator && typeof src.narrator === "object" ? src.narrator : null;
  const narratorName =
    rawNarrator && typeof rawNarrator.name === "string" ? rawNarrator.name.trim() : "";
  const narrator =
    rawNarrator && narratorName
      ? {
          cardId: typeof rawNarrator.cardId === "string" ? rawNarrator.cardId : "",
          name: narratorName,
          isDefault: Boolean(rawNarrator.isDefault),
          portraitUrl:
            typeof rawNarrator.portraitUrl === "string" && rawNarrator.portraitUrl.trim()
              ? rawNarrator.portraitUrl.trim()
              : "",
        }
      : null;

  const rawStyle = src.style && typeof src.style === "object" ? src.style : null;
  const styleName = rawStyle && typeof rawStyle.name === "string" ? rawStyle.name.trim() : "";
  const style =
    rawStyle && styleName
      ? {
          cardId: typeof rawStyle.cardId === "string" ? rawStyle.cardId : "",
          name: styleName,
        }
      : null;

  const rawChapters = Array.isArray(src.chapters) ? src.chapters : [];
  const chapters = rawChapters
    .filter((ch) => ch && typeof ch === "object")
    .map((ch, idx) => normalizeNovelChapter(ch, idx))
    .sort((a, b) => a.number - b.number);

  const rawPool = Array.isArray(src.mediaPool) ? src.mediaPool : [];
  const mediaPool = rawPool
    .filter((item) => item && typeof item === "object" && typeof item.url === "string" && item.url)
    .map((item) => ({
      key: typeof item.key === "string" ? item.key : "",
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : String(item.key || ""),
      url: item.url,
      actor: typeof item.actor === "string" ? item.actor : "",
      cardId: typeof item.cardId === "string" ? item.cardId : "",
    }));

  return {
    active: Boolean(src.active),
    runtimeActive: src.runtimeActive !== false,
    title: typeof src.title === "string" && src.title.trim() ? src.title.trim() : "",
    rootCreatureId: typeof src.rootCreatureId === "string" ? src.rootCreatureId : "",
    rootName: typeof src.rootName === "string" ? src.rootName : "",
    enableStoryChoices: src.enableStoryChoices !== false,
    effectiveStoryChoices: resolveEffectiveStoryChoices(src),
    presentationStyle: normalizePresentationStyle(src.presentationStyle),
    playerPersonaId: normalizeOptionalId(src.playerPersonaId),
    playerMode,
    playerName: typeof src.playerName === "string" ? src.playerName : player?.name || "",
    playerPersona: typeof src.playerPersona === "string" ? src.playerPersona : player?.persona || "",
    player,
    premise: typeof src.premise === "string" ? src.premise.trim() : "",
    sheetHint: typeof src.sheetHint === "string" ? src.sheetHint.trim() : "",
    narrator,
    style,
    worldbooks,
    sceneNumber: Number.isInteger(src.sceneNumber) ? src.sceneNumber : Number(src.completed || 0),
    pendingScene,
    isProcessing: Boolean(src.isProcessing),
    canContinueChapter: Boolean(src.canContinueChapter),
    branchOverview: normalizeNovelBranchOverview(src.branchOverview),
    cast,
    chapters,
    mediaPool,
    revision: normalizeNovelRevision(src.revision),
    applyDisplayRegex:
      src.applyDisplayRegex !== undefined
        ? Boolean(src.applyDisplayRegex)
        : src.preset?.runtimeOptions?.applyDisplayRegex !== undefined
          ? Boolean(src.preset.runtimeOptions.applyDisplayRegex)
          : true,
    displayRegexCount:
      src.displayRegexCount !== undefined && src.displayRegexCount !== null
        ? nonNegativeInt(src.displayRegexCount)
        : nonNegativeInt(src.preset?.displayRegexCount),
    latestProse: typeof src.latestProse === "string" ? src.latestProse : "",
    blockedReason: typeof src.blockedReason === "string" ? src.blockedReason : "",
  };
}

/**
 * Find the privileged root creature identifier and display name from a session creature list.
 */
export function findPrivilegedRootCreature(creatures) {
  const list = Array.isArray(creatures) ? creatures.filter((c) => c && typeof c === "object") : [];
  if (!list.length) return { creatureId: "", name: "" };
  const privileged = list.find((c) => Boolean(c.is_privileged) || Boolean(c.is_root));
  const rootNamed =
    privileged || list.find((c) => c.name === "root" || c.creature_id === "root" || c.id === "root");
  const chosen = rootNamed || list[0];
  const creatureId = String(chosen.creature_id || chosen.id || chosen.agent_id || chosen.name || "");
  const name = String(chosen.name || creatureId || "");
  return { creatureId, name };
}

/**
 * Normalize the built-in default narrator descriptor exposed by CardCatalog ui_state().
 */
export function normalizeDefaultNarrator(rawDefault) {
  const src =
    rawDefault && typeof rawDefault === "object" && !Array.isArray(rawDefault) ? rawDefault : null;
  if (!src) return null;
  const name = typeof src.name === "string" && src.name.trim() ? src.name.trim() : "";
  const portraitUrl =
    typeof src.portraitUrl === "string" && src.portraitUrl.trim()
      ? src.portraitUrl.trim()
      : "/api/ext/kohaku-roleplay/default-narrator.png";
  if (!name && !src.description && !src.personality && !src.examples) {
    return null;
  }
  return {
    id: typeof src.id === "string" && src.id ? src.id : "__default__",
    name: name || "Immersive Novel Narrator",
    portraitUrl,
    description: typeof src.description === "string" ? src.description : "",
    personality: typeof src.personality === "string" ? src.personality : "",
    examples: typeof src.examples === "string" ? src.examples : "",
  };
}

function normalizeOptionalId(rawId) {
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

/**
 * Normalize UserPersona records exposed by CardCatalog ui_state() or list_personas().
 */
export function normalizeUserPersonas(rawPersonas) {
  if (!Array.isArray(rawPersonas)) return [];
  const out = [];
  for (const item of rawPersonas) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id : "";
    if (!id.length) continue;
    const rawUpdated = item.updatedAt;
    const updatedAt =
      typeof rawUpdated === "string"
        ? rawUpdated
        : typeof rawUpdated === "number" && Number.isFinite(rawUpdated)
          ? String(rawUpdated)
          : "";
    out.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
      description: typeof item.description === "string" ? item.description : "",
      isDefault: Boolean(item.isDefault),
      updatedAt,
    });
  }
  return out;
}

/**
 * Normalize card-level default user persona mappings { [cardId]: personaId }.
 */
export function normalizeCardPersonaDefaults(rawDefaults) {
  if (!rawDefaults || typeof rawDefaults !== "object" || Array.isArray(rawDefaults)) {
    return {};
  }
  const out = {};
  for (const [cardId, personaId] of Object.entries(rawDefaults)) {
    if (typeof cardId === "string" && cardId.length > 0 && typeof personaId === "string" && personaId.length > 0) {
      out[cardId] = personaId;
    }
  }
  return out;
}

/**
 * Normalize full persona catalog slice from CardCatalog state or list_personas RPC.
 */
export function normalizePersonaCatalogSlice(rawCatalog) {
  const src = rawCatalog && typeof rawCatalog === "object" && !Array.isArray(rawCatalog) ? rawCatalog : {};
  const personas = normalizeUserPersonas(src.personas);
  const explicitDefault = normalizeOptionalId(src.defaultPersonaId);
  const fallbackDefault = normalizeOptionalId(personas.find((persona) => persona.isDefault)?.id);
  const defaultPersonaId = explicitDefault || fallbackDefault;
  const cardPersonaDefaults = normalizeCardPersonaDefaults(src.cardPersonaDefaults);
  return {
    personas: personas.map((persona) => ({
      ...persona,
      isDefault: defaultPersonaId ? persona.id === defaultPersonaId : persona.isDefault,
    })),
    defaultPersonaId,
    cardPersonaDefaults,
  };
}

/**
 * Resolve effective default persona profile for Tavern (card default -> global default) or Novel (global default).
 */
export function resolveDefaultPersonaForLaunch(catalogSlice, cardId) {
  const catalog = catalogSlice && typeof catalogSlice === "object" ? catalogSlice : {};
  const list = Array.isArray(catalog.personas) ? catalog.personas : [];
  if (!list.length) return null;
  const cardDefaults =
    catalog.cardPersonaDefaults && typeof catalog.cardPersonaDefaults === "object"
      ? catalog.cardPersonaDefaults
      : {};
  const cardDefaultId = typeof cardId === "string" && cardId.length > 0 ? cardDefaults[cardId] || "" : "";
  if (cardDefaultId) {
    const matchedCard = list.find((persona) => persona.id === cardDefaultId);
    if (matchedCard) return matchedCard;
  }
  const globalDefaultId = typeof catalog.defaultPersonaId === "string" ? catalog.defaultPersonaId : "";
  if (globalDefaultId) {
    const matchedGlobal = list.find((persona) => persona.id === globalDefaultId);
    if (matchedGlobal) return matchedGlobal;
  }
  return null;
}

/**
 * Validate a selected preset file without rejecting unexpected filename extensions.
 */
export function validatePresetFile(file, maxBytes) {
  if (!file || typeof file.size !== "number" || file.size <= 0) {
    return { ok: false, code: "size" };
  }
  const limit = Number(maxBytes);
  if (Number.isFinite(limit) && limit > 0 && file.size > limit) {
    return { ok: false, code: "size" };
  }
  return { ok: true };
}

/**
 * Strip a trailing .json extension from an uploaded preset filename.
 */
export function stripPresetExtension(filename) {
  const raw = String(filename || "").trim();
  const stripped = raw.toLowerCase().endsWith(".json") ? raw.slice(0, -5).trim() : raw;
  return (stripped || "Preset").slice(0, 120);
}

const SAMPLING_FIELD_SPECS = Object.freeze([
  { key: "temperature", snakeKey: "temperature", label: "temp", integer: false },
  { key: "topP", snakeKey: "top_p", label: "top_p", integer: false },
  { key: "topK", snakeKey: "top_k", label: "top_k", integer: true },
  { key: "frequencyPenalty", snakeKey: "frequency_penalty", label: "freq_pen", integer: false },
  { key: "presencePenalty", snakeKey: "presence_penalty", label: "pres_pen", integer: false },
  { key: "repetitionPenalty", snakeKey: "repetition_penalty", label: "rep_pen", integer: false },
  { key: "maxTokens", snakeKey: "max_tokens", label: "max_tokens", integer: true },
]);

function nonNegativeInt(raw) {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

function normalizeTavernGreetingCount(raw) {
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

function normalizeStringList(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => item.trim());
}

function normalizePresetSlot(rawSlot) {
  if (rawSlot === "head" || rawSlot === "at_depth" || rawSlot === "tail") {
    return rawSlot;
  }
  return "tail";
}

function normalizePresetDepth(rawDepth) {
  if (rawDepth === null || rawDepth === undefined || typeof rawDepth === "boolean") {
    return 0;
  }
  if (typeof rawDepth === "string" && !rawDepth.trim()) {
    return 0;
  }
  const num = Number(rawDepth);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(999, Math.round(num));
}

function normalizePresetRole(rawRole) {
  const role = typeof rawRole === "string" ? rawRole.trim().toLowerCase() : "";
  if (role === "system" || role === "assistant" || role === "user") {
    return role;
  }
  return "user";
}

function normalizeOptionalDepthBound(rawDepth) {
  if (rawDepth === null || rawDepth === undefined || typeof rawDepth === "boolean") {
    return null;
  }
  if (typeof rawDepth === "string" && !rawDepth.trim()) {
    return null;
  }
  const num = Number(rawDepth);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.trunc(num);
}

function formatStopStringText(rawStop) {
  return JSON.stringify(rawStop);
}

/**
 * Normalize PresetSampling payloads from PresetDocument, SessionPreset, or telemetry.
 */
export function normalizePresetSampling(rawSampling) {
  const src =
    rawSampling && typeof rawSampling === "object" && !Array.isArray(rawSampling)
      ? rawSampling
      : {};
  const out = {};
  for (const spec of SAMPLING_FIELD_SPECS) {
    const rawVal = src[spec.key] !== undefined ? src[spec.key] : src[spec.snakeKey];
    if (
      rawVal === null ||
      rawVal === undefined ||
      typeof rawVal === "boolean" ||
      (typeof rawVal === "string" && !rawVal.trim())
    ) {
      out[spec.key] = null;
      continue;
    }
    const num = Number(rawVal);
    if (!Number.isFinite(num)) {
      out[spec.key] = null;
      continue;
    }
    out[spec.key] = spec.integer ? Math.round(num) : num;
  }
  const rawStops = src.stopStrings !== undefined ? src.stopStrings : src.stop_strings;
  out.stopStrings = Array.isArray(rawStops)
    ? rawStops.filter((item) => typeof item === "string" && item.length > 0)
    : [];
  return out;
}

/**
 * Return ordered display entries for non-null preset sampling parameters and stop strings.
 */
export function formatSamplingEntries(sampling) {
  const normalized = normalizePresetSampling(sampling);
  const entries = [];
  for (const spec of SAMPLING_FIELD_SPECS) {
    const value = normalized[spec.key];
    if (value === null) continue;
    entries.push({
      key: spec.key,
      label: spec.label,
      value,
      text: `${spec.label} ${value}`,
    });
  }
  normalized.stopStrings.forEach((stopVal, idx) => {
    entries.push({
      key: `stop_${idx}`,
      label: "stop",
      value: stopVal,
      text: `stop ${formatStopStringText(stopVal)}`,
    });
  });
  return entries;
}

/**
 * Normalize PresetRegexRule records without trimming opaque IDs.
 */
export function normalizePresetRegexRules(rawRules) {
  if (!Array.isArray(rawRules)) return [];
  const out = [];
  for (const item of rawRules) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id : "";
    if (!id.length) continue;
    const pattern = typeof item.pattern === "string" ? item.pattern : "";
    if (!pattern.length) continue;
    const rawPlacement = Array.isArray(item.placement) ? item.placement : [];
    const placement = [];
    for (const place of rawPlacement) {
      if ((place === "user" || place === "assistant") && !placement.includes(place)) {
        placement.push(place);
      }
    }
    const markdownOnly = item.markdownOnly === true;
    const promptOnly =
      item.promptOnly !== undefined ? Boolean(item.promptOnly) : !markdownOnly;
    out.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
      pattern,
      replacement: typeof item.replacement === "string" ? item.replacement : "",
      placement: placement.length ? placement : ["assistant"],
      minDepth: normalizeOptionalDepthBound(item.minDepth),
      maxDepth: normalizeOptionalDepthBound(item.maxDepth),
      promptOnly,
      markdownOnly,
      enabled: item.enabled !== undefined ? Boolean(item.enabled) : true,
    });
  }
  return out;
}

/**
 * Resolve prompt-only, display-only, and total regex rule counts consistently across
 * SessionPresetView, PresetDetail, preview_preset, and legacy preset payloads.
 */
export function resolvePresetRegexCounts(rawSource, regexRules) {
  const rules = Array.isArray(regexRules) ? regexRules : [];
  const rulesPromptCount = rules.filter((rule) => rule.enabled && rule.promptOnly).length;
  const rulesDisplayCount = rules.filter((rule) => rule.enabled && rule.markdownOnly).length;
  const diag =
    rawSource &&
    typeof rawSource === "object" &&
    rawSource.diagnostics &&
    typeof rawSource.diagnostics === "object" &&
    !Array.isArray(rawSource.diagnostics)
      ? rawSource.diagnostics
      : null;
  const promptRegexCount =
    rawSource?.promptRegexCount !== undefined
      ? nonNegativeInt(rawSource.promptRegexCount)
      : rules.length > 0
        ? rulesPromptCount
        : diag?.promptRegexCount !== undefined
          ? nonNegativeInt(diag.promptRegexCount)
          : 0;
  const displayRegexCount =
    rawSource?.displayRegexCount !== undefined
      ? nonNegativeInt(rawSource.displayRegexCount)
      : rules.length > 0
        ? rulesDisplayCount
        : diag?.displayRegexCount !== undefined
          ? nonNegativeInt(diag.displayRegexCount)
          : 0;
  const regexRuleCount =
    rawSource?.regexRuleCount !== undefined
      ? nonNegativeInt(rawSource.regexRuleCount)
      : rules.length > 0
        ? rules.length
        : diag?.regexRuleCount !== undefined
          ? nonNegativeInt(diag.regexRuleCount)
          : promptRegexCount + displayRegexCount;
  return {
    promptRegexCount,
    displayRegexCount,
    regexRuleCount,
  };
}

/**
 * Normalize PresetRuntimeOptions flags (applyDisplayRegex defaults to true; others default to false).
 */
export function normalizePresetRuntimeOptions(rawOptions) {
  const src =
    rawOptions && typeof rawOptions === "object" && !Array.isArray(rawOptions)
      ? rawOptions
      : {};
  return {
    applySampling: Boolean(src.applySampling),
    applyPromptRegex: Boolean(src.applyPromptRegex),
    applyDisplayRegex:
      src.applyDisplayRegex !== undefined ? Boolean(src.applyDisplayRegex) : true,
    allowPrefill: Boolean(src.allowPrefill),
    allowSystemRole: Boolean(src.allowSystemRole),
    squashMessages: Boolean(src.squashMessages),
  };
}

/**
 * Normalize PresetDiagnostics payloads from preview_preset, preset_detail, or SessionPresetView.
 */
export function normalizePresetDiagnostics(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawIssueCounts =
    raw.issueCounts && typeof raw.issueCounts === "object" && !Array.isArray(raw.issueCounts)
      ? raw.issueCounts
      : {};
  const issueCounts = {};
  for (const [code, count] of Object.entries(rawIssueCounts)) {
    const cleanCode = typeof code === "string" ? code.trim() : "";
    const cleanCount = nonNegativeInt(count);
    if (cleanCode && cleanCount > 0) {
      issueCounts[cleanCode] = cleanCount;
    }
  }
  const ignoredExtensions = normalizeStringList(raw.ignoredExtensions);
  const parsedSamplingFields = normalizeStringList(raw.parsedSamplingFields);
  return {
    format: raw.format === "native" ? "native" : raw.format === "sillytavern" ? "sillytavern" : String(raw.format || ""),
    totalEntries: nonNegativeInt(raw.totalEntries),
    importedBlocks: nonNegativeInt(raw.importedBlocks),
    skippedMarkers: nonNegativeInt(raw.skippedMarkers),
    skippedEmpty: nonNegativeInt(raw.skippedEmpty),
    flaggedBlocks: nonNegativeInt(raw.flaggedBlocks),
    skippedFlagged: nonNegativeInt(raw.skippedFlagged),
    cleanedMacroBlocks: nonNegativeInt(raw.cleanedMacroBlocks),
    parsedSamplingFields,
    importedRegexRules: nonNegativeInt(raw.importedRegexRules),
    skippedRegexRules: nonNegativeInt(raw.skippedRegexRules),
    promptRegexCount:
      raw.promptRegexCount !== undefined ? nonNegativeInt(raw.promptRegexCount) : null,
    displayRegexCount:
      raw.displayRegexCount !== undefined ? nonNegativeInt(raw.displayRegexCount) : null,
    issueCounts,
    ignoredExtensions,
    ignoredSamplingParams: Boolean(raw.ignoredSamplingParams),
  };
}

/**
 * Normalize PresetSummary items without trimming opaque IDs.
 */
export function normalizePresetSummary(rawSummary) {
  if (!rawSummary || typeof rawSummary !== "object" || Array.isArray(rawSummary)) {
    return null;
  }
  const id = typeof rawSummary.id === "string" ? rawSummary.id : "";
  if (!id.length) return null;
  const promptRegexCount =
    rawSummary.promptRegexCount !== undefined
      ? nonNegativeInt(rawSummary.promptRegexCount)
      : nonNegativeInt(rawSummary.regexRuleCount);
  const displayRegexCount = nonNegativeInt(rawSummary.displayRegexCount);
  const regexRuleCount =
    rawSummary.regexRuleCount !== undefined
      ? nonNegativeInt(rawSummary.regexRuleCount)
      : promptRegexCount + displayRegexCount;
  return {
    id,
    name: typeof rawSummary.name === "string" && rawSummary.name.trim() ? rawSummary.name.trim() : id,
    description: typeof rawSummary.description === "string" ? rawSummary.description : "",
    builtIn: Boolean(rawSummary.builtIn),
    format:
      rawSummary.format === "native"
        ? "native"
        : rawSummary.format === "sillytavern"
          ? "sillytavern"
          : String(rawSummary.format || "native"),
    totalBlocks: nonNegativeInt(rawSummary.totalBlocks),
    headBlocks: nonNegativeInt(rawSummary.headBlocks),
    tailBlocks: nonNegativeInt(rawSummary.tailBlocks),
    depthBlocks: nonNegativeInt(rawSummary.depthBlocks),
    hasSampling: Boolean(rawSummary.hasSampling),
    stopStringCount: nonNegativeInt(rawSummary.stopStringCount),
    regexRuleCount,
    promptRegexCount,
    displayRegexCount,
    hasPrefill: Boolean(rawSummary.hasPrefill),
    flaggedBlocks: nonNegativeInt(rawSummary.flaggedBlocks),
  };
}

/**
 * Clamp automatic memory consolidation interval (0 = off, 1..100 = every N turns/chapters).
 * Missing field preserves legacy fork behavior (1 when autoMode === 'fork', 0 otherwise).
 */
export function normalizeAutoMemoryInterval(rawInterval, autoMode) {
  const mode = autoMode === "fork" ? "fork" : "inline";
  if (
    rawInterval === undefined ||
    rawInterval === null ||
    typeof rawInterval === "boolean" ||
    (typeof rawInterval === "string" && !rawInterval.trim())
  ) {
    return mode === "fork" ? 1 : 0;
  }
  const num = Number(rawInterval);
  if (!Number.isFinite(num)) {
    return mode === "fork" ? 1 : 0;
  }
  return Math.min(100, Math.max(0, Math.round(num)));
}

/**
 * Normalize MemoryTables summary or full snapshot payloads including autoMemoryInterval.
 */
export function normalizeMemoryTables(rawMemoryTables) {
  if (!rawMemoryTables || typeof rawMemoryTables !== "object" || Array.isArray(rawMemoryTables)) {
    return null;
  }
  const autoMode = rawMemoryTables.autoMode === "fork" ? "fork" : "inline";
  const autoMemoryInterval = normalizeAutoMemoryInterval(
    rawMemoryTables.autoMemoryInterval,
    autoMode,
  );
  return {
    ...rawMemoryTables,
    revision: Number.isInteger(rawMemoryTables.revision) ? rawMemoryTables.revision : 0,
    autoMode,
    autoMemoryInterval,
    forkSupported:
      typeof rawMemoryTables.forkSupported === "boolean"
        ? rawMemoryTables.forkSupported
        : false,
  };
}

/**
 * Normalize PresetGroup records into explicit UI descriptors without trimming opaque IDs.
 */
export function normalizePresetGroups(rawGroups) {
  if (!Array.isArray(rawGroups)) return [];
  const out = [];
  for (const item of rawGroups) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id : "";
    if (!id.length) continue;
    out.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
      selectionMode: item.selectionMode === "single" ? "single" : "multi",
      slot: normalizePresetSlot(item.slot),
    });
  }
  return out;
}

/**
 * Normalize PresetBlock records sorted stably by order without trimming opaque IDs.
 */
export function normalizePresetBlocks(rawBlocks) {
  if (!Array.isArray(rawBlocks)) return [];
  const out = [];
  rawBlocks.forEach((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const id = typeof item.id === "string" ? item.id : "";
    if (!id.length) return;
    const issues = normalizeStringList(item.issues);
    const orderNum = Number(item.order);
    out.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
      content: typeof item.content === "string" ? item.content : "",
      enabled: Boolean(item.enabled),
      defaultEnabled: typeof item.defaultEnabled === "boolean" ? item.defaultEnabled : undefined,
      slot: normalizePresetSlot(item.slot),
      groupId: typeof item.groupId === "string" ? item.groupId : "",
      depth: normalizePresetDepth(item.depth),
      order: Number.isFinite(orderNum) ? orderNum : idx,
      sourceRole: normalizePresetRole(item.sourceRole),
      issues,
    });
  });
  out.sort((a, b) => a.order - b.order);
  return out;
}

/**
 * Group normalized preset blocks for a target slot ('head', 'at_depth', or 'tail') preserving group order.
 */
export function groupPresetBlocksBySlot(groups, blocks, targetSlot) {
  const slot = normalizePresetSlot(targetSlot);
  const slotBlocks = (Array.isArray(blocks) ? blocks : []).filter((blk) => blk.slot === slot);
  if (!slotBlocks.length) return [];

  const buckets = new Map();
  const orderedGroups = [];
  for (const grp of Array.isArray(groups) ? groups : []) {
    if (grp.slot !== slot) continue;
    if (!buckets.has(grp.id)) {
      const entry = { ...grp, ungrouped: false, blocks: [] };
      buckets.set(grp.id, entry);
      orderedGroups.push(entry);
    }
  }

  const ungroupedBlocks = [];
  for (const blk of slotBlocks) {
    const targetBucket = blk.groupId ? buckets.get(blk.groupId) : null;
    if (targetBucket) {
      targetBucket.blocks.push(blk);
    } else {
      ungroupedBlocks.push(blk);
    }
  }

  const result = orderedGroups.filter((grp) => grp.blocks.length > 0);
  if (ungroupedBlocks.length) {
    result.push({
      id: `__ungrouped_${slot}`,
      name: "",
      selectionMode: "multi",
      slot,
      ungrouped: true,
      blocks: ungroupedBlocks,
    });
  }
  return result;
}

/**
 * Normalize a SessionPresetView object from plugin:roleplay ui_state without trimming opaque IDs.
 */
export function normalizeSessionPreset(rawPreset) {
  if (!rawPreset || typeof rawPreset !== "object" || Array.isArray(rawPreset)) return null;
  const presetId = typeof rawPreset.presetId === "string" ? rawPreset.presetId : "";
  if (!presetId.length) return null;
  const groups = normalizePresetGroups(rawPreset.groups);
  const blocks = normalizePresetBlocks(rawPreset.blocks);
  const activeHeadCount = Number.isInteger(rawPreset.activeHeadCount)
    ? Math.max(0, rawPreset.activeHeadCount)
    : blocks.filter((blk) => blk.slot === "head" && blk.enabled).length;
  const activeDepthCount = Number.isInteger(rawPreset.activeDepthCount)
    ? Math.max(0, rawPreset.activeDepthCount)
    : blocks.filter((blk) => blk.slot === "at_depth" && blk.enabled).length;
  const activeTailCount = Number.isInteger(rawPreset.activeTailCount)
    ? Math.max(0, rawPreset.activeTailCount)
    : blocks.filter((blk) => blk.slot === "tail" && blk.enabled).length;
  const activeCount = Number.isInteger(rawPreset.activeCount)
    ? Math.max(0, rawPreset.activeCount)
    : activeHeadCount + activeDepthCount + activeTailCount;
  const defaultEnabled =
    rawPreset.defaultEnabled && typeof rawPreset.defaultEnabled === "object" && !Array.isArray(rawPreset.defaultEnabled)
      ? { ...rawPreset.defaultEnabled }
      : null;
  const regexRules = normalizePresetRegexRules(rawPreset.regexRules);
  const { promptRegexCount, displayRegexCount, regexRuleCount } = resolvePresetRegexCounts(
    rawPreset,
    regexRules,
  );
  return {
    presetId,
    name: typeof rawPreset.name === "string" && rawPreset.name.trim() ? rawPreset.name.trim() : presetId,
    revision: Number.isInteger(rawPreset.revision) ? rawPreset.revision : 1,
    groups,
    blocks,
    sampling: normalizePresetSampling(rawPreset.sampling),
    regexRules,
    promptRegexCount,
    displayRegexCount,
    regexRuleCount,
    prefill: typeof rawPreset.prefill === "string" ? rawPreset.prefill : "",
    runtimeOptions: normalizePresetRuntimeOptions(rawPreset.runtimeOptions),
    defaultEnabled,
    diagnostics: normalizePresetDiagnostics(rawPreset.diagnostics),
    activeHeadCount,
    activeDepthCount,
    activeTailCount,
    activeCount,
  };
}

function normalizeHostToolsCount(rawCount) {
  if (
    rawCount === null ||
    rawCount === undefined ||
    typeof rawCount === "boolean" ||
    (typeof rawCount === "string" && !rawCount.trim())
  ) {
    return null;
  }
  const num = Number(rawCount);
  if (!Number.isFinite(num)) return null;
  if (num < 0) return -1;
  return Math.round(num);
}

/**
 * Normalize session/telemetry isolation status payloads.
 * Preserves -1 or null as unknown/unaudited (only 0 indicates verified zero host tools).
 */
export function normalizeIsolationState(rawIsolation) {
  if (!rawIsolation || typeof rawIsolation !== "object" || Array.isArray(rawIsolation)) {
    return null;
  }
  return {
    isolated: Boolean(rawIsolation.isolated),
    mode: typeof rawIsolation.mode === "string" ? rawIsolation.mode.trim() : "",
    disabledPlugins: normalizeStringList(rawIsolation.disabledPlugins),
    activePlugins: normalizeStringList(rawIsolation.activePlugins),
    hostToolsCount: normalizeHostToolsCount(rawIsolation.hostToolsCount),
  };
}

/**
 * Format localized isolation badge text distinguishing verified 0 host tools from unknown (-1 / null).
 */
export function formatIsolationBadgeLabel(t, isolation) {
  if (!isolation) return "";
  if (isolation.hostToolsCount === null || isolation.hostToolsCount < 0) {
    return isolation.isolated
      ? t("presetIsolationPureUnknownBadge")
      : t("presetIsolationUnisolatedUnknownBadge");
  }
  return isolation.isolated
    ? t("presetIsolationPureBadge", { tools: isolation.hostToolsCount })
    : t("presetIsolationUnisolatedBadge", { tools: isolation.hostToolsCount });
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

function normalizeExplicitCapabilityState(rawVal) {
  if (typeof rawVal !== "string") return "";
  const s = rawVal.trim().toLowerCase().replace(/-/g, "_");
  if (s === "forwardable" || s === "supported") return "forwardable";
  if (
    s === "endpoint_dependent" ||
    s === "endpoint" ||
    s === "conditional" ||
    s === "opt_in"
  ) {
    return "endpoint_dependent";
  }
  if (s === "unmapped" || s === "unknown") return "unmapped";
  if (s === "unsupported" || s === "disabled" || s === "none") return "unsupported";
  return "";
}

function inferCapabilitySupportState(rawState, rawFlag, tier, transport, capKey, notes) {
  const explicit = normalizeExplicitCapabilityState(rawState);
  if (explicit) return explicit;
  const fromFlagString = normalizeExplicitCapabilityState(rawFlag);
  if (fromFlagString) return fromFlagString;
  const noteText = Array.isArray(notes) ? notes.join(" ").toLowerCase() : "";
  if (rawFlag === true) {
    if (
      capKey === "assistantPrefill" &&
      (tier === "full" ||
        transport === "chat_completions" ||
        transport === "litellm" ||
        noteText.includes("endpoint"))
    ) {
      return "endpoint_dependent";
    }
    return "forwardable";
  }
  if (
    transport === "unknown" ||
    tier === "unknown" ||
    noteText.includes("unmapped") ||
    noteText.includes("on the unknown transport")
  ) {
    return "unmapped";
  }
  if (
    (capKey === "samplingParams" && noteText.includes("sampling overrides are unavailable")) ||
    (capKey === "assistantPrefill" && noteText.includes("assistant prefill is unavailable"))
  ) {
    return "unsupported";
  }
  if (tier === "antigravity" || tier === "codex" || transport === "responses_ws") {
    return "unsupported";
  }
  if (rawFlag === false) {
    return noteText.includes("endpoint") ? "endpoint_dependent" : "unsupported";
  }
  if (tier === "full" || tier === "anthropic") {
    return "endpoint_dependent";
  }
  return "unmapped";
}

function capabilityToneClass(capState) {
  if (capState === "forwardable") return "is-ok";
  if (capState === "endpoint_dependent") return "is-info";
  if (capState === "unmapped") return "is-warn";
  return "is-muted";
}

function capabilityStateText(t, capState) {
  if (capState === "forwardable") return t("presetCapStateForwardable");
  if (capState === "endpoint_dependent") return t("presetCapStateEndpoint");
  if (capState === "unmapped") return t("presetCapStateUnmapped");
  return t("presetCapStateUnsupported");
}

/**
 * Build localized transport capability chips for PresetControls and TelemetryPanel.
 */
export function buildProviderCapabilityChips(t, caps) {
  if (!caps) return [];
  const samplingState = caps.samplingState || (caps.samplingParams ? "forwardable" : "unsupported");
  const prefillState = caps.prefillState || (caps.assistantPrefill ? "forwardable" : "unsupported");
  return [
    {
      key: "multiSystem",
      label: t("presetCapMultiSystem"),
      supported: Boolean(caps.multiSystem),
      state: caps.multiSystem ? "forwardable" : "unsupported",
      toneClass: caps.multiSystem ? "is-ok" : "is-muted",
      title: t("presetCapMultiSystem"),
    },
    {
      key: "depthInjection",
      label: t("presetCapDepth"),
      supported: Boolean(caps.depthInjection),
      state: caps.depthInjection ? "forwardable" : "unsupported",
      toneClass: caps.depthInjection ? "is-ok" : "is-muted",
      title: t("presetCapDepth"),
    },
    {
      key: "samplingParams",
      label: `${t("presetCapSampling")} · ${capabilityStateText(t, samplingState)}`,
      supported: samplingState === "forwardable",
      state: samplingState,
      toneClass: capabilityToneClass(samplingState),
      title: `${t("presetCapSampling")}: ${capabilityStateText(t, samplingState)}`,
    },
    {
      key: "assistantPrefill",
      label: `${t("presetCapPrefill")} · ${capabilityStateText(t, prefillState)}`,
      supported: prefillState === "forwardable",
      state: prefillState,
      toneClass: capabilityToneClass(prefillState),
      title: `${t("presetCapPrefill")}: ${capabilityStateText(t, prefillState)}`,
    },
  ];
}

/**
 * Normalize session/telemetry provider capability payloads.
 */
export function normalizeProviderCapabilities(rawCaps) {
  if (!rawCaps || typeof rawCaps !== "object" || Array.isArray(rawCaps)) {
    return null;
  }
  const rawTier = typeof rawCaps.tier === "string" ? rawCaps.tier.trim().toLowerCase() : "";
  const tier =
    rawTier === "full" ||
    rawTier === "anthropic" ||
    rawTier === "antigravity" ||
    rawTier === "codex"
      ? rawTier
      : rawTier || "full";
  const transport =
    typeof rawCaps.transport === "string" ? rawCaps.transport.trim().toLowerCase() : "";
  const notes = normalizeStringList(rawCaps.notes);
  const samplingState = inferCapabilitySupportState(
    rawCaps.samplingState ?? rawCaps.samplingStatus ?? rawCaps.samplingSupport ?? rawCaps.samplingMode,
    rawCaps.samplingParams,
    tier,
    transport,
    "samplingParams",
    notes,
  );
  const prefillState = inferCapabilitySupportState(
    rawCaps.prefillState ?? rawCaps.prefillStatus ?? rawCaps.prefillSupport ?? rawCaps.prefillMode,
    rawCaps.assistantPrefill,
    tier,
    transport,
    "assistantPrefill",
    notes,
  );
  const samplingParams =
    typeof rawCaps.samplingParams === "string"
      ? samplingState === "forwardable" || samplingState === "endpoint_dependent"
      : Boolean(rawCaps.samplingParams);
  const assistantPrefill =
    typeof rawCaps.assistantPrefill === "string"
      ? prefillState === "forwardable" || prefillState === "endpoint_dependent"
      : Boolean(rawCaps.assistantPrefill);
  return {
    tier,
    transport,
    multiSystem: Boolean(rawCaps.multiSystem),
    depthInjection:
      rawCaps.depthInjection !== undefined ? Boolean(rawCaps.depthInjection) : true,
    assistantPrefill,
    samplingParams,
    samplingState,
    prefillState,
    notes,
  };
}

/**
 * Normalize preset telemetry summary payloads from get_prompt_telemetry.
 */
export function normalizePresetTelemetry(rawTelemetry) {
  if (!rawTelemetry || typeof rawTelemetry !== "object" || Array.isArray(rawTelemetry)) {
    return null;
  }
  const samplingApplied =
    rawTelemetry.samplingApplied &&
    typeof rawTelemetry.samplingApplied === "object" &&
    !Array.isArray(rawTelemetry.samplingApplied)
      ? { ...rawTelemetry.samplingApplied }
      : {};
  const regexEnabled =
    rawTelemetry.regexEnabled !== undefined
      ? Boolean(rawTelemetry.regexEnabled)
      : Boolean(rawTelemetry.applyPromptRegex);
  const applyDisplayRegex =
    typeof rawTelemetry.applyDisplayRegex === "boolean"
      ? rawTelemetry.applyDisplayRegex
      : null;
  return {
    presetId: typeof rawTelemetry.presetId === "string" ? rawTelemetry.presetId : "",
    name: typeof rawTelemetry.name === "string" ? rawTelemetry.name : "",
    revision: Number.isInteger(rawTelemetry.revision) ? rawTelemetry.revision : null,
    headTokens: nonNegativeInt(rawTelemetry.headTokens),
    depthTokens: nonNegativeInt(rawTelemetry.depthTokens),
    tailTokens: nonNegativeInt(rawTelemetry.tailTokens),
    activeHeadCount: nonNegativeInt(rawTelemetry.activeHeadCount),
    activeDepthCount: nonNegativeInt(rawTelemetry.activeDepthCount),
    activeTailCount: nonNegativeInt(rawTelemetry.activeTailCount),
    activeCount: nonNegativeInt(rawTelemetry.activeCount),
    prefillApplied: Boolean(rawTelemetry.prefillApplied),
    regexMatches: nonNegativeInt(rawTelemetry.regexMatches),
    promptRegexCount: nonNegativeInt(rawTelemetry.promptRegexCount),
    displayRegexCount: nonNegativeInt(rawTelemetry.displayRegexCount),
    regexEnabled,
    applyPromptRegex: Boolean(rawTelemetry.applyPromptRegex),
    applyDisplayRegex,
    hasSystemBlocks:
      typeof rawTelemetry.hasSystemBlocks === "boolean"
        ? rawTelemetry.hasSystemBlocks
        : null,
    samplingApplied,
    providerTier:
      typeof rawTelemetry.providerTier === "string" ? rawTelemetry.providerTier.trim() : "",
    systemRoleHonored: Boolean(rawTelemetry.systemRoleHonored),
    degradations: normalizeStringList(rawTelemetry.degradations),
  };
}

/**
 * Extract the monotonic session presetRevision when present on state or bound preset.
 */
export function extractExplicitPresetRevision(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  if (Number.isInteger(state.presetRevision) && state.presetRevision >= 0) {
    return state.presetRevision;
  }
  if (
    state.preset &&
    typeof state.preset === "object" &&
    Number.isInteger(state.preset.revision) &&
    state.preset.revision >= 0
  ) {
    return state.preset.revision;
  }
  return null;
}

/**
 * Resolve session-level monotonic presetRevision (defaulting to 0 when absent).
 */
export function resolveSessionPresetRevision(state) {
  const rev = extractExplicitPresetRevision(state);
  return rev === null ? 0 : rev;
}

/**
 * Determine whether the roleplay runtime is active.
 * Only an explicit `runtimeActive === false` is treated as dormant;
 * undefined/missing defaults to `true` for backward compatibility.
 */
export function isRoleplayRuntimeActive(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return true;
  return state.runtimeActive !== false;
}

/**
 * Return false when nextState belongs to the same active mode as curState
 * and carries a strictly lower session presetRevision (prevents out-of-order rollback).
 * Strict by default; pass allowInactiveReset=true only for confirmed current-generation
 * or live push active -> inactive resets.
 */
export function shouldApplyPresetStateReply(curState, nextState, allowInactiveReset) {
  const canResetInactive = allowInactiveReset === true;
  if (!nextState || typeof nextState !== "object" || typeof nextState.mode !== "string") {
    return false;
  }
  if (!curState || typeof curState !== "object" || curState.mode !== nextState.mode) {
    return true;
  }
  if (canResetInactive && nextState.active === false) {
    return true;
  }
  const curRev = extractExplicitPresetRevision(curState);
  const nextRev = extractExplicitPresetRevision(nextState);
  if (curRev !== null && nextRev !== null && nextRev < curRev) {
    return false;
  }
  return true;
}

function normalizeSessionDisplaySlice(state) {
  if (!state || typeof state !== "object" || (state.mode !== "tavern" && state.mode !== "novel")) {
    return state;
  }
  const presetDisplayCount = state.preset ? nonNegativeInt(state.preset.displayRegexCount) : 0;
  const applyDisplayRegex =
    state.applyDisplayRegex !== undefined
      ? Boolean(state.applyDisplayRegex)
      : state.preset?.runtimeOptions?.applyDisplayRegex !== undefined
        ? Boolean(state.preset.runtimeOptions.applyDisplayRegex)
        : true;
  const displayRegexCount =
    state.displayRegexCount !== undefined && state.displayRegexCount !== null
      ? nonNegativeInt(state.displayRegexCount)
      : presetDisplayCount;
  const displayPreview =
    state.mode === "tavern" ? normalizeDisplayPreview(state.displayPreview) : null;
  const presentationStyle = normalizePresentationStyle(state.presentationStyle);
  const playerPersonaId = normalizeOptionalId(state.playerPersonaId);
  const effectiveStoryChoices = resolveEffectiveStoryChoices({
    ...state,
    presentationStyle,
  });
  const canContinue = state.mode === "tavern" ? Boolean(state.canContinue) : false;
  const canSwipe = state.mode === "tavern" ? Boolean(state.canSwipe) : false;
  const greetingIndex = state.mode === "tavern" ? nonNegativeInt(state.greetingIndex) : 0;
  const greetingCount =
    state.mode === "tavern" ? normalizeTavernGreetingCount(state.greetingCount) : 1;
  const canSwipeGreeting = state.mode === "tavern" ? Boolean(state.canSwipeGreeting) : false;
  const enableChatStatusWidget =
    state.mode === "tavern" ? state.enableChatStatusWidget !== false : false;
  const useDefaultStatusFields =
    state.mode === "tavern" ? state.useDefaultStatusFields !== false : false;
  const usingDefaultStatusFields =
    state.mode === "tavern" ? Boolean(state.usingDefaultStatusFields) : false;
  const defaultStatusFieldsEligible =
    state.mode === "tavern" ? Boolean(state.defaultStatusFieldsEligible) : false;
  const quickReplies =
    state.mode === "tavern" ? normalizeTavernQuickReplies(state.quickReplies) : [];
  const guests = state.mode === "tavern" ? normalizeTavernGuests(state.guests) : [];
  const canContinueChapter =
    state.mode === "novel" ? Boolean(state.canContinueChapter) : false;
  return {
    ...state,
    applyDisplayRegex,
    displayRegexCount,
    displayPreview,
    presentationStyle,
    playerPersonaId,
    effectiveStoryChoices,
    ...(state.mode === "tavern"
      ? {
          canContinue,
          canSwipe,
          greetingIndex,
          greetingCount,
          canSwipeGreeting,
          enableChatStatusWidget,
          useDefaultStatusFields,
          usingDefaultStatusFields,
          defaultStatusFieldsEligible,
          quickReplies,
          guests,
        }
      : {
          canContinueChapter,
        }),
  };
}

/**
 * Preserve fresher preset, presetRevision, isolation, providerCapabilities, and display-regex
 * slices on concurrent state replies so out-of-order responses never roll back newer engine state.
 * Pass allowInactiveReset=true only for confirmed current-generation or live push resets.
 */
export function preserveFresherPresetSlice(curState, nextState, allowInactiveReset) {
  const canResetInactive = allowInactiveReset === true;
  if (!nextState || typeof nextState !== "object") return nextState;
  if (!curState || typeof curState !== "object" || curState.mode !== nextState.mode) {
    return normalizeSessionDisplaySlice(nextState);
  }
  if (canResetInactive && nextState.active === false) {
    return {
      ...nextState,
      preset: null,
      presetRevision: 0,
      applyDisplayRegex: true,
      displayRegexCount: 0,
      displayPreview: null,
      presentationStyle: "interactive",
      playerPersonaId: null,
      effectiveStoryChoices: nextState.enableStoryChoices !== false,
      ...(nextState.mode === "tavern"
        ? {
            canContinue: false,
            canSwipe: false,
            greetingIndex: 0,
            greetingCount: 1,
            canSwipeGreeting: false,
            enableChatStatusWidget: nextState.enableChatStatusWidget !== false,
            useDefaultStatusFields: true,
            usingDefaultStatusFields: false,
            defaultStatusFieldsEligible: false,
            quickReplies: [],
            guests: [],
          }
        : {
            canContinueChapter: false,
          }),
    };
  }
  const curRev = extractExplicitPresetRevision(curState);
  const nextRev = extractExplicitPresetRevision(nextState);
  const isStaleRev = curRev !== null && nextRev !== null && nextRev < curRev;
  const merged = { ...nextState };
  const sameSessionCard =
    (curState.cardId || "") === (nextState.cardId || "") &&
    curState.active === nextState.active;
  if (isStaleRev) {
    merged.preset = curState.preset;
    merged.presetRevision = curRev;
    if (curState.isolation !== undefined) {
      merged.isolation = curState.isolation;
    }
    if (curState.providerCapabilities !== undefined) {
      merged.providerCapabilities = curState.providerCapabilities;
    }
    if (sameSessionCard && curState.applyDisplayRegex !== undefined) {
      merged.applyDisplayRegex = Boolean(curState.applyDisplayRegex);
    }
    if (sameSessionCard && curState.displayRegexCount !== undefined) {
      merged.displayRegexCount = nonNegativeInt(curState.displayRegexCount);
    }
    if (sameSessionCard && curState.displayPreview !== undefined) {
      merged.displayPreview = normalizeDisplayPreview(curState.displayPreview);
    }
    if (sameSessionCard && curState.playerPersonaId !== undefined) {
      merged.playerPersonaId = normalizeOptionalId(curState.playerPersonaId);
    }
    if (sameSessionCard && curState.presentationStyle !== undefined) {
      merged.presentationStyle = normalizePresentationStyle(curState.presentationStyle);
    }
    if (sameSessionCard && curState.enableStoryChoices !== undefined && merged.enableStoryChoices === undefined) {
      merged.enableStoryChoices = Boolean(curState.enableStoryChoices);
    }
    if (sameSessionCard && curState.presentationStyle !== undefined && !Object.prototype.hasOwnProperty.call(nextState, "effectiveStoryChoices")) {
      merged.effectiveStoryChoices = resolveEffectiveStoryChoices({
        enableStoryChoices: merged.enableStoryChoices !== undefined ? merged.enableStoryChoices : curState.enableStoryChoices,
        presentationStyle: merged.presentationStyle,
      });
    }
    if (sameSessionCard && nextState.mode === "tavern") {
      if (curState.canContinue !== undefined) {
        merged.canContinue = Boolean(curState.canContinue);
      }
      if (curState.canSwipe !== undefined) {
        merged.canSwipe = Boolean(curState.canSwipe);
      }
      if (curState.greetingIndex !== undefined) {
        merged.greetingIndex = nonNegativeInt(curState.greetingIndex);
      }
      if (curState.greetingCount !== undefined) {
        merged.greetingCount = normalizeTavernGreetingCount(curState.greetingCount);
      }
      if (curState.canSwipeGreeting !== undefined) {
        merged.canSwipeGreeting = Boolean(curState.canSwipeGreeting);
      }
      if (curState.enableChatStatusWidget !== undefined) {
        merged.enableChatStatusWidget = Boolean(curState.enableChatStatusWidget);
      }
      if (curState.useDefaultStatusFields !== undefined) {
        merged.useDefaultStatusFields = Boolean(curState.useDefaultStatusFields);
      }
      if (curState.usingDefaultStatusFields !== undefined) {
        merged.usingDefaultStatusFields = Boolean(curState.usingDefaultStatusFields);
      }
      if (curState.defaultStatusFieldsEligible !== undefined) {
        merged.defaultStatusFieldsEligible = Boolean(curState.defaultStatusFieldsEligible);
      }
      if (curState.quickReplies !== undefined) {
        merged.quickReplies = normalizeTavernQuickReplies(curState.quickReplies);
      }
      if (curState.guests !== undefined) {
        merged.guests = normalizeTavernGuests(curState.guests);
      }
    }
    if (sameSessionCard && nextState.mode === "novel" && curState.canContinueChapter !== undefined) {
      merged.canContinueChapter = Boolean(curState.canContinueChapter);
    }
  } else {
    const isTransitionToDormant =
      nextState.runtimeActive === false && curState.runtimeActive !== false;
    if (isTransitionToDormant) {
      if (merged.isolation === undefined && curState.isolation !== undefined) {
        merged.isolation = null;
      }
    } else if (merged.isolation === undefined && curState.isolation !== undefined) {
      merged.isolation = curState.isolation;
    }
    if (
      merged.providerCapabilities === undefined &&
      curState.providerCapabilities !== undefined
    ) {
      merged.providerCapabilities = curState.providerCapabilities;
    }
    if (merged.applyDisplayRegex === undefined) {
      if (!isTransitionToDormant && sameSessionCard && curState.applyDisplayRegex !== undefined) {
        merged.applyDisplayRegex = Boolean(curState.applyDisplayRegex);
      } else if (merged.preset?.runtimeOptions?.applyDisplayRegex !== undefined) {
        merged.applyDisplayRegex = Boolean(merged.preset.runtimeOptions.applyDisplayRegex);
      }
    }
    if (merged.displayRegexCount === undefined) {
      if (!isTransitionToDormant && sameSessionCard && curState.displayRegexCount !== undefined) {
        merged.displayRegexCount = nonNegativeInt(curState.displayRegexCount);
      } else if (merged.preset?.displayRegexCount !== undefined) {
        merged.displayRegexCount = nonNegativeInt(merged.preset.displayRegexCount);
      }
    }
    if (
      !Object.prototype.hasOwnProperty.call(nextState, "displayPreview") &&
      !isTransitionToDormant &&
      sameSessionCard &&
      curState.displayPreview !== undefined
    ) {
      merged.displayPreview = normalizeDisplayPreview(curState.displayPreview);
    }
    if (
      !Object.prototype.hasOwnProperty.call(nextState, "playerPersonaId") &&
      !isTransitionToDormant &&
      sameSessionCard &&
      curState.playerPersonaId !== undefined
    ) {
      merged.playerPersonaId = normalizeOptionalId(curState.playerPersonaId);
    }
    if (
      !Object.prototype.hasOwnProperty.call(nextState, "presentationStyle") &&
      !isTransitionToDormant &&
      sameSessionCard &&
      curState.presentationStyle !== undefined
    ) {
      merged.presentationStyle = normalizePresentationStyle(curState.presentationStyle);
    }
    if (
      !Object.prototype.hasOwnProperty.call(nextState, "effectiveStoryChoices") &&
      !isTransitionToDormant &&
      sameSessionCard &&
      curState.effectiveStoryChoices !== undefined
    ) {
      merged.effectiveStoryChoices = resolveEffectiveStoryChoices({
        enableStoryChoices: merged.enableStoryChoices !== undefined ? merged.enableStoryChoices : curState.enableStoryChoices,
        presentationStyle: merged.presentationStyle,
      });
    }
    if (nextState.mode === "tavern" && !isTransitionToDormant && sameSessionCard) {
      if (!Object.prototype.hasOwnProperty.call(nextState, "canContinue") && curState.canContinue !== undefined) {
        merged.canContinue = Boolean(curState.canContinue);
      }
      if (!Object.prototype.hasOwnProperty.call(nextState, "canSwipe") && curState.canSwipe !== undefined) {
        merged.canSwipe = Boolean(curState.canSwipe);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "greetingIndex") &&
        curState.greetingIndex !== undefined
      ) {
        merged.greetingIndex = nonNegativeInt(curState.greetingIndex);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "greetingCount") &&
        curState.greetingCount !== undefined
      ) {
        merged.greetingCount = normalizeTavernGreetingCount(curState.greetingCount);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "canSwipeGreeting") &&
        curState.canSwipeGreeting !== undefined
      ) {
        merged.canSwipeGreeting = Boolean(curState.canSwipeGreeting);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "enableChatStatusWidget") &&
        curState.enableChatStatusWidget !== undefined
      ) {
        merged.enableChatStatusWidget = Boolean(curState.enableChatStatusWidget);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "useDefaultStatusFields") &&
        curState.useDefaultStatusFields !== undefined
      ) {
        merged.useDefaultStatusFields = Boolean(curState.useDefaultStatusFields);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "usingDefaultStatusFields") &&
        curState.usingDefaultStatusFields !== undefined
      ) {
        merged.usingDefaultStatusFields = Boolean(curState.usingDefaultStatusFields);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "defaultStatusFieldsEligible") &&
        curState.defaultStatusFieldsEligible !== undefined
      ) {
        merged.defaultStatusFieldsEligible = Boolean(curState.defaultStatusFieldsEligible);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "quickReplies") &&
        curState.quickReplies !== undefined
      ) {
        merged.quickReplies = normalizeTavernQuickReplies(curState.quickReplies);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "guests") &&
        curState.guests !== undefined
      ) {
        merged.guests = normalizeTavernGuests(curState.guests);
      }
    }
    if (nextState.mode === "novel" && !isTransitionToDormant && sameSessionCard) {
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "canContinueChapter") &&
        curState.canContinueChapter !== undefined
      ) {
        merged.canContinueChapter = Boolean(curState.canContinueChapter);
      }
    }
  }
  return normalizeSessionDisplaySlice(merged);
}

/**
 * Map a preset diagnostic issue code to a localized display label.
 */
export function formatPresetIssueLabel(t, code, count) {
  switch (code) {
    case "proprietary_macro":
      return t("presetIssueProprietaryMacro", { count });
    case "unsupported_macro":
      return t("presetIssueUnsupportedMacro", { count });
    case "script_dependency":
      return t("presetIssueScriptDependency", { count });
    case "tool_hijack":
    case "tool_like_directive":
      return t("presetIssueToolHijack", { count });
    case "template_syntax":
      return t("presetIssueTemplateSyntax", { count });
    default:
      return t("presetIssueUnknown", { code, count });
  }
}

/**
 * Build a compact fingerprint of a KT session's event stream so dock panels can detect
 * newly settled native turns, edits, regenerations, or branch resyncs without polling.
 */
export function buildSessionEventsDigest(events) {
  if (!Array.isArray(events) || events.length === 0) {
    return "0";
  }
  let maxEventId = -1;
  let branchEvents = 0;
  let maxTurnIndex = 0;
  let latestBranchForMaxTurn = 0;
  for (let i = 0; i < events.length; i += 1) {
    const evt = events[i];
    if (!evt || typeof evt !== "object") continue;
    const eid = evt.event_id;
    if (typeof eid === "number" && Number.isFinite(eid) && eid > maxEventId) {
      maxEventId = eid;
    }
    const ti = evt.turn_index;
    const bi = evt.branch_id;
    if (
      typeof ti === "number" &&
      Number.isFinite(ti) &&
      typeof bi === "number" &&
      Number.isFinite(bi)
    ) {
      branchEvents += 1;
      if (ti > maxTurnIndex) {
        maxTurnIndex = ti;
        latestBranchForMaxTurn = bi;
      } else if (ti === maxTurnIndex && bi > latestBranchForMaxTurn) {
        latestBranchForMaxTurn = bi;
      }
    }
  }
  const last = events[events.length - 1];
  const lastType = last && typeof last.type === "string" ? last.type : "";
  const lastEventId = last && typeof last.event_id === "number" ? String(last.event_id) : "";
  const lastTurn = last && typeof last.turn_index === "number" ? String(last.turn_index) : "";
  const lastBranch = last && typeof last.branch_id === "number" ? String(last.branch_id) : "";
  return `${events.length}|${maxEventId}|${branchEvents}|${maxTurnIndex}:${latestBranchForMaxTurn}|${lastType}:${lastEventId}:${lastTurn}:${lastBranch}`;
}

/**
 * Determine whether an observed work-context snapshot transition represents a settled
 * native KT turn in the same session (busy/running -> idle/ready or completed increment).
 */
export function shouldRefreshTavernOnWorkChange(prevWork, nextWork) {
  if (!nextWork || typeof nextWork !== "object") return false;
  if (!prevWork || typeof prevWork !== "object") return false;
  if ((nextWork.sessionId || "") !== (prevWork.sessionId || "")) return false;
  if (nextWork.connected === false) return false;
  const wasRunning = Boolean(prevWork.busy) || prevWork.status === "running";
  const nowBusy = Boolean(nextWork.busy) || nextWork.status === "running";
  if (wasRunning && !nowBusy) {
    return true;
  }
  const prevCompleted = Number.isFinite(Number(prevWork.completed))
    ? Number(prevWork.completed)
    : 0;
  const nextCompleted = Number.isFinite(Number(nextWork.completed))
    ? Number(nextWork.completed)
    : 0;
  return nextCompleted > prevCompleted && !nowBusy;
}

const WORLDBOOK_ISSUE_KEYS = {
  unsupported_position: "worldbookIssueUnsupportedPosition",
  unsupported_trigger: "worldbookIssueUnsupportedTrigger",
  unsupported_key: "worldbookIssueUnsupportedKey",
  script_content: "worldbookIssueScriptContent",
  invalid_entry: "worldbookIssueInvalidEntry",
};

/**
 * Format a worldbook compatibility issue summary or entry issue code cleanly.
 */
export function formatWorldbookIssueLabel(t, issueOrCode, countArg) {
  const code =
    typeof issueOrCode === "string"
      ? issueOrCode
      : issueOrCode?.code || "unknown";
  const count =
    typeof issueOrCode === "object" && issueOrCode !== null
      ? Number(issueOrCode.count) || 0
      : Number(countArg) || 0;
  const i18nKey = WORLDBOOK_ISSUE_KEYS[code];
  if (i18nKey) return t(i18nKey, { count });
  return t("worldbookIssueUnknown", { code, count });
}

/**
 * Map a presentation style key ("prose" | "interactive" | "game") to its localized label.
 */
export function formatPresentationStyleLabel(t, styleKey) {
  if (styleKey === "prose") return t("presentationStyleProse");
  if (styleKey === "game") return t("presentationStyleGame");
  return t("presentationStyleInteractive");
}

/**
 * Attempt to open a card's native Canvas web app and return crisp player feedback.
 */
export async function requestOpenCardWebApp(owner, t) {
  if (!owner || typeof owner.call !== "function") {
    return { opened: false, message: t("cardWebPanelUnavailable") };
  }
  try {
    const res = await owner.call("open_card_web_app", {});
    if (res && typeof res === "object" && res.opened === true) {
      return { opened: true, message: t("cardWebPanelCanvasOpened") };
    }
    return { opened: false, message: t("cardWebPanelUnavailable") };
  } catch (err) {
    return {
      opened: false,
      message: err?.message || t("cardWebPanelUnavailable"),
    };
  }
}

function clampSummaryMeter(item) {
  const min = Number.isFinite(Number(item?.min)) ? Number(item.min) : 0;
  const max = Number.isFinite(Number(item?.max)) ? Number(item.max) : 100;
  const val = Number.isFinite(Number(item?.value)) ? Number(item.value) : min;
  return {
    min,
    max,
    value: Math.min(max, Math.max(min, val)),
  };
}

/**
 * Normalize raw summary entries to valid non-empty id/label items without mutating input.
 */
export function normalizeHeaderSummaryItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  return rawItems.filter(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof item.id === "string" &&
      item.id &&
      typeof item.label === "string" &&
      item.label,
  );
}

/**
 * Format a compact single-line summary value for the Dock status bar.
 */
function formatCompactSummaryValue(item, t) {
  if (!item || typeof item !== "object") return "";
  const type = item.type;
  if (type === "meter") {
    const { max, value } = clampSummaryMeter(item);
    return `${item.value ?? value}/${max}`;
  }
  if (type === "inventory") {
    const list = Array.isArray(item.items) ? item.items : [];
    if (!list.length) return t("nativeInventoryEmpty");
    const preview = list
      .slice(0, 2)
      .map((entry) =>
        t("nativeInventoryItem", {
          label: entry?.label || "",
          quantity: entry?.quantity ?? 1,
        }),
      )
      .join(", ");
    return list.length > 2 ? `${preview} +${list.length - 2}` : preview;
  }
  if (type === "quest") {
    const done = Boolean(item.completed);
    const status = typeof item.status === "string" ? item.status.trim() : "";
    const badge = t(done ? "nativeCompleted" : "nativeNotCompleted");
    return status ? `${status} (${badge})` : badge;
  }
  if (type === "list") {
    const arr = Array.isArray(item.value) ? item.value.map((v) => String(v ?? "")) : [];
    if (!arr.length) return t("stateFieldEmpty");
    const joined = arr.slice(0, 3).join(", ");
    return arr.length > 3 ? `${joined} +${arr.length - 3}` : joined;
  }
  if (type === "number") {
    const hasMin = typeof item.min === "number" && Number.isFinite(item.min);
    const hasMax = typeof item.max === "number" && Number.isFinite(item.max);
    if (hasMin && hasMax) return `${item.value}/${item.max}`;
    return String(item.value ?? "");
  }
  if (type === "mvu") {
    const val = item.value;
    if (val !== null && typeof val === "object") {
      try {
        const raw = JSON.stringify(val);
        return raw.length > 48 ? `${raw.slice(0, 45)}…` : raw;
      } catch {
        return String(val);
      }
    }
    return String(val ?? "");
  }
  const str = String(item.value ?? "").trim();
  if (!str) return t("stateFieldEmpty");
  return str.length > 48 ? `${str.slice(0, 45)}…` : str;
}

/**
 * Project a summary item into compact display text and meter fill percentages.
 */
export function projectSummaryRow(item, t) {
  const hasMeter =
    item.type === "meter" ||
    (item.type === "number" &&
      typeof item.min === "number" &&
      typeof item.max === "number" &&
      item.max > item.min);
  let meterPercent = 0;
  let meterMin = 0;
  let meterMax = 100;
  let meterValue = 0;
  if (hasMeter) {
    const clamped = clampSummaryMeter(item);
    meterMin = clamped.min;
    meterMax = clamped.max;
    meterValue = clamped.value;
    meterPercent =
      meterMax > meterMin
        ? Math.round(((meterValue - meterMin) / (meterMax - meterMin)) * 100)
        : 0;
  }
  return {
    id: item.id,
    label: item.label,
    type: String(item.type || "text"),
    displayValue: formatCompactSummaryValue(item, t),
    hasMeter,
    meterPercent,
    meterMin,
    meterMax,
    meterValue,
  };
}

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
