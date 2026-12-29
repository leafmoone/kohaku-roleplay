import { computed, onMounted, ref, watch } from "vue";
import { ActionButton } from "@kohakuterrarium/ui-sdk";

import { compareIsoTimestamps } from "./MemoryTablesPanel.js";
import { useRoleplayText } from "./strings.js";

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype", "$internal", "$meta"]);
const MAX_SUFFIX_RE = /^(?:max[\s_-]+(.+)|max([A-Z0-9].*)|(.+?)[\s_-]+(?:max|maximum|cap|limit)|(.+?)(?:Max|Maximum|Cap|Limit)|(?:最大|上限)(.+)|(.+?)(?:最大值|上限|最大))$/;
const CURR_PREFIX_RE = /^(?:(?:current|curr|cur)[\s_-]+(.+)|(?:current|curr)([A-Z].*)|(.+?)[\s_-]+(?:current|curr|cur)|(.+?)(?:Current|Curr)|(?:当前|目前|现有)(.+)|(.+?)当前值?)$/;

export function mvuAttemptReceiptKey(attempt) {
  if (!attempt || typeof attempt !== "object") return "";
  const at = attempt.at === undefined || attempt.at === null ? "" : String(attempt.at);
  return JSON.stringify([at, Boolean(attempt.ok), typeof attempt.source === "string" ? attempt.source : ""]);
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function encodePathKey(path) {
  return JSON.stringify(Array.isArray(path) ? path.map((seg) => String(seg)) : []);
}

export function decodeJsonPointerPath(rawPath) {
  if (Array.isArray(rawPath)) return rawPath.map((seg) => String(seg));
  if (typeof rawPath !== "string") return [];
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "/") return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((seg) => String(seg));
    } catch (_err) {
      // Fall through to pointer or dot parsing.
    }
  }
  if (trimmed.startsWith("/")) {
    return trimmed.slice(1).split("/").map((seg) => seg.replace(/~1/g, "/").replace(/~0/g, "~"));
  }
  return trimmed.split(".").filter(Boolean);
}

export function parseValueDescriptionTuple(value) {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [first, second] = value;
  const okScalar = typeof first === "number" || typeof first === "string" || typeof first === "boolean" || first === null;
  if (!okScalar || typeof second !== "string") return null;
  const desc = second.trim();
  if (!desc || desc.length > 160) return null;
  if (typeof first === "string") {
    const looksLikeNote = desc.includes(" ") || /[.,:;!?()（）【】、，。：；！？/\-]/.test(desc) || desc.length >= Math.max(8, first.trim().length + 3);
    if (!looksLikeNote) return null;
  }
  return { value: first, description: desc };
}

function stringifyMvuValue(value) {
  return JSON.stringify(value, (key, item) => key === "$meta" ? undefined : item);
}

export function formatCompactScalar(value) {
  if (value === null) return "null";
  if (value === undefined) return "";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 72 ? `${trimmed.slice(0, 69)}...` : trimmed;
  }
  try {
    const raw = stringifyMvuValue(value);
    return raw.length > 72 ? `${raw.slice(0, 69)}...` : raw;
  } catch (_err) {
    return String(value);
  }
}

export function buildDiffIndex(lastDiff) {
  const byPath = new Map();
  for (const change of Array.isArray(lastDiff?.changes) ? lastDiff.changes : []) {
    if (!change || typeof change !== "object") continue;
    const path = decodeJsonPointerPath(change.path);
    if (!path.length) continue;
    const entry = {
      op: String(change.op || "replace"),
      hasBefore: Object.prototype.hasOwnProperty.call(change, "before") || Object.prototype.hasOwnProperty.call(change, "old"),
      hasAfter: Object.prototype.hasOwnProperty.call(change, "after") || Object.prototype.hasOwnProperty.call(change, "new"),
      before: Object.prototype.hasOwnProperty.call(change, "before") ? change.before : change.old,
      after: Object.prototype.hasOwnProperty.call(change, "after") ? change.after : change.new,
    };
    byPath.set(encodePathKey(path), entry);
    if (path.length >= 2 && path[path.length - 1] === "0") {
      const parentKey = encodePathKey(path.slice(0, -1));
      if (!byPath.has(parentKey)) byPath.set(parentKey, entry);
    }
  }
  return byPath;
}

export function formatDiffBadge(diffEntry) {
  if (!diffEntry) return null;
  const beforeTuple = parseValueDescriptionTuple(diffEntry.before);
  const afterTuple = parseValueDescriptionTuple(diffEntry.after);
  const rawBefore = beforeTuple ? beforeTuple.value : diffEntry.before;
  const rawAfter = afterTuple ? afterTuple.value : diffEntry.after;
  if (diffEntry.hasBefore && diffEntry.hasAfter && typeof rawBefore === "number" && Number.isFinite(rawBefore) && typeof rawAfter === "number" && Number.isFinite(rawAfter)) {
    const delta = Math.round((rawAfter - rawBefore) * 1000) / 1000;
    return { text: `${rawBefore} -> ${rawAfter} (${delta > 0 ? "+" : ""}${delta})`, tone: delta > 0 ? "up" : delta < 0 ? "down" : "neutral", tooltip: `${rawBefore} -> ${rawAfter}` };
  }
  if (diffEntry.op === "remove" || (diffEntry.hasBefore && !diffEntry.hasAfter)) {
    return { text: "removed", tone: "down", tooltip: formatCompactScalar(rawBefore) };
  }
  if (diffEntry.op === "add" || (!diffEntry.hasBefore && diffEntry.hasAfter)) {
    return { text: "new", tone: "up", tooltip: formatCompactScalar(rawAfter) };
  }
  return { text: "updated", tone: "neutral", tooltip: `${formatCompactScalar(rawBefore)} -> ${formatCompactScalar(rawAfter)}` };
}

