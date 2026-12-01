import { computed, ref } from "vue";
import { ActionButton } from "@kohakuterrarium/ui-sdk";

import { useRoleplayText } from "./strings.js";

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype", "$internal"]);

/**
 * Pure structural inspection helpers for generic MVU JSON trees.
 * Contains zero card-specific field allowlists; all visual enrichments
 * (value+note tuples, current/max paired meters, diff highlights) are
 * inferred purely from generic shape and naming patterns.
 */
export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function encodePathKey(path) {
  return JSON.stringify(Array.isArray(path) ? path.map((seg) => String(seg)) : []);
}

export function decodeJsonPointerPath(rawPath) {
  if (Array.isArray(rawPath)) {
    return rawPath.map((seg) => String(seg));
  }
  if (typeof rawPath !== "string") return [];
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "/") return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((seg) => String(seg));
    } catch (_err) {
      // Fall through to pointer/slash splitting.
    }
  }
  if (trimmed.startsWith("/")) {
    return trimmed
      .slice(1)
      .split("/")
      .map((seg) => seg.replace(/~1/g, "/").replace(/~0/g, "~"));
  }
  return trimmed.split(".").filter(Boolean);
}

export function encodeJsonPointer(path) {
  if (!Array.isArray(path) || path.length === 0) return "";
  return (
    "/" +
    path
      .map((seg) => String(seg).replace(/~/g, "~0").replace(/\//g, "~1"))
      .join("/")
  );
}

/**
 * Detect generic MVU [scalarValue, shortDescription] two-element tuples.
 * Plain arrays of numbers, objects, tag lists (e.g., ["brave", "curious"]),
 * or longer lists are never coerced into a tuple.
 */
export function parseValueDescriptionTuple(value) {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const first = value[0];
  const second = value[1];
  const firstIsScalar =
    typeof first === "number" ||
    typeof first === "string" ||
    typeof first === "boolean" ||
    first === null;
  if (!firstIsScalar) return null;
  if (typeof second !== "string") return null;
  const desc = second.trim();
  if (!desc || desc.length > 160) return null;
  // When both elements are strings, distinguish a genuine explanatory note from a 2-item tag list
  // (e.g., ["brave", "curious"]). Require description-like prose/punctuation/length separation.
  if (typeof first === "string") {
    const firstTrim = first.trim();
    const looksLikeNote =
      desc.includes(" ") ||
      /[.,:;!?()（）【】、，。：；！？/\-]/.test(desc) ||
      desc.length >= Math.max(8, firstTrim.length + 3);
    if (!looksLikeNote) return null;
  }
  return {
    value: first,
    description: desc,
  };
}

function extractNumericScalar(value) {
  const tuple = parseValueDescriptionTuple(value);
  const candidate = tuple ? tuple.value : value;
  if (typeof candidate === "number" && Number.isFinite(candidate)) {
    return {
      num: candidate,
      description: tuple ? tuple.description : "",
      isTuple: Boolean(tuple),
    };
  }
  return null;
}

function normalizeMeterStem(rawStem) {
  return String(rawStem || "")
    .trim()
    .replace(/[\s_-]+/g, "")
    .toLowerCase();
}

function parseCurrentStem(key) {
  const clean = String(key || "").trim();
  if (!clean) return null;
  const patterns = [
    /^current[\s_-]+(.+)$/i,
    /^curr[\s_-]+(.+)$/i,
    /^cur[\s_-]+(.+)$/i,
    /^current([A-Z].*)$/,
    /^curr([A-Z].*)$/,
    /^(.+?)[\s_-]+(?:current|curr|cur)$/i,
    /^(.+?)(?:Current|Curr)$/,
    /^当前(.+)$/,
    /^目前(.+)$/,
    /^現有(.+)$/,
    /^现有(.+)$/,
    /^(.+?)当前值?$/,
  ];
  for (const re of patterns) {
    const m = re.exec(clean);
    if (m && m[1] && m[1].trim()) {
      return { stem: normalizeMeterStem(m[1]), displayLabel: m[1].trim(), explicitCurrent: true };
    }
  }
  return { stem: normalizeMeterStem(clean), displayLabel: clean, explicitCurrent: false };
}

function parseMaxStem(key) {
  const clean = String(key || "").trim();
  if (!clean) return null;
  const patterns = [
    /^max[\s_-]+(.+)$/i,
    /^maximum[\s_-]+(.+)$/i,
    /^max([A-Z0-9].*)$/,
    /^(.+?)[\s_-]+(?:max|maximum|cap|limit)$/i,
    /^(.+?)(?:Max|Maximum|Cap|Limit)$/,
    /^最大(.+)$/,
    /^上限(.+)$/,
    /^(.+?)最大值$/,
    /^(.+?)上限$/,
    /^(.+?)最大$/,
  ];
  for (const re of patterns) {
    const m = re.exec(clean);
    if (m && m[1] && m[1].trim()) {
      return { stem: normalizeMeterStem(m[1]), displayLabel: m[1].trim() };
    }
  }
  return null;
}

/**
 * Group sibling keys in a plain object into display items, automatically pairing
 * unambiguous current/max numeric fields into compact meters.
 * Ambiguous matches (e.g., multiple current or multiple max candidates sharing a stem)
 * are never merged and stay separate raw entries.
 */
export function buildSiblingDisplayItems(obj, basePath) {
  if (!isPlainObject(obj)) return [];
  const entries = Object.entries(obj).filter(([key]) => !RESERVED_KEYS.has(key));
  const currentByStem = new Map();
  const maxByStem = new Map();

  for (const [key, value] of entries) {
    const numeric = extractNumericScalar(value);
    if (!numeric) continue;
    const maxInfo = parseMaxStem(key);
    if (maxInfo && maxInfo.stem) {
      if (!maxByStem.has(maxInfo.stem)) maxByStem.set(maxInfo.stem, []);
      maxByStem.get(maxInfo.stem).push({ key, value, numeric, displayLabel: maxInfo.displayLabel });
      continue;
    }
    const currInfo = parseCurrentStem(key);
    if (currInfo && currInfo.stem) {
      if (!currentByStem.has(currInfo.stem)) currentByStem.set(currInfo.stem, []);
      currentByStem.get(currInfo.stem).push({
        key,
        value,
        numeric,
        displayLabel: currInfo.displayLabel,
        explicitCurrent: currInfo.explicitCurrent,
      });
    }
  }

  const pairedCurrentToMax = new Map();
  const consumedMaxKeys = new Set();

  for (const [stem, maxCandidates] of maxByStem.entries()) {
    if (maxCandidates.length !== 1) continue;
    const maxEntry = maxCandidates[0];
    if (maxEntry.numeric.num <= 0) continue;
    const currCandidates = currentByStem.get(stem) || [];
    if (currCandidates.length !== 1) continue;
    const currEntry = currCandidates[0];
    if (currEntry.key === maxEntry.key) continue;
    pairedCurrentToMax.set(currEntry.key, {
      label: currEntry.displayLabel || maxEntry.displayLabel || currEntry.key,
      currentKey: currEntry.key,
      maxKey: maxEntry.key,
      currentValue: currEntry.numeric.num,
      maxValue: maxEntry.numeric.num,
      description: currEntry.numeric.description || maxEntry.numeric.description,
      currentPath: [...basePath, currEntry.key],
      maxPath: [...basePath, maxEntry.key],
      currentRaw: currEntry.value,
      maxRaw: maxEntry.value,
      currentIsTuple: currEntry.numeric.isTuple,
      maxIsTuple: maxEntry.numeric.isTuple,
    });
    consumedMaxKeys.add(maxEntry.key);
  }

  const items = [];
  for (const [key, value] of entries) {
    if (consumedMaxKeys.has(key)) continue;
    const path = [...basePath, key];
    const meter = pairedCurrentToMax.get(key);
    if (meter) {
      const ratio = meter.maxValue > 0 ? meter.currentValue / meter.maxValue : 0;
      const percent = Math.max(0, Math.min(100, Math.round(ratio * 100)));
      const tone = ratio <= 0.25 ? "danger" : ratio <= 0.55 ? "warn" : "ok";
      items.push({
        kind: "meter",
        key,
        path,
        pathKey: encodePathKey(path),
        label: meter.label,
        currentKey: meter.currentKey,
        maxKey: meter.maxKey,
        currentPath: meter.currentPath,
        maxPath: meter.maxPath,
        currentValue: meter.currentValue,
        maxValue: meter.maxValue,
        currentRaw: meter.currentRaw,
        maxRaw: meter.maxRaw,
        description: meter.description,
        percent,
        tone,
      });
      continue;
    }

    const tuple = parseValueDescriptionTuple(value);
    if (tuple) {
      items.push({
        kind: "tuple",
        key,
        path,
        pathKey: encodePathKey(path),
        label: key,
        value: tuple.value,
        description: tuple.description,
        raw: value,
      });
      continue;
    }

    if (isPlainObject(value)) {
      items.push({
        kind: "object",
        key,
        path,
        pathKey: encodePathKey(path),
        label: key,
        value,
        childCount: Object.keys(value).filter((k) => !RESERVED_KEYS.has(k)).length,
      });
      continue;
    }

    if (Array.isArray(value)) {
      items.push({
        kind: "array",
        key,
        path,
        pathKey: encodePathKey(path),
        label: key,
        value,
      });
      continue;
    }

    items.push({
      kind: "scalar",
      key,
      path,
      pathKey: encodePathKey(path),
      label: key,
      value,
    });
  }

  return items;
}

/**
 * Index structured MVU diff entries by encoded path array for O(1) rendering lookups.
 */
export function buildDiffIndex(lastDiff) {
  const byPath = new Map();
  const changes = Array.isArray(lastDiff?.changes) ? lastDiff.changes : [];
  for (const change of changes) {
    if (!change || typeof change !== "object") continue;
    const path = decodeJsonPointerPath(change.path);
    if (!path.length) continue;
    const key = encodePathKey(path);
    const hasBefore = Object.prototype.hasOwnProperty.call(change, "before") ||
      Object.prototype.hasOwnProperty.call(change, "old");
    const hasAfter = Object.prototype.hasOwnProperty.call(change, "after") ||
      Object.prototype.hasOwnProperty.call(change, "new");
    const before = Object.prototype.hasOwnProperty.call(change, "before")
      ? change.before
      : change.old;
    const after = Object.prototype.hasOwnProperty.call(change, "after")
      ? change.after
      : change.new;
    byPath.set(key, {
      op: String(change.op || "replace"),
      path,
      hasBefore,
      hasAfter,
      before,
      after,
    });
    // Also index parent path when a tuple's element 0 changed (e.g., ["HP", "0"]).
    if (path.length >= 2 && path[path.length - 1] === "0") {
      const parentKey = encodePathKey(path.slice(0, -1));
      if (!byPath.has(parentKey)) {
        byPath.set(parentKey, {
          op: String(change.op || "replace"),
          path: path.slice(0, -1),
          hasBefore,
          hasAfter,
          before,
          after,
        });
      }
    }
  }
  return byPath;
}

/**
 * Format a compact human-readable diff badge for any scalar or [value, description] tuple.
 */
export function formatDiffBadge(diffEntry) {
  if (!diffEntry) return null;
  const beforeTuple = parseValueDescriptionTuple(diffEntry.before);
  const afterTuple = parseValueDescriptionTuple(diffEntry.after);
  const rawBefore = beforeTuple ? beforeTuple.value : diffEntry.before;
  const rawAfter = afterTuple ? afterTuple.value : diffEntry.after;

  if (
    diffEntry.hasBefore &&
    diffEntry.hasAfter &&
    typeof rawBefore === "number" &&
    Number.isFinite(rawBefore) &&
    typeof rawAfter === "number" &&
    Number.isFinite(rawAfter)
  ) {
    const delta = Math.round((rawAfter - rawBefore) * 1000) / 1000;
    const sign = delta > 0 ? "+" : "";
    return {
      text: `${rawBefore} -> ${rawAfter} (${sign}${delta})`,
      tone: delta > 0 ? "up" : delta < 0 ? "down" : "neutral",
      tooltip: `${rawBefore} -> ${rawAfter}`,
    };
  }

  if (diffEntry.op === "remove" || (diffEntry.hasBefore && !diffEntry.hasAfter)) {
    return {
      text: "removed",
      tone: "down",
      tooltip: formatCompactScalar(rawBefore),
    };
  }

  if (diffEntry.op === "add" || (!diffEntry.hasBefore && diffEntry.hasAfter)) {
    return {
      text: "new",
      tone: "up",
      tooltip: formatCompactScalar(rawAfter),
    };
  }

  return {
    text: "updated",
    tone: "neutral",
    tooltip: `${formatCompactScalar(rawBefore)} -> ${formatCompactScalar(rawAfter)}`,
  };
}

export function formatCompactScalar(value) {
  if (value === null) return "null";
  if (value === undefined) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 64 ? `${trimmed.slice(0, 61)}...` : trimmed;
  }
  try {
    const raw = JSON.stringify(value);
    return raw.length > 64 ? `${raw.slice(0, 61)}...` : raw;
  } catch (_err) {
    return String(value);
  }
}

/**
 * Project a compact, prioritized status bar list from a public MVU tree and lastDiff
 * for use in Play mini panels: paired meters first, then recently changed scalars/tuples,
 * then remaining scalars/tuples up to maxItems.
 */
export function buildCompactStatusHighlights(tree, lastDiff, maxItems) {
  const limit = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : 8;
  if (!isPlainObject(tree)) return [];
  const diffIndex = buildDiffIndex(lastDiff);
  const meters = [];
  const changed = [];
  const scalars = [];

  function walk(obj, prefix) {
    const items = buildSiblingDisplayItems(obj, prefix);
    for (const item of items) {
      const prefixLabel = prefix.length ? `${prefix.join(" / ")} · ${item.label}` : item.label;
      if (item.kind === "meter") {
        const diff =
          diffIndex.get(encodePathKey(item.currentPath)) ||
          diffIndex.get(encodePathKey(item.maxPath)) ||
          null;
        meters.push({
          ...item,
          fullLabel: prefixLabel,
          diffBadge: formatDiffBadge(diff),
        });
      } else if (item.kind === "tuple" || item.kind === "scalar") {
        const diff = diffIndex.get(item.pathKey) || null;
        const badge = formatDiffBadge(diff);
        const entry = {
          ...item,
          fullLabel: prefixLabel,
          displayValue: formatCompactScalar(item.value),
          diffBadge: badge,
        };
        if (badge) changed.push(entry);
        else scalars.push(entry);
      } else if (item.kind === "object" && prefix.length < 3) {
        walk(item.value, item.path);
      } else if (item.kind === "array") {
        const diff = diffIndex.get(item.pathKey) || null;
        const badge = formatDiffBadge(diff);
        const preview = item.value.slice(0, 3).map((v) => formatCompactScalar(v)).join(", ");
        const displayValue = item.value.length > 3 ? `${preview} +${item.value.length - 3}` : preview || "[]";
        const entry = {
          ...item,
          fullLabel: prefixLabel,
          displayValue,
          diffBadge: badge,
        };
        if (badge) changed.push(entry);
        else scalars.push(entry);
      }
    }
  }

  walk(tree, []);
  return [...meters, ...changed, ...scalars].slice(0, limit);
}

/**
 * Reconstruct a nested object tree from legacy flat mvu.values [{ id, label, value }]
 * when publicTree is not provided by an older snapshot.
 */
export function buildTreeFromFlatValues(rawValues) {
  if (!Array.isArray(rawValues) || rawValues.length === 0) return {};
  const root = {};
  for (const row of rawValues) {
    if (!row || typeof row !== "object") continue;
    const segments = decodeJsonPointerPath(row.id || row.label);
    if (!segments.length) continue;
    if (segments.some((seg) => RESERVED_KEYS.has(seg))) continue;
    let cur = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (!isPlainObject(cur[seg])) cur[seg] = {};
      cur = cur[seg];
    }
    cur[segments[segments.length - 1]] = row.value;
  }
  return root;
}

