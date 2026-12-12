import {
  normalizeChoicesPayload,
  normalizeOptionalId,
  normalizeStringList,
} from "./sharedHelpers.js";

// Preserve the original helper entry point without creating circular imports.
export {
  PRESENTATION_STYLES,
  normalizeChoicesPayload,
  normalizeDisplayPreview,
  normalizePresentationStyle,
  normalizeStateFields,
  normalizeTavernGuests,
  normalizeTavernQuickReplies,
  resolveEffectiveStoryChoices,
  sanitizeDownloadFilename,
} from "./sharedHelpers.js";
export * from "./novelHelpers.js";
export { formatNovelExport } from "./novelExport.js";
export * from "./presetHelpers.js";
export * from "./hostUrlHelpers.js";

export const DEFAULT_MAX_CARD_BYTES = 12 * 1024 * 1024;
export const DEFAULT_MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_WORLDBOOK_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_NOVEL_MEDIA_BYTES = 8 * 1024 * 1024;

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
 * Determine whether the roleplay runtime is active.
 * Only an explicit `runtimeActive === false` is treated as dormant;
 * undefined/missing defaults to `true` for backward compatibility.
 */
export function isRoleplayRuntimeActive(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return true;
  return state.runtimeActive !== false;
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