export function buildTreeFromFlatValues(rawValues) {
  if (!Array.isArray(rawValues) || rawValues.length === 0) return {};
  const root = {};
  for (const row of rawValues) {
    if (!row || typeof row !== "object") continue;
    const segments = decodeJsonPointerPath(row.id || row.label);
    if (!segments.length || segments.some((seg) => RESERVED_KEYS.has(seg))) continue;
    let cur = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      if (!isPlainObject(cur[segments[i]])) cur[segments[i]] = {};
      cur = cur[segments[i]];
    }
    cur[segments[segments.length - 1]] = row.value;
  }
  return root;
}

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
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.parse(trimmed);
    } catch (_err) {
      return text;
    }
  }
  return text;
}

function parseStemMatch(re, key) {
  const m = re.exec(String(key || "").trim());
  const raw = m ? m.slice(1).find((part) => part && part.trim()) : "";
  return raw ? { stem: raw.trim().replace(/[\s_-]+/g, "").toLowerCase(), label: raw.trim() } : null;
}

function pairMetersInObject(entries) {
  const currMap = new Map();
  const maxMap = new Map();
  for (const [key, value] of entries) {
    const tuple = parseValueDescriptionTuple(value);
    const num = tuple ? tuple.value : value;
    if (typeof num !== "number" || !Number.isFinite(num)) continue;
    const maxHit = parseStemMatch(MAX_SUFFIX_RE, key);
    if (maxHit?.stem) {
      if (!maxMap.has(maxHit.stem)) maxMap.set(maxHit.stem, []);
      maxMap.get(maxHit.stem).push({ key, value, num, desc: tuple ? tuple.description : "", label: maxHit.label });
      continue;
    }
    const currHit = parseStemMatch(CURR_PREFIX_RE, key) || { stem: key.trim().replace(/[\s_-]+/g, "").toLowerCase(), label: key.trim() };
    if (currHit.stem) {
      if (!currMap.has(currHit.stem)) currMap.set(currHit.stem, []);
      currMap.get(currHit.stem).push({ key, value, num, desc: tuple ? tuple.description : "", label: currHit.label });
    }
  }
  const paired = new Map();
  const consumedMax = new Set();
  for (const [stem, maxList] of maxMap.entries()) {
    const currList = currMap.get(stem) || [];
    if (maxList.length !== 1 || currList.length !== 1 || maxList[0].num <= 0 || currList[0].key === maxList[0].key) continue;
    paired.set(currList[0].key, {
      label: currList[0].label || maxList[0].label || currList[0].key,
      currentValue: currList[0].num,
      maxValue: maxList[0].num,
      maxKey: maxList[0].key,
      currentRaw: currList[0].value,
      maxRaw: maxList[0].value,
      description: currList[0].desc || maxList[0].desc,
    });
    consumedMax.add(maxList[0].key);
  }
  return { paired, consumedMax };
}

function collectLeafItems(obj, basePath, subLabels, diffIndex, out) {
  const entries = Object.entries(obj).filter(([key]) => !RESERVED_KEYS.has(key));
  const { paired, consumedMax } = pairMetersInObject(entries);
  for (const [key, value] of entries) {
    if (consumedMax.has(key)) continue;
    const path = [...basePath, key];
    const meter = paired.get(key);
    if (meter) {
      const maxPath = [...basePath, meter.maxKey];
      const ratio = meter.maxValue > 0 ? meter.currentValue / meter.maxValue : 0;
      out.push({
        kind: "meter", path, pathKey: encodePathKey(path), currentPath: path, maxPath,
        label: [...subLabels, meter.label].join(" · "),
        currentValue: meter.currentValue, maxValue: meter.maxValue,
        currentRaw: meter.currentRaw, maxRaw: meter.maxRaw, description: meter.description,
        percent: Math.max(0, Math.min(100, Math.round(ratio * 100))),
        tone: ratio <= 0.25 ? "danger" : ratio <= 0.55 ? "warn" : "ok",
        displayValue: `${meter.currentValue} / ${meter.maxValue}`,
        diffBadge: formatDiffBadge(diffIndex.get(encodePathKey(path)) || diffIndex.get(encodePathKey(maxPath))),
      });
      continue;
    }
    if (isPlainObject(value)) {
      const hasVariables = Object.keys(value).some((k) => !RESERVED_KEYS.has(k));
      if (!hasVariables && Object.hasOwn(value, "$meta")) continue;
      if (hasVariables && basePath.length < 6) {
        collectLeafItems(value, path, [...subLabels, key], diffIndex, out);
        continue;
      }
    }
    const tuple = parseValueDescriptionTuple(value);
    const kind = tuple ? "tuple" : Array.isArray(value) || isPlainObject(value) ? "json" : typeof value === "boolean" ? "boolean" : "scalar";
    const resolvedVal = tuple ? tuple.value : value;
    out.push({
      kind, path, pathKey: encodePathKey(path),
      label: [...subLabels, key].join(" · "),
      value: resolvedVal, description: tuple ? tuple.description : "",
      displayValue: formatCompactScalar(resolvedVal),
      diffBadge: formatDiffBadge(diffIndex.get(encodePathKey(path))),
    });
  }
}