/**
 * Parse a user-typed input string into a typed JSON value when editing scalars or adding keys.
 */
export function parseSmartInputValue(rawText) {
  const text = String(rawText ?? "");
  const trimmed = text.trim();
  if (trimmed === "") return "";
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch (_err) {
      return text;
    }
  }
  return text;
}

function itemMatchesQuery(item, needle) {
  if (!needle) return true;
  if (item.label.toLowerCase().includes(needle)) return true;
  if (item.key && item.key.toLowerCase().includes(needle)) return true;
  if (item.kind === "meter") {
    return (
      String(item.currentValue).includes(needle) ||
      String(item.maxValue).includes(needle) ||
      (item.description && item.description.toLowerCase().includes(needle))
    );
  }
  if (item.kind === "tuple") {
    return (
      formatCompactScalar(item.value).toLowerCase().includes(needle) ||
      item.description.toLowerCase().includes(needle)
    );
  }
  if (item.kind === "scalar") {
    return formatCompactScalar(item.value).toLowerCase().includes(needle);
  }
  if (item.kind === "array") {
    return item.value.some((el) => formatCompactScalar(el).toLowerCase().includes(needle));
  }
  if (item.kind === "object") {
    return buildSiblingDisplayItems(item.value, item.path).some((child) =>
      itemMatchesQuery(child, needle),
    );
  }
  return false;
}