export function flattenMvuGroups(tree, searchQuery, diffIndex) {
  if (!isPlainObject(tree)) return [];
  const needle = String(searchQuery || "").trim().toLowerCase();
  const resolvedDiff = diffIndex instanceof Map ? diffIndex : new Map();
  const groups = [];
  const rootScalars = {};
  for (const [key, value] of Object.entries(tree)) {
    if (RESERVED_KEYS.has(key)) continue;
    if (isPlainObject(value) && Object.keys(value).some((k) => !RESERVED_KEYS.has(k))) {
      const items = [];
      collectLeafItems(value, [key], [], resolvedDiff, items);
      if (items.length) groups.push({ key, label: key, items });
    } else {
      rootScalars[key] = value;
    }
  }
  if (Object.keys(rootScalars).length) {
    const items = [];
    collectLeafItems(rootScalars, [], [], resolvedDiff, items);
    if (items.length) groups.unshift({ key: "__root__", label: "", items });
  }
  if (!needle) return groups;
  return groups
    .map((g) => (g.label.toLowerCase().includes(needle) ? g : {
      ...g,
      items: g.items.filter((i) => i.label.toLowerCase().includes(needle) || i.displayValue.toLowerCase().includes(needle) || (i.description && i.description.toLowerCase().includes(needle))),
    }))
    .filter((g) => g.items.length > 0);
}

const settlementProps = {
  settlementModel: String,
  listSettlementModels: Function,
  setSettlementModel: Function,
};

// Mounted only inside an expanded MVU or memory toolbar.
export const SettlementModelSelect = {
  name: "RoleplaySettlementModelSelect",
  components: { ActionButton },
  props: { ...settlementProps, disabled: Boolean },
  setup(props) {
    const t = useRoleplayText();
    const models = ref([]);
    const listedCurrent = ref("");
    const busy = ref(false);
    const error = ref("");
    const current = computed(() =>
      props.settlementModel === undefined ? listedCurrent.value : props.settlementModel || "",
    );
    const missing = computed(() => current.value && !models.value.some((m) => m.id === current.value));

    async function load() {
      if (busy.value) return;
      busy.value = true;
      error.value = "";
      try {
        const result = await props.listSettlementModels();
        if (!Array.isArray(result?.models)) throw new Error(t("loadFailed"));
        models.value = result.models;
        listedCurrent.value = result.current || "";
      } catch (err) {
        error.value = t("settlementModelsFailed", { reason: err?.message || String(err) });
      } finally {
        busy.value = false;
      }
    }
    onMounted(load);

    async function change(event) {
      const model = event.target.value;
      // Only a confirmed state update may move the selection.
      event.target.value = current.value;
      if (busy.value || props.disabled || model === current.value) return;
      busy.value = true;
      error.value = "";
      try {
        await props.setSettlementModel({ model: model || null });
      } catch (err) {
        error.value = t("settlementSaveFailed", { reason: err?.message || String(err) });
      } finally {
        busy.value = false;
      }
    }
    return { t, models, current, missing, busy, error, load, change };
  },
  template: `
    <div class="ktrp-settlement" :aria-busy="busy">
      <label class="ktrp-inline-actions">
        <span class="ktrp-label">{{ t('settlementModelLabel') }}</span>
        <select class="ktrp-select" data-testid="kt-rp-mvu-settlement-model"
          :value="current" :disabled="disabled || busy" @change="change">
          <option value="">{{ t('settlementFollowCurrent') }}</option>
          <option v-if="missing" :value="current">{{ current }}</option>
          <option v-for="item in models" :key="item.id" :value="item.id">{{ item.label || item.id }}</option>
        </select>
      </label>
      <p class="ktrp-muted">{{ t('settlementModelHint') }}</p>
      <div v-if="error" class="ktrp-banner ktrp-banner--error" role="alert" data-testid="kt-rp-settlement-error">
        <span>{{ error }}</span>
        <ActionButton size="sm" variant="ghost" :disabled="busy" @click="load">{{ t('refresh') }}</ActionButton>
      </div>
    </div>
  `,
};

/**
 * Self-contained collapsible MVU variable manager for RoleplayDockPanel.
 */
export const MvuPanel = {
  name: "RoleplayMvuPanel",
  components: { ActionButton, SettlementModelSelect },
  props: {
    ...settlementProps,
    mvu: { type: Object, required: true },
    saveSelection: { type: Function, required: true },
    fetchTree: { type: Function, default: null },
    editValue: { type: Function, default: null },
    rollbackMvu: { type: Function, default: null },
    setMvuSettings: { type: Function, default: null },
    retryMvuFork: { type: Function, default: null },
    disabled: { type: Boolean, default: false },
    runtimeActive: { type: Boolean, default: true },
  },
  setup(props) {
    const t = useRoleplayText();
    const expanded = ref(Boolean(props.mvu?.lastAttempt?.ok === false));
    const activeTab = ref("tree");
    const searchQuery = ref("");
    const treeState = ref({
      tree: null, revision: null, lastDiff: null, lastAttempt: null,
      historyCount: null, settleMode: null, forkSupported: null,
    });
    const treeLoading = ref(false);
    const treeError = ref("");
    const actionBusy = ref(false);
    const actionError = ref("");
    const actionStatus = ref("");
    const editingPathKey = ref("");
    const editDraftValue = ref("");
    const editDraftDesc = ref("");
    const editDraftMax = ref("");
    const draft = ref(new Map());
    const acknowledged = ref(null);
    const saving = ref(false);
    const feedback = ref("");
    let loadSeq = 0;

    const options = computed(() => {
      const rows = Array.isArray(props.mvu?.options) ? props.mvu.options : [];
      return rows.filter(({ id }) => !decodeJsonPointerPath(id).includes("$meta"));
    });
    const selected = computed(() => new Set(Array.isArray(props.mvu?.selected) ? props.mvu.selected : []));
    const savedSelection = computed(() => acknowledged.value ?? selected.value);
    const checked = computed(() => {
      const ids = new Set(savedSelection.value);
      for (const [id, on] of draft.value) {
        if (on) ids.add(id);
        else ids.delete(id);
      }
      return ids;
    });
    const canSave = computed(() => !props.disabled && !saving.value && options.value.some(({ id }) => checked.value.has(id) !== savedSelection.value.has(id)));
    const currentRevision = computed(() => (Number.isInteger(treeState.value.revision) ? treeState.value.revision : Number.isInteger(props.mvu?.revision) ? props.mvu.revision : 0));
    const settleMode = computed(() => ((treeState.value.settleMode || props.mvu?.settleMode) === "fork" ? "fork" : "inline"));
    const selectedModel = computed(() =>
      props.settlementModel === undefined ? props.mvu?.settlementModel : props.settlementModel,
    );
    const forkSupported = computed(() =>
      Boolean(props.mvu?.forkSupported ?? treeState.value.forkSupported),
    );
    const historyCount = computed(() => {
      if (Number.isInteger(treeState.value.historyCount) && treeState.value.historyCount >= 0) return treeState.value.historyCount;
      return Number.isInteger(props.mvu?.historyCount) && props.mvu.historyCount >= 0 ? props.mvu.historyCount : 0;
    });
    const effectiveLastDiff = computed(() => {
      const a = treeState.value.lastDiff;
      const b = props.mvu?.lastDiff || null;
      if (!a || !b) return a || b;
      return (Number.isInteger(b.revision) ? b.revision : -1) > (Number.isInteger(a.revision) ? a.revision : -1) ? b : a;
    });
    const effectiveLastAttempt = computed(() => {
      const full = treeState.value.lastAttempt;
      const broadcast = props.mvu?.lastAttempt || null;
      if (!full || !broadcast) return full || broadcast;
      if (mvuAttemptReceiptKey(full) === mvuAttemptReceiptKey(broadcast)) return full;
      const propRev = Number.isInteger(props.mvu?.revision) ? props.mvu.revision : -1;
      const fullRev = Number.isInteger(treeState.value.revision) ? treeState.value.revision : -1;
      if (fullRev !== propRev) return fullRev > propRev ? full : broadcast;
      return compareIsoTimestamps(full.at, broadcast.at) > 0 ? full : broadcast;
    });
    const displayTree = computed(() => (isPlainObject(treeState.value.tree) ? treeState.value.tree : isPlainObject(props.mvu?.publicTree) ? props.mvu.publicTree : buildTreeFromFlatValues(props.mvu?.values)));
    const diffIndex = computed(() => buildDiffIndex(effectiveLastDiff.value));
    const allGroups = computed(() => flattenMvuGroups(displayTree.value, "", diffIndex.value));
    const totalVarCount = computed(() => allGroups.value.reduce((acc, g) => acc + g.items.length, 0));
    const visibleGroups = computed(() => {
      const needle = String(searchQuery.value || "").trim().toLowerCase();
      if (!needle) return allGroups.value;
      return allGroups.value
        .map((g) => (g.label.toLowerCase().includes(needle) ? g : {
          ...g,
          items: g.items.filter((i) => i.label.toLowerCase().includes(needle) || i.displayValue.toLowerCase().includes(needle) || (i.description && i.description.toLowerCase().includes(needle))),
        }))
        .filter((g) => g.items.length > 0);
    });
    const controlsLocked = computed(() => Boolean(props.disabled || actionBusy.value || !props.runtimeActive));
    const canEditTree = computed(() => typeof props.editValue === "function" && isPlainObject(displayTree.value));
    const canRetryFork = computed(() => typeof props.retryMvuFork === "function" && settleMode.value === "fork" && effectiveLastAttempt.value?.ok === false && effectiveLastAttempt.value?.source === "fork");

    function applyTreePayload(payload) {
      if (!payload || typeof payload !== "object") return;
      const cur = treeState.value;
      treeState.value = {
        tree: isPlainObject(payload.tree) ? payload.tree : cur.tree,
        revision: Number.isInteger(payload.revision) ? payload.revision : cur.revision,
        lastDiff: payload.lastDiff !== undefined ? payload.lastDiff : cur.lastDiff,
        lastAttempt: payload.lastAttempt !== undefined ? payload.lastAttempt : cur.lastAttempt,
        historyCount: Number.isInteger(payload.historyCount) ? payload.historyCount : cur.historyCount,
        settleMode: payload.settleMode === "inline" || payload.settleMode === "fork" ? payload.settleMode : cur.settleMode,
        forkSupported: typeof payload.forkSupported === "boolean" ? payload.forkSupported : cur.forkSupported,
      };
    }

    async function loadFullTree() {
      if (typeof props.fetchTree !== "function") return;
      const seq = ++loadSeq;
      treeLoading.value = true;
      treeError.value = "";
      try {
        const res = await props.fetchTree();
        if (seq === loadSeq) applyTreePayload(res);
      } catch (err) {
        if (seq === loadSeq) treeError.value = err?.message || String(err);
      } finally {
        if (seq === loadSeq) treeLoading.value = false;
      }
    }

    function toggleExpanded() {
      expanded.value = !expanded.value;
      const needsSync = !isPlainObject(treeState.value.tree) || (Number.isInteger(props.mvu?.revision) && props.mvu.revision !== treeState.value.revision) || mvuAttemptReceiptKey(props.mvu?.lastAttempt) !== mvuAttemptReceiptKey(treeState.value.lastAttempt);
      if (expanded.value && needsSync) void loadFullTree();
    }

    onMounted(() => { if (expanded.value) void loadFullTree(); });

    watch(
      () => [props.mvu?.revision, props.mvu?.historyCount, props.mvu?.settleMode, props.mvu?.forkSupported],
      ([nextRev, nextHist, nextMode, nextFork], [prevRev]) => {
        const patch = {};
        if (Number.isInteger(nextHist)) patch.historyCount = nextHist;
        if (nextMode === "inline" || nextMode === "fork") patch.settleMode = nextMode;
        if (typeof nextFork === "boolean") patch.forkSupported = nextFork;
        if (Object.keys(patch).length) treeState.value = { ...treeState.value, ...patch };
        if (nextRev !== prevRev && Number.isInteger(nextRev) && nextRev !== treeState.value.revision && (expanded.value || props.mvu?.lastAttempt?.ok === false)) void loadFullTree();
      },
    );

    watch(
      () => mvuAttemptReceiptKey(props.mvu?.lastAttempt),
      (nextKey, prevKey) => {
        if (nextKey === prevKey) return;
        if (!nextKey) {
          treeState.value = { ...treeState.value, lastAttempt: null };
          return;
        }
        if (props.mvu?.lastAttempt?.ok === false) expanded.value = true;
        if (nextKey !== mvuAttemptReceiptKey(treeState.value.lastAttempt) && (expanded.value || props.mvu?.lastAttempt?.ok === false)) void loadFullTree();
      },
    );

    watch(selected, () => {
      if (acknowledged.value && acknowledged.value.size === selected.value.size && [...acknowledged.value].every((id) => selected.value.has(id))) acknowledged.value = null;
    });

    function setChecked(id, isChecked) {
      if (props.disabled || saving.value) return;
      if (isChecked === savedSelection.value.has(id)) draft.value.delete(id);
      else draft.value.set(id, isChecked);
      feedback.value = "";
    }

    async function save() {
      if (!canSave.value) return;
      const ids = options.value.filter(({ id }) => checked.value.has(id)).map(({ id }) => id);
      saving.value = true;
      feedback.value = "";
      try {
        const reply = await props.saveSelection(ids);
        const saved = new Set(Array.isArray(reply?.mvu?.selected) ? reply.mvu.selected : ids);
        acknowledged.value = saved.size === selected.value.size && [...saved].every((id) => selected.value.has(id)) ? null : saved;
        draft.value.clear();
        feedback.value = "saved";
      } catch (_err) {
        feedback.value = "error";
      } finally {
        saving.value = false;
      }
    }

    async function runMvuMutation(fn, toastKey) {
      actionBusy.value = true;
      actionError.value = "";
      actionStatus.value = "";
      try {
        const res = await fn();
        if (res && res.mvuTree) applyTreePayload(res.mvuTree);
        else await loadFullTree();
        if (toastKey) actionStatus.value = t(toastKey);
        return true;
      } catch (err) {
        const msg = String(err?.message || err || "");
        if (/revision|conflict|stale/i.test(msg)) {
          await loadFullTree();
          actionError.value = t("mvuRevisionConflict");
        } else {
          actionError.value = msg;
        }
        return false;
      } finally {
        actionBusy.value = false;
      }
    }

    function startEdit(item) {
      if (controlsLocked.value || !canEditTree.value) return;
      actionError.value = "";
      editingPathKey.value = item.pathKey;
      editDraftDesc.value = item.kind === "tuple" ? item.description : "";
      editDraftMax.value = item.kind === "meter" ? String(item.maxValue) : "";
      editDraftValue.value = item.kind === "meter" ? String(item.currentValue) : item.kind === "json" ? stringifyMvuValue(item.value) : item.value === null ? "null" : String(item.value ?? "");
    }

    function cancelEdit() {
      editingPathKey.value = "";
      actionError.value = "";
    }

    async function commitEdit(item) {
      if (controlsLocked.value || !canEditTree.value) return;
      actionError.value = "";
      if (item.kind === "meter") {
        const curRaw = String(editDraftValue.value ?? "").trim();
        const maxRaw = String(editDraftMax.value ?? "").trim();
        const nextCur = Number(curRaw);
        const nextMax = Number(maxRaw);
        if (!curRaw || !maxRaw || !Number.isFinite(nextCur) || !Number.isFinite(nextMax)) {
          actionError.value = t("mvuEditInvalidNumber");
          return;
        }
        let ok = true;
        if (nextCur !== item.currentValue) {
          const curTuple = parseValueDescriptionTuple(item.currentRaw);
          ok = await runMvuMutation(() => props.editValue({ expectedRevision: currentRevision.value, op: "set", path: item.currentPath, value: curTuple ? [nextCur, curTuple.description] : nextCur }), "mvuEditSavedToast");
        }
        if (ok && nextMax !== item.maxValue) {
          const maxTuple = parseValueDescriptionTuple(item.maxRaw);
          ok = await runMvuMutation(() => props.editValue({ expectedRevision: currentRevision.value, op: "set", path: item.maxPath, value: maxTuple ? [nextMax, maxTuple.description] : nextMax }), "mvuEditSavedToast");
        }
        if (ok) editingPathKey.value = "";
        return;
      }
      let nextValue = null;
      if (item.kind === "json") {
        try {
          nextValue = JSON.parse(String(editDraftValue.value || ""));
        } catch (_err) {
          actionError.value = t("mvuEditInvalidJson");
          return;
        }
      } else if (item.kind === "tuple") {
        const parsed = parseSmartInputValue(editDraftValue.value);
        const desc = String(editDraftDesc.value ?? "").trim();
        nextValue = desc ? [parsed, desc] : parsed;
      } else {
        nextValue = parseSmartInputValue(editDraftValue.value);
      }
      if (await runMvuMutation(() => props.editValue({ expectedRevision: currentRevision.value, op: "set", path: item.path, value: nextValue }), "mvuEditSavedToast")) {
        editingPathKey.value = "";
      }
    }

    async function handleSettleModeChange(nextMode) {
      if (controlsLocked.value || nextMode === settleMode.value || typeof props.setMvuSettings !== "function") return;
      if (nextMode === "fork" && !forkSupported.value) return;
      actionBusy.value = true;
      actionError.value = "";
      actionStatus.value = "";
      try {
        const res = await props.setMvuSettings({ expectedRevision: currentRevision.value, settleMode: nextMode });
        treeState.value = {
          ...treeState.value,
          settleMode: res?.mvu?.settleMode || nextMode,
          revision: Number.isInteger(res?.mvu?.revision) ? res.mvu.revision : treeState.value.revision,
        };
        actionStatus.value = t("mvuSettleModeSavedToast");
      } catch (err) {
        const msg = String(err?.message || err || "");
        if (/revision|conflict|stale/i.test(msg)) {
          await loadFullTree();
          actionError.value = t("mvuRevisionConflict");
        } else {
          actionError.value = msg;
        }
      } finally {
        actionBusy.value = false;
      }
    }

    function diffSourceLabel(source) {
      const map = { tool: "mvuSourceTool", fallback: "mvuSourceFallback", fork: "mvuSourceFork", manual: "mvuSourceManual", rollback: "mvuSourceRollback", opening: "mvuSourceOpening" };
      return map[source] ? t(map[source]) : String(source || "");
    }

    return {
      t, expanded, activeTab, searchQuery, treeLoading, treeError, visibleGroups, totalVarCount,
      effectiveLastDiff, effectiveLastAttempt, settleMode, selectedModel, forkSupported, historyCount,
      controlsLocked, canEditTree, canRetryFork, actionBusy, actionError, actionStatus,
      editingPathKey, editDraftValue, editDraftDesc, editDraftMax,
      options, checked, saving, feedback, canSave, setChecked, save, toggleExpanded,
      loadFullTree, startEdit, cancelEdit, commitEdit, diffSourceLabel, handleSettleModeChange,
      toggleBoolean: (item) => !controlsLocked.value && canEditTree.value && runMvuMutation(() => props.editValue({ expectedRevision: currentRevision.value, op: "set", path: item.path, value: !item.value }), "mvuEditSavedToast"),
      deletePath: (path) => !controlsLocked.value && canEditTree.value && runMvuMutation(() => props.editValue({ expectedRevision: currentRevision.value, op: "delete", path }), "mvuEditSavedToast"),
      handleRollback: () => !controlsLocked.value && historyCount.value > 0 && typeof props.rollbackMvu === "function" && runMvuMutation(() => props.rollbackMvu({ expectedRevision: currentRevision.value }), "mvuRollbackDoneToast"),
      handleRetryFork: () => !controlsLocked.value && typeof props.retryMvuFork === "function" && runMvuMutation(() => props.retryMvuFork({ expectedRevision: currentRevision.value }), "mvuForkRetriedToast"),
      testId: (kind, id) => `kt-rp-mvu-${kind}-${encodeURIComponent(id)}`,
    };
  },
  template: `
    <section class="ktrp-card-box ktrp-mvu-panel" data-testid="kt-rp-mvu-section" :aria-busy="saving || actionBusy || treeLoading">
      <div class="ktrp-row-between ktrp-mvu-header">
        <div class="ktrp-inline-actions">
          <strong class="ktrp-box-head">{{ t('mvuTitle') }}</strong>
          <span class="ktrp-chip" data-testid="kt-rp-mvu-var-count">{{ t('mvuVarsCountChip', { count: totalVarCount }) }}</span>
          <span v-if="effectiveLastDiff && effectiveLastDiff.changes && effectiveLastDiff.changes.length" class="ktrp-chip ktrp-chip--accent" data-testid="kt-rp-mvu-diff-summary">
            {{ t('mvuLastDiffSummary', { source: diffSourceLabel(effectiveLastDiff.source), count: effectiveLastDiff.changes.length }) }}
          </span>
        </div>
        <div class="ktrp-inline-actions">
          <ActionButton v-if="rollbackMvu" size="sm" variant="ghost" :disabled="controlsLocked || historyCount <= 0" data-testid="kt-rp-mvu-rollback-btn" @click="handleRollback">
            {{ t('mvuRollbackBtn', { count: historyCount }) }}
          </ActionButton>
          <ActionButton size="sm" variant="ghost" :aria-expanded="String(expanded)" data-testid="kt-rp-mvu-toggle-btn" @click="toggleExpanded">
            {{ expanded ? t('collapseFieldBtn') : t('expandFieldBtn') }}
          </ActionButton>
        </div>
      </div>

      <div v-if="effectiveLastAttempt && effectiveLastAttempt.ok === false" class="ktrp-banner ktrp-banner--error" role="alert" data-testid="kt-rp-mvu-attempt-error">
        <span><strong>{{ t('mvuLastAttemptFailed', { source: diffSourceLabel(effectiveLastAttempt.source) }) }}</strong> {{ effectiveLastAttempt.error }}</span>
        <ActionButton v-if="canRetryFork" size="sm" :disabled="controlsLocked" data-testid="kt-rp-mvu-retry-fork-btn" @click="handleRetryFork">
          {{ t('mvuRetryForkBtn') }}
        </ActionButton>
      </div>

      <template v-if="expanded">
        <div class="ktrp-mvu-toolbar" data-testid="kt-rp-mvu-toolbar">
          <div class="ktrp-mvu-segmented" role="tablist">
            <button type="button" role="tab" class="ktrp-mvu-seg-btn" :class="{ 'is-active': activeTab === 'tree' }" :aria-selected="String(activeTab === 'tree')" data-testid="kt-rp-mvu-tab-tree" @click="activeTab = 'tree'">
              {{ t('mvuTabStatusEditor') }}
            </button>
            <button type="button" role="tab" class="ktrp-mvu-seg-btn" :class="{ 'is-active': activeTab === 'public' }" :aria-selected="String(activeTab === 'public')" data-testid="kt-rp-mvu-tab-public" @click="activeTab = 'public'">
              {{ t('mvuTabPublicPaths') }}
            </button>
          </div>
          <div v-if="setMvuSettings" class="ktrp-mvu-segmented" role="group" :aria-label="t('mvuSettleModeLabel')" data-testid="kt-rp-mvu-settle-mode">
            <button type="button" class="ktrp-mvu-seg-btn" :class="{ 'is-active': settleMode === 'inline' }" :disabled="controlsLocked" data-testid="kt-rp-mvu-mode-inline" @click="handleSettleModeChange('inline')">
              {{ t('mvuSettleInline') }}
            </button>
            <button type="button" class="ktrp-mvu-seg-btn" :class="{ 'is-active': settleMode === 'fork' }" :disabled="controlsLocked || !forkSupported" :title="!forkSupported ? t('mvuForkUnsupportedHint') : t('mvuSettleForkHint')" data-testid="kt-rp-mvu-mode-fork" @click="handleSettleModeChange('fork')">
              {{ t('mvuSettleFork') }}
            </button>
          </div>
          <SettlementModelSelect
            v-if="listSettlementModels && setSettlementModel"
            :settlement-model="selectedModel"
            :list-settlement-models="listSettlementModels"
            :set-settlement-model="setSettlementModel"
            :disabled="disabled || actionBusy"
          />
        </div>

        <p v-if="disabled" class="ktrp-muted" data-testid="kt-rp-mvu-busy-hint">{{ t('mvuBusyHint') }}</p>
        <p v-if="mvu.invalidInitializers > 0" class="ktrp-muted" data-testid="kt-rp-mvu-invalid-initializers">{{ t('mvuInvalidInitializers', { count: mvu.invalidInitializers }) }}</p>
        <p v-if="Number.isInteger(mvu.invalidOpeningUpdates) && mvu.invalidOpeningUpdates > 0" class="ktrp-muted" data-testid="kt-rp-mvu-invalid-opening-updates">{{ t('mvuInvalidOpeningUpdates') }}</p>

        <div v-if="actionError || treeError" class="ktrp-banner ktrp-banner--error" role="alert" data-testid="kt-rp-mvu-action-error">
          <span>{{ actionError || treeError }}</span>
          <ActionButton size="sm" variant="ghost" @click="loadFullTree">{{ t('refresh') }}</ActionButton>
        </div>
        <p v-if="actionStatus" class="ktrp-muted" role="status" data-testid="kt-rp-mvu-action-status">{{ actionStatus }}</p>

        <div v-if="activeTab === 'tree'" class="ktrp-mvu-tree-pane" data-testid="kt-rp-mvu-tree-pane">
          <div v-if="totalVarCount > 6" class="ktrp-mvu-search-row">
            <input v-model="searchQuery" type="search" class="ktrp-input ktrp-mvu-search" :placeholder="t('mvuSearchPlaceholder')" data-testid="kt-rp-mvu-search" />
          </div>
          <p v-if="treeLoading && totalVarCount === 0" class="ktrp-muted" role="status">{{ t('loading') }}</p>
          <div v-else-if="visibleGroups.length" class="ktrp-mvu-group-list">
            <div v-for="group in visibleGroups" :key="group.key" class="ktrp-mvu-group">
              <div v-if="group.label" class="ktrp-mvu-group-head"><span class="ktrp-mvu-group-title">{{ group.label }}</span></div>
              <div class="ktrp-mvu-group-body">
                <div v-for="item in group.items" :key="item.pathKey" class="ktrp-mvu-kv-row">
                  <div class="ktrp-mvu-row-head">
                    <div class="ktrp-mvu-label-wrap">
                      <span class="ktrp-mvu-key">{{ item.label }}</span>
                      <span v-if="item.diffBadge" class="ktrp-mvu-diff-badge" :class="'is-' + item.diffBadge.tone" :title="item.diffBadge.tooltip">{{ item.diffBadge.text }}</span>
                    </div>
                    <div v-if="canEditTree" class="ktrp-inline-actions">
                      <button type="button" class="ktrp-mvu-icon-btn" :disabled="controlsLocked" @click="startEdit(item)">{{ t('mvuEditBtn') }}</button>
                      <button type="button" class="ktrp-mvu-icon-btn is-danger" :disabled="controlsLocked" @click="deletePath(item.path)">{{ t('editorRemoveItem') }}</button>
                    </div>
                  </div>
                  <div v-if="editingPathKey === item.pathKey" class="ktrp-mvu-inline-editor">
                    <template v-if="item.kind === 'meter'">
                      <input v-model="editDraftValue" type="number" class="ktrp-input ktrp-mvu-input-sm" :disabled="controlsLocked" @keyup.enter="commitEdit(item)" />
                      <span>/</span>
                      <input v-model="editDraftMax" type="number" class="ktrp-input ktrp-mvu-input-sm" :disabled="controlsLocked" @keyup.enter="commitEdit(item)" />
                    </template>
                    <template v-else>
                      <input v-model="editDraftValue" type="text" class="ktrp-input ktrp-mvu-input-grow" :placeholder="t('mvuEditValuePlaceholder')" :disabled="controlsLocked" @keyup.enter="commitEdit(item)" />
                      <input v-if="item.kind === 'tuple'" v-model="editDraftDesc" type="text" class="ktrp-input ktrp-mvu-input-grow" :placeholder="t('mvuEditDescPlaceholder')" :disabled="controlsLocked" @keyup.enter="commitEdit(item)" />
                    </template>
                    <ActionButton size="sm" variant="primary" :disabled="controlsLocked" @click="commitEdit(item)">{{ t('mvuEditApplyBtn') }}</ActionButton>
                    <ActionButton size="sm" variant="ghost" :disabled="controlsLocked" @click="cancelEdit">{{ t('editorCancelBtn') }}</ActionButton>
                  </div>
                  <template v-else>
                    <div v-if="item.kind === 'meter'" class="ktrp-mvu-meter-row">
                      <div class="ktrp-mvu-meter-track"><div class="ktrp-mvu-meter-fill" :class="'is-' + item.tone" :style="{ width: item.percent + '%' }" /></div>
                      <span class="ktrp-mvu-meter-num">{{ item.displayValue }}</span>
                    </div>
                    <div v-else class="ktrp-mvu-val-wrap">
                      <button v-if="item.kind === 'boolean'" type="button" class="ktrp-mvu-bool-pill" :class="{ 'is-on': item.value }" :disabled="controlsLocked || !canEditTree" @click="toggleBoolean(item)">
                        {{ item.value ? 'true' : 'false' }}
                      </button>
                      <span v-else class="ktrp-mvu-val">{{ item.displayValue || t('stateFieldEmpty') }}</span>
                      <span v-if="item.description" class="ktrp-mvu-desc">{{ item.description }}</span>
                    </div>
                  </template>
                </div>
              </div>
            </div>
          </div>
          <p v-else class="ktrp-muted" data-testid="kt-rp-mvu-empty">{{ t('mvuNoValues') }}</p>
        </div>

        <div v-else class="ktrp-mvu-public-pane" data-testid="kt-rp-mvu-public-pane">
          <template v-if="options.length">
            <p class="ktrp-muted">{{ t('mvuSelectionHint') }}</p>
            <fieldset class="ktrp-mvu-options" data-testid="kt-rp-mvu-options" :disabled="disabled || saving">
              <legend class="ktrp-box-head">{{ t('mvuOptions') }}</legend>
              <div class="ktrp-mvu-option-list">
                <label v-for="option in options" :key="option.id" class="ktrp-mvu-option">
                  <input type="checkbox" :checked="checked.has(option.id)" :data-testid="testId('option', option.id)" @change="setChecked(option.id, $event.target.checked)" />
                  <span>{{ option.label }}</span>
                </label>
              </div>
            </fieldset>
            <div class="ktrp-row-end">
              <ActionButton size="sm" :disabled="!canSave" data-testid="kt-rp-mvu-save" @click="save">{{ t(saving ? 'mvuSaving' : 'mvuSave') }}</ActionButton>
            </div>
            <p v-if="feedback === 'error'" class="ktrp-error-inline" role="alert" data-testid="kt-rp-mvu-error">{{ t('mvuSaveFailed') }}</p>
            <p v-else-if="feedback === 'saved'" class="ktrp-muted" role="status" data-testid="kt-rp-mvu-saved">{{ t('mvuSaved') }}</p>
          </template>
          <p v-else class="ktrp-muted" data-testid="kt-rp-mvu-no-options">{{ t('mvuNoOptions') }}</p>
        </div>
      </template>
    </section>
  `,
};