/**
 * Recursive tree viewer/editor node used inside MvuStatusBar and MvuPanel.
 */
export const MvuTreeBranch = {
  name: "RoleplayMvuTreeBranch",
  components: { ActionButton },
  props: {
    node: { type: Object, required: true },
    basePath: { type: Array, default: () => [] },
    diffIndex: { type: Object, required: true },
    editable: { type: Boolean, default: false },
    disabled: { type: Boolean, default: false },
    depth: { type: Number, default: 0 },
    searchQuery: { type: String, default: "" },
    onEditValue: { type: Function, default: null },
    onDeletePath: { type: Function, default: null },
  },
  setup(props) {
    const t = useRoleplayText();
    const collapsedGroups = ref({});
    const editingPathKey = ref("");
    const editDraftValue = ref("");
    const editDraftDesc = ref("");
    const editDraftMax = ref("");
    const editModeKind = ref("scalar");
    const addingInGroup = ref(false);
    const newKeyName = ref("");
    const newKeyValue = ref("");
    const arrayAddPathKey = ref("");
    const arrayAddDraft = ref("");
    const localError = ref("");

    const allItems = computed(() => buildSiblingDisplayItems(props.node, props.basePath));
    const filteredItems = computed(() => {
      const needle = String(props.searchQuery || "").trim().toLowerCase();
      if (!needle) return allItems.value;
      return allItems.value.filter((item) => itemMatchesQuery(item, needle));
    });

    function isGroupCollapsed(pathKey) {
      if (Object.prototype.hasOwnProperty.call(collapsedGroups.value, pathKey)) {
        return Boolean(collapsedGroups.value[pathKey]);
      }
      return props.depth >= 2;
    }

    function toggleGroup(pathKey) {
      collapsedGroups.value = {
        ...collapsedGroups.value,
        [pathKey]: !isGroupCollapsed(pathKey),
      };
    }

    function diffBadgeFor(path) {
      const entry = props.diffIndex.get(encodePathKey(path));
      return formatDiffBadge(entry);
    }

    function meterDiffBadge(item) {
      return (
        diffBadgeFor(item.currentPath) ||
        diffBadgeFor(item.maxPath) ||
        null
      );
    }

    function startEdit(item) {
      if (!props.editable || props.disabled) return;
      localError.value = "";
      editingPathKey.value = item.pathKey;
      editModeKind.value = item.kind;
      if (item.kind === "tuple") {
        editDraftValue.value = item.value === null ? "null" : String(item.value);
        editDraftDesc.value = item.description;
      } else if (item.kind === "meter") {
        editDraftValue.value = String(item.currentValue);
        editDraftMax.value = String(item.maxValue);
      } else {
        editDraftValue.value =
          typeof item.value === "object" && item.value !== null
            ? JSON.stringify(item.value)
            : item.value === null
              ? "null"
              : String(item.value ?? "");
      }
    }

    function cancelEdit() {
      editingPathKey.value = "";
      localError.value = "";
    }

    async function commitEdit(item) {
      if (!props.editable || props.disabled || typeof props.onEditValue !== "function") return;
      localError.value = "";
      try {
        if (item.kind === "tuple") {
          const parsedVal = parseSmartInputValue(editDraftValue.value);
          const desc = String(editDraftDesc.value ?? "").trim();
          const nextValue = desc ? [parsedVal, desc] : parsedVal;
          await props.onEditValue(item.path, nextValue);
        } else if (item.kind === "meter") {
          const nextCur = Number(editDraftValue.value);
          const nextMax = Number(editDraftMax.value);
          if (!Number.isFinite(nextCur) || !Number.isFinite(nextMax)) {
            localError.value = t("mvuEditInvalidNumber");
            return;
          }
          const curTuple = parseValueDescriptionTuple(item.currentRaw);
          const maxTuple = parseValueDescriptionTuple(item.maxRaw);
          if (nextCur !== item.currentValue) {
            await props.onEditValue(
              item.currentPath,
              curTuple ? [nextCur, curTuple.description] : nextCur,
            );
          }
          if (nextMax !== item.maxValue) {
            await props.onEditValue(
              item.maxPath,
              maxTuple ? [nextMax, maxTuple.description] : nextMax,
            );
          }
        } else {
          const parsed = parseSmartInputValue(editDraftValue.value);
          await props.onEditValue(item.path, parsed);
        }
        editingPathKey.value = "";
      } catch (err) {
        localError.value = err?.message || String(err);
      }
    }

    async function toggleBoolean(item) {
      if (!props.editable || props.disabled || typeof props.onEditValue !== "function") return;
      localError.value = "";
      try {
        await props.onEditValue(item.path, !item.value);
      } catch (err) {
        localError.value = err?.message || String(err);
      }
    }

    async function removePath(path) {
      if (!props.editable || props.disabled || typeof props.onDeletePath !== "function") return;
      localError.value = "";
      try {
        await props.onDeletePath(path);
      } catch (err) {
        localError.value = err?.message || String(err);
      }
    }

    async function appendArrayItem(item) {
      if (!props.editable || props.disabled || typeof props.onEditValue !== "function") return;
      const raw = String(arrayAddDraft.value || "").trim();
      if (!raw) return;
      localError.value = "";
      try {
        const nextArr = [...item.value, parseSmartInputValue(raw)];
        await props.onEditValue(item.path, nextArr);
        arrayAddDraft.value = "";
        arrayAddPathKey.value = "";
      } catch (err) {
        localError.value = err?.message || String(err);
      }
    }

    async function removeArrayElement(item, index) {
      if (!props.editable || props.disabled || typeof props.onEditValue !== "function") return;
      localError.value = "";
      try {
        const nextArr = item.value.filter((_, i) => i !== index);
        await props.onEditValue(item.path, nextArr);
      } catch (err) {
        localError.value = err?.message || String(err);
      }
    }

    async function commitAddKey() {
      if (!props.editable || props.disabled || typeof props.onEditValue !== "function") return;
      const key = String(newKeyName.value || "").trim();
      if (!key || RESERVED_KEYS.has(key)) {
        localError.value = t("mvuEditInvalidKey");
        return;
      }
      localError.value = "";
      try {
        await props.onEditValue([...props.basePath, key], parseSmartInputValue(newKeyValue.value));
        newKeyName.value = "";
        newKeyValue.value = "";
        addingInGroup.value = false;
      } catch (err) {
        localError.value = err?.message || String(err);
      }
    }

    return {
      t,
      filteredItems,
      editingPathKey,
      editDraftValue,
      editDraftDesc,
      editDraftMax,
      editModeKind,
      addingInGroup,
      newKeyName,
      newKeyValue,
      arrayAddPathKey,
      arrayAddDraft,
      localError,
      isGroupCollapsed,
      toggleGroup,
      diffBadgeFor,
      meterDiffBadge,
      formatCompactScalar,
      startEdit,
      cancelEdit,
      commitEdit,
      toggleBoolean,
      removePath,
      appendArrayItem,
      removeArrayElement,
      commitAddKey,
    };
  },
  template: `
    <div class="ktrp-mvu-branch" :data-depth="depth">
      <p v-if="localError" class="ktrp-error-inline" role="alert">{{ localError }}</p>

      <div
        v-for="item in filteredItems"
        :key="item.pathKey"
        class="ktrp-mvu-node"
        :class="'is-' + item.kind"
        :data-mvu-kind="item.kind"
        :data-testid="'kt-rp-mvu-node-' + encodeURIComponent(item.pathKey)"
      >
        <!-- Paired numeric meter -->
        <template v-if="item.kind === 'meter'">
          <div class="ktrp-mvu-meter-row">
            <div class="ktrp-mvu-row-head">
              <div class="ktrp-mvu-label-wrap">
                <span class="ktrp-mvu-key">{{ item.label }}</span>
                <span v-if="item.description" class="ktrp-mvu-desc">{{ item.description }}</span>
              </div>
              <div class="ktrp-mvu-val-wrap">
                <span class="ktrp-mvu-meter-num">{{ item.currentValue }} / {{ item.maxValue }}</span>
                <span
                  v-if="meterDiffBadge(item)"
                  class="ktrp-mvu-diff-badge"
                  :class="'is-' + meterDiffBadge(item).tone"
                  :title="meterDiffBadge(item).tooltip"
                  data-testid="kt-rp-mvu-diff-badge"
                >
                  {{ meterDiffBadge(item).text }}
                </span>
                <button
                  v-if="editable && editingPathKey !== item.pathKey"
                  type="button"
                  class="ktrp-mvu-icon-btn"
                  :disabled="disabled"
                  :title="t('mvuEditBtn')"
                  data-testid="kt-rp-mvu-edit-btn"
                  @click="startEdit(item)"
                >
                  {{ t('mvuEditBtn') }}
                </button>
              </div>
            </div>
            <div
              class="ktrp-state-meter ktrp-mvu-meter-track"
              role="progressbar"
              :aria-label="item.label"
              :aria-valuemin="0"
              :aria-valuemax="item.maxValue"
              :aria-valuenow="item.currentValue"
            >
              <div
                class="ktrp-state-meter-fill ktrp-mvu-meter-fill"
                :class="'is-' + item.tone"
                :style="{ width: item.percent + '%' }"
              />
            </div>
            <div v-if="editable && editingPathKey === item.pathKey" class="ktrp-mvu-inline-editor">
              <input
                v-model="editDraftValue"
                type="text"
                class="ktrp-input ktrp-mvu-input-sm"
                :aria-label="item.currentKey"
                :disabled="disabled"
                @keyup.enter="commitEdit(item)"
              />
              <span class="ktrp-muted">/</span>
              <input
                v-model="editDraftMax"
                type="text"
                class="ktrp-input ktrp-mvu-input-sm"
                :aria-label="item.maxKey"
                :disabled="disabled"
                @keyup.enter="commitEdit(item)"
              />
              <ActionButton size="sm" variant="primary" :disabled="disabled" @click="commitEdit(item)">
                {{ t('mvuEditApplyBtn') }}
              </ActionButton>
              <ActionButton size="sm" variant="ghost" :disabled="disabled" @click="cancelEdit">
                {{ t('editorCancelBtn') }}
              </ActionButton>
            </div>
          </div>
        </template>

        <!-- [value, description] tuple -->
        <template v-else-if="item.kind === 'tuple'">
          <div class="ktrp-mvu-kv-row">
            <div class="ktrp-mvu-row-head">
              <div class="ktrp-mvu-label-wrap">
                <span class="ktrp-mvu-key">{{ item.label }}</span>
                <span class="ktrp-mvu-desc">{{ item.description }}</span>
              </div>
              <div class="ktrp-mvu-val-wrap">
                <span class="ktrp-mvu-val">{{ formatCompactScalar(item.value) }}</span>
                <span
                  v-if="diffBadgeFor(item.path)"
                  class="ktrp-mvu-diff-badge"
                  :class="'is-' + diffBadgeFor(item.path).tone"
                  :title="diffBadgeFor(item.path).tooltip"
                  data-testid="kt-rp-mvu-diff-badge"
                >
                  {{ diffBadgeFor(item.path).text }}
                </span>
                <template v-if="editable && editingPathKey !== item.pathKey">
                  <button
                    type="button"
                    class="ktrp-mvu-icon-btn"
                    :disabled="disabled"
                    data-testid="kt-rp-mvu-edit-btn"
                    @click="startEdit(item)"
                  >
                    {{ t('mvuEditBtn') }}
                  </button>
                  <button
                    type="button"
                    class="ktrp-mvu-icon-btn is-danger"
                    :disabled="disabled"
                    data-testid="kt-rp-mvu-delete-btn"
                    @click="removePath(item.path)"
                  >
                    {{ t('editorRemoveItem') }}
                  </button>
                </template>
              </div>
            </div>
            <div v-if="editable && editingPathKey === item.pathKey" class="ktrp-mvu-inline-editor">
              <input
                v-model="editDraftValue"
                type="text"
                class="ktrp-input ktrp-mvu-input-sm"
                :placeholder="t('mvuEditValuePlaceholder')"
                :disabled="disabled"
                @keyup.enter="commitEdit(item)"
              />
              <input
                v-model="editDraftDesc"
                type="text"
                class="ktrp-input ktrp-mvu-input-grow"
                :placeholder="t('mvuEditDescPlaceholder')"
                :disabled="disabled"
                @keyup.enter="commitEdit(item)"
              />
              <ActionButton size="sm" variant="primary" :disabled="disabled" @click="commitEdit(item)">
                {{ t('mvuEditApplyBtn') }}
              </ActionButton>
              <ActionButton size="sm" variant="ghost" :disabled="disabled" @click="cancelEdit">
                {{ t('editorCancelBtn') }}
              </ActionButton>
            </div>
          </div>
        </template>

        <!-- Nested object group -->
        <template v-else-if="item.kind === 'object'">
          <div class="ktrp-mvu-group">
            <div class="ktrp-mvu-group-head">
              <button
                type="button"
                class="ktrp-mvu-group-toggle"
                :aria-expanded="String(!isGroupCollapsed(item.pathKey))"
                @click="toggleGroup(item.pathKey)"
              >
                <span class="ktrp-mvu-caret">{{ isGroupCollapsed(item.pathKey) ? '+' : '-' }}</span>
                <span class="ktrp-mvu-group-title">{{ item.label }}</span>
                <span class="ktrp-chip">{{ item.childCount }}</span>
              </button>
              <button
                v-if="editable"
                type="button"
                class="ktrp-mvu-icon-btn is-danger"
                :disabled="disabled"
                data-testid="kt-rp-mvu-delete-btn"
                @click="removePath(item.path)"
              >
                {{ t('editorRemoveItem') }}
              </button>
            </div>
            <div v-if="!isGroupCollapsed(item.pathKey)" class="ktrp-mvu-group-body">
              <RoleplayMvuTreeBranch
                :node="item.value"
                :base-path="item.path"
                :diff-index="diffIndex"
                :editable="editable"
                :disabled="disabled"
                :depth="depth + 1"
                :search-query="searchQuery"
                :on-edit-value="onEditValue"
                :on-delete-path="onDeletePath"
              />
            </div>
          </div>
        </template>

        <!-- Array list / tag collection -->
        <template v-else-if="item.kind === 'array'">
          <div class="ktrp-mvu-kv-row">
            <div class="ktrp-mvu-row-head">
              <span class="ktrp-mvu-key">{{ item.label }}</span>
              <div class="ktrp-mvu-val-wrap">
                <span
                  v-if="diffBadgeFor(item.path)"
                  class="ktrp-mvu-diff-badge"
                  :class="'is-' + diffBadgeFor(item.path).tone"
                  :title="diffBadgeFor(item.path).tooltip"
                  data-testid="kt-rp-mvu-diff-badge"
                >
                  {{ diffBadgeFor(item.path).text }}
                </span>
                <template v-if="editable">
                  <button
                    type="button"
                    class="ktrp-mvu-icon-btn"
                    :disabled="disabled"
                    @click="arrayAddPathKey = arrayAddPathKey === item.pathKey ? '' : item.pathKey"
                  >
                    + {{ t('editorAddBtn') }}
                  </button>
                  <button
                    type="button"
                    class="ktrp-mvu-icon-btn is-danger"
                    :disabled="disabled"
                    data-testid="kt-rp-mvu-delete-btn"
                    @click="removePath(item.path)"
                  >
                    {{ t('editorRemoveItem') }}
                  </button>
                </template>
              </div>
            </div>
            <div v-if="item.value.length" class="ktrp-mvu-tag-list">
              <span
                v-for="(entry, idx) in item.value"
                :key="idx"
                class="ktrp-chip ktrp-tag--editable"
              >
                <span>{{ formatCompactScalar(entry) }}</span>
                <button
                  v-if="editable"
                  type="button"
                  class="ktrp-chip-x"
                  :disabled="disabled"
                  :aria-label="t('editorRemoveItem')"
                  @click="removeArrayElement(item, idx)"
                >
                  x
                </button>
              </span>
            </div>
            <p v-else class="ktrp-muted ktrp-mvu-empty-inline">{{ t('stateFieldEmpty') }}</p>
            <div v-if="editable && arrayAddPathKey === item.pathKey" class="ktrp-mvu-inline-editor">
              <input
                v-model="arrayAddDraft"
                type="text"
                class="ktrp-input ktrp-mvu-input-grow"
                :placeholder="t('mvuAddItemPlaceholder')"
                :disabled="disabled"
                @keyup.enter="appendArrayItem(item)"
              />
              <ActionButton size="sm" variant="primary" :disabled="disabled" @click="appendArrayItem(item)">
                {{ t('editorAddBtn') }}
              </ActionButton>
            </div>
          </div>
        </template>

        <!-- Scalar leaf -->
        <template v-else>
          <div class="ktrp-mvu-kv-row">
            <div class="ktrp-mvu-row-head">
              <span class="ktrp-mvu-key">{{ item.label }}</span>
              <div class="ktrp-mvu-val-wrap">
                <button
                  v-if="typeof item.value === 'boolean' && editable"
                  type="button"
                  class="ktrp-mvu-bool-pill"
                  :class="{ 'is-on': item.value }"
                  :disabled="disabled"
                  @click="toggleBoolean(item)"
                >
                  {{ item.value ? 'true' : 'false' }}
                </button>
                <span v-else class="ktrp-mvu-val">{{ formatCompactScalar(item.value) }}</span>
                <span
                  v-if="diffBadgeFor(item.path)"
                  class="ktrp-mvu-diff-badge"
                  :class="'is-' + diffBadgeFor(item.path).tone"
                  :title="diffBadgeFor(item.path).tooltip"
                  data-testid="kt-rp-mvu-diff-badge"
                >
                  {{ diffBadgeFor(item.path).text }}
                </span>
                <template v-if="editable && editingPathKey !== item.pathKey">
                  <button
                    type="button"
                    class="ktrp-mvu-icon-btn"
                    :disabled="disabled"
                    data-testid="kt-rp-mvu-edit-btn"
                    @click="startEdit(item)"
                  >
                    {{ t('mvuEditBtn') }}
                  </button>
                  <button
                    type="button"
                    class="ktrp-mvu-icon-btn is-danger"
                    :disabled="disabled"
                    data-testid="kt-rp-mvu-delete-btn"
                    @click="removePath(item.path)"
                  >
                    {{ t('editorRemoveItem') }}
                  </button>
                </template>
              </div>
            </div>
            <div v-if="editable && editingPathKey === item.pathKey" class="ktrp-mvu-inline-editor">
              <input
                v-model="editDraftValue"
                type="text"
                class="ktrp-input ktrp-mvu-input-grow"
                :placeholder="t('mvuEditValuePlaceholder')"
                :disabled="disabled"
                @keyup.enter="commitEdit(item)"
              />
              <ActionButton size="sm" variant="primary" :disabled="disabled" @click="commitEdit(item)">
                {{ t('mvuEditApplyBtn') }}
              </ActionButton>
              <ActionButton size="sm" variant="ghost" :disabled="disabled" @click="cancelEdit">
                {{ t('editorCancelBtn') }}
              </ActionButton>
            </div>
          </div>
        </template>
      </div>

      <div v-if="editable" class="ktrp-mvu-add-row">
        <button
          v-if="!addingInGroup"
          type="button"
          class="ktrp-mvu-icon-btn"
          :disabled="disabled"
          data-testid="kt-rp-mvu-add-key-toggle"
          @click="addingInGroup = true"
        >
          + {{ t('mvuAddKeyBtn') }}
        </button>
        <div v-else class="ktrp-mvu-inline-editor" data-testid="kt-rp-mvu-add-key-form">
          <input
            v-model="newKeyName"
            type="text"
            class="ktrp-input ktrp-mvu-input-sm"
            :placeholder="t('mvuAddKeyNamePlaceholder')"
            :disabled="disabled"
          />
          <input
            v-model="newKeyValue"
            type="text"
            class="ktrp-input ktrp-mvu-input-grow"
            :placeholder="t('mvuAddKeyValuePlaceholder')"
            :disabled="disabled"
            @keyup.enter="commitAddKey"
          />
          <ActionButton size="sm" variant="primary" :disabled="disabled" @click="commitAddKey">
            {{ t('editorAddBtn') }}
          </ActionButton>
          <ActionButton size="sm" variant="ghost" :disabled="disabled" @click="addingInGroup = false">
            {{ t('editorCancelBtn') }}
          </ActionButton>
        </div>
      </div>
    </div>
  `,
};

/**
 * Compact generic MVU status bar designed for Play mini panels and Dock previews.
 * Renders paired numeric meters, recently updated diff pills, and an expandable
 * read-only public tree without hardcoding any card-specific key names.
 */
export const MvuStatusBar = {
  name: "RoleplayMvuStatusBar",
  components: { ActionButton, MvuTreeBranch },
  props: {
    publicTree: { type: Object, default: null },
    fallbackValues: { type: Array, default: () => [] },
    lastDiff: { type: Object, default: null },
    maxItems: { type: Number, default: 8 },
    compact: { type: Boolean, default: true },
  },
  setup(props) {
    const t = useRoleplayText();
    const expanded = ref(false);
    const searchQuery = ref("");

    const effectiveTree = computed(() => {
      if (isPlainObject(props.publicTree) && Object.keys(props.publicTree).length > 0) {
        return props.publicTree;
      }
      return buildTreeFromFlatValues(props.fallbackValues);
    });

    const hasTreeContent = computed(
      () => isPlainObject(effectiveTree.value) && Object.keys(effectiveTree.value).length > 0,
    );

    const diffIndex = computed(() => buildDiffIndex(props.lastDiff));
    const highlights = computed(() =>
      buildCompactStatusHighlights(effectiveTree.value, props.lastDiff, props.maxItems),
    );
    const topItemCount = computed(() => Object.keys(effectiveTree.value || {}).length);

    return {
      t,
      expanded,
      searchQuery,
      effectiveTree,
      hasTreeContent,
      diffIndex,
      highlights,
      topItemCount,
    };
  },
  template: `
    <div
      v-if="hasTreeContent"
      class="ktrp-mvu-status-bar"
      :class="{ 'is-compact': compact }"
      data-testid="kt-rp-mvu-status-bar"
    >
      <div class="ktrp-row-between">
        <span class="ktrp-label">{{ t('mvuStatusBarTitle') }}</span>
        <ActionButton
          size="sm"
          variant="ghost"
          :aria-expanded="String(expanded)"
          data-testid="kt-rp-mvu-status-toggle"
          @click="expanded = !expanded"
        >
          {{ expanded ? t('collapseFieldBtn') : t('expandFieldBtn') }}
        </ActionButton>
      </div>

      <div v-if="!expanded" class="ktrp-mvu-highlight-grid" data-testid="kt-rp-mvu-status-grid">
        <div
          v-for="item in highlights"
          :key="item.pathKey"
          class="ktrp-mvu-stat-tile"
          :class="'is-' + item.kind"
          :data-testid="'kt-rp-mvu-stat-' + encodeURIComponent(item.pathKey)"
        >
          <div class="ktrp-mvu-stat-top">
            <span class="ktrp-mvu-stat-label" :title="item.fullLabel">{{ item.label }}</span>
            <span
              v-if="item.diffBadge"
              class="ktrp-mvu-diff-badge"
              :class="'is-' + item.diffBadge.tone"
              :title="item.diffBadge.tooltip"
            >
              {{ item.diffBadge.text }}
            </span>
          </div>
          <template v-if="item.kind === 'meter'">
            <div class="ktrp-mvu-stat-val">{{ item.currentValue }} / {{ item.maxValue }}</div>
            <div
              class="ktrp-state-meter ktrp-mvu-meter-track"
              role="progressbar"
              :aria-label="item.label"
              :aria-valuemin="0"
              :aria-valuemax="item.maxValue"
              :aria-valuenow="item.currentValue"
            >
              <div
                class="ktrp-state-meter-fill ktrp-mvu-meter-fill"
                :class="'is-' + item.tone"
                :style="{ width: item.percent + '%' }"
              />
            </div>
          </template>
          <template v-else>
            <div class="ktrp-mvu-stat-val">{{ item.displayValue }}</div>
            <div v-if="item.description" class="ktrp-mvu-stat-desc">{{ item.description }}</div>
          </template>
        </div>
      </div>

      <div v-else class="ktrp-mvu-tree-scroll" data-testid="kt-rp-mvu-status-tree">
        <input
          v-if="topItemCount > 6"
          v-model="searchQuery"
          type="search"
          class="ktrp-input ktrp-mvu-search"
          :placeholder="t('mvuSearchPlaceholder')"
        />
        <MvuTreeBranch
          :node="effectiveTree"
          :base-path="[]"
          :diff-index="diffIndex"
          :editable="false"
          :disabled="true"
          :depth="0"
          :search-query="searchQuery"
        />
      </div>
    </div>
  `,
};
