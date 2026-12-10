import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ActionButton, useLocale } from "@kohakuterrarium/ui-sdk";

import { normalizeMemoryTables } from "./helpers.js";
import { resolveRoleplayLocale, useRoleplayText } from "./strings.js";

const AUTO_MEMORY_INTERVAL_PRESETS = Object.freeze([0, 1, 5, 10, 20]);
const PENDING_ARCHIVES_BY_SCOPE = new Map();
const PENDING_ARCHIVE_LISTENERS = new Set();

function normalizeAutoMemoryInterval(rawValue, autoMode) {
  const numeric = Number(rawValue);
  if (Number.isInteger(numeric) && numeric >= 0 && numeric <= 100) return numeric;
  if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
    const rounded = Math.trunc(rawValue);
    if (rounded >= 0 && rounded <= 100) return rounded;
  }
  return autoMode === "fork" ? 1 : 0;
}

export function memoryAttemptReceiptKey(attempt) {
  if (!attempt || typeof attempt !== "object") return "";
  const at = attempt.at === undefined || attempt.at === null ? "" : String(attempt.at);
  return JSON.stringify([at, Boolean(attempt.ok), typeof attempt.source === "string" ? attempt.source : ""]);
}

function normalizeUtcIsoForOrder(rawAt) {
  const text = rawAt === undefined || rawAt === null ? "" : String(rawAt).trim();
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|\+00:00)$/.exec(text);
  if (!m) return text;
  return `${m[1]}.${(m[2] || "").padEnd(6, "0").slice(0, 9)}`;
}

export function compareIsoTimestamps(atA, atB) {
  const a = normalizeUtcIsoForOrder(atA);
  const b = normalizeUtcIsoForOrder(atB);
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  return a > b ? 1 : -1;
}

export function parseArchiveKeysText(rawText) {
  const seen = new Set();
  const out = [];
  for (const part of String(rawText || "").split(/[,;\n，、；]+/)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function buildArchiveDraftFromRow(table, row) {
  const cols = Array.isArray(table?.columns) ? table.columns : [];
  const cells = row && row.cells && typeof row.cells === "object" ? row.cells : {};
  let entryName = "";
  const keyCandidates = [];
  const contentLines = [];
  for (const col of cols) {
    const val = typeof cells[col.id] === "string" ? cells[col.id].trim() : "";
    if (!val) continue;
    if (!entryName) {
      entryName = val.slice(0, 60);
      for (const seg of val.split(/[,;/|、，；\n]+/)) {
        const token = seg.trim();
        if (token && token.length <= 40 && !keyCandidates.includes(token)) keyCandidates.push(token);
      }
    } else if (keyCandidates.length < 3 && val.length <= 28) {
      keyCandidates.push(val);
    }
    contentLines.push(`${col.label || col.id}: ${val}`);
  }
  if (!entryName) entryName = table?.name ? `${table.name} - ${row?.id || "entry"}` : String(row?.id || "entry");
  const tableHeader = table?.name ? `[${table.name}]\n` : "";
  return {
    entryName,
    keysText: keyCandidates.join(", "),
    content: contentLines.length ? `${tableHeader}${contentLines.join("\n")}` : entryName,
    constant: false,
    target: "session_snapshot",
    worldbookId: "",
    newWorldbookName: "",
    bindToSession: false,
    postAction: "mark_archived",
  };
}

export function buildArchivePayload(draft, meta) {
  const entryName = String(draft?.entryName || "").trim();
  const content = String(draft?.content || "").trim();
  const keys = parseArchiveKeysText(draft?.keysText);
  const constant = Boolean(draft?.constant);
  const target = draft?.target === "library_append" || draft?.target === "library_new" ? draft.target : "session_snapshot";
  if (!entryName) return { errorKey: "memArchiveErrEntryName" };
  if (!content) return { errorKey: "memArchiveErrContent" };
  if (!constant && keys.length === 0) return { errorKey: "memArchiveErrKeys" };

  const worldbookId = target === "library_append" ? String(draft?.worldbookId || "").trim() : "";
  const newWorldbookName = target === "library_new" ? String(draft?.newWorldbookName || "").trim() : "";
  if (target === "library_append" && !worldbookId) return { errorKey: "memArchiveErrSelectWorldbook" };
  if (target === "library_new" && !newWorldbookName) return { errorKey: "memArchiveErrNewWorldbookName" };

  const postAction = draft?.postAction || "mark_archived";
  const payload = {
    expectedRevision: meta.expectedRevision,
    requestId: meta.requestId,
    tableId: meta.tableId,
    rowId: meta.rowId,
    entryName,
    keys,
    content,
    constant,
    target,
    markArchived: postAction === "mark_archived",
    removeRow: postAction === "remove_row",
    bindToSession: target !== "session_snapshot" && Boolean(draft?.bindToSession),
  };
  if (target === "library_append") payload.worldbookId = worldbookId;
  if (target === "library_new") payload.newWorldbookName = newWorldbookName;
  return { payload };
}

export function getPendingArchiveForScope(scopeKey) {
  return PENDING_ARCHIVES_BY_SCOPE.get(String(scopeKey || "")) || null;
}

export function clearPendingArchiveForScope(scopeKey) {
  const key = String(scopeKey || "");
  PENDING_ARCHIVES_BY_SCOPE.delete(key);
  for (const listener of PENDING_ARCHIVE_LISTENERS) listener(key, null);
}

export function isDefinitePreWriteRejection(err) {
  if (!err || typeof err !== "object") return false;
  const status = Number.isInteger(err.status) ? err.status : Number.isInteger(err.statusCode) ? err.statusCode : null;
  if (status !== null && status >= 400 && status < 500 && status !== 408) return true;
  const code = String(err.code || err.errorCode || "").toLowerCase();
  return code === "invalid_argument" || code === "validation_error" || code === "not_found" || code === "owner_argument_error" || code === "worldbook_not_found";
}

function isRevisionConflictError(err) {
  return /revision|conflict|stale/i.test(String(err?.message || err || ""));
}

/**
 * Compact structured Memory Tables & Memory Books archive panel for RoleplayDockPanel.
 */
export const MemoryTablesPanel = {
  name: "RoleplayMemoryTablesPanel",
  components: { ActionButton },
  props: {
    scopeKey: { type: String, default: "" },
    summary: { type: Object, default: null },
    catalogWorldbooks: { type: Array, default: () => [] },
    fetchTables: { type: Function, required: true },
    initDefaultTables: { type: Function, required: true },
    saveTableSchema: { type: Function, default: null },
    mutateRows: { type: Function, required: true },
    setSettings: { type: Function, required: true },
    retryFork: { type: Function, required: true },
    archiveRow: { type: Function, required: true },
    onLibraryMutated: { type: Function, default: null },
    disabled: { type: Boolean, default: false },
    runtimeActive: { type: Boolean, default: true },
  },
  setup(props) {
    const t = useRoleplayText();
    let localeRef = ref("en");
    try {
      localeRef = useLocale();
    } catch (_err) {
      localeRef = ref("en");
    }

    const expanded = ref(false);
    const loading = ref(false);
    const loadError = ref("");
    const actionBusy = ref(false);
    const actionError = ref("");
    const actionStatus = ref("");
    const actionWarning = ref("");

    const fullTables = ref([]);
    const fullRevision = ref(null);
    const fullAutoMode = ref(null);
    const fullAutoMemoryInterval = ref(null);
    const fullForkSupported = ref(null);
    const fullAttempt = ref(null);
    const customIntervalDraft = ref("0");
    let loadSeq = 0;
    let activeLoadCount = 0;
    let scopeGen = 0;

    const selectedTableId = ref("");
    const showArchived = ref(false);

    const addingRow = ref(false);
    const addDraftMeta = ref({ scopeKey: "", tableId: "", baseRevision: null, colIds: [] });
    const newRowCells = ref({});

    const editingRowId = ref("");
    const editDraftMeta = ref({ scopeKey: "", tableId: "", baseRevision: null, colIds: [] });
    const editRowCells = ref({});

    const archiveTargetRow = ref(null);
    const archiveDraft = ref(null);
    const archiveError = ref("");
    const archiveRequestId = ref("");
    const archiveExpectedRevision = ref(null);
    const archiveFrozenPayload = ref(null);
    const archiveInFlight = ref(false);
    const archiveCanReplaySameId = ref(false);
    const archivePartialTerminal = ref(false);
    const isUnmounted = ref(false);
    let archiveIdSeq = 0;
    let pendingListener = null;

    function writeScopePendingArchive(scopeKeyStr, entry) {
      const key = String(scopeKeyStr || "");
      if (!entry) PENDING_ARCHIVES_BY_SCOPE.delete(key);
      else PENDING_ARCHIVES_BY_SCOPE.set(key, entry);
      for (const listener of PENDING_ARCHIVE_LISTENERS) listener(key, entry || null);
    }

    function applyPendingEntry(entry) {
      archiveTargetRow.value = { ...entry.targetRow };
      archiveDraft.value = { ...entry.draft };
      archiveRequestId.value = entry.requestId;
      archiveExpectedRevision.value = entry.expectedRevision;
      archiveFrozenPayload.value = entry.frozenPayload;
      archiveInFlight.value = Boolean(entry.inFlight);
      archiveCanReplaySameId.value = Boolean(entry.canReplay);
      archivePartialTerminal.value = Boolean(entry.partialTerminal);
      archiveError.value = entry.error || "";
      actionWarning.value = entry.warning || "";
    }

    function restorePendingArchiveForCurrentScope() {
      const curScope = String(props.scopeKey || "");
      const pending = PENDING_ARCHIVES_BY_SCOPE.get(curScope) || null;
      if (!pending || pending.scopeKey !== curScope) return false;
      applyPendingEntry(pending);
      return true;
    }

    pendingListener = (changedScope, entry) => {
      if (isUnmounted.value || changedScope !== String(props.scopeKey || "")) return;
      if (!entry) {
        if (archiveFrozenPayload.value && !archivePartialTerminal.value) forceClearArchiveForm();
        return;
      }
      applyPendingEntry(entry);
    };
    PENDING_ARCHIVE_LISTENERS.add(pendingListener);

    const currentRevision = computed(() => (Number.isInteger(fullRevision.value) ? fullRevision.value : Number.isInteger(props.summary?.revision) ? props.summary.revision : 0));
    const autoMode = computed(() => ((fullAutoMode.value || props.summary?.autoMode) === "fork" ? "fork" : "inline"));
    const autoMemoryInterval = computed(() => normalizeAutoMemoryInterval(fullAutoMemoryInterval.value !== null ? fullAutoMemoryInterval.value : props.summary?.autoMemoryInterval, autoMode.value));
    const forkSupported = computed(() => (typeof fullForkSupported.value === "boolean" ? fullForkSupported.value : Boolean(props.summary?.forkSupported)));
    const effectiveLastAttempt = computed(() => {
      const full = fullAttempt.value;
      const broadcast = props.summary?.lastAttempt || null;
      if (!full || !broadcast) return full || broadcast;
      if (memoryAttemptReceiptKey(full) === memoryAttemptReceiptKey(broadcast)) return full;
      const propRev = Number.isInteger(props.summary?.revision) ? props.summary.revision : -1;
      const fullRev = Number.isInteger(fullRevision.value) ? fullRevision.value : -1;
      if (fullRev !== propRev) return fullRev > propRev ? full : broadcast;
      return compareIsoTimestamps(full.at, broadcast.at) > 0 ? full : broadcast;
    });
    const canRetryFork = computed(() => autoMode.value === "fork" && effectiveLastAttempt.value?.ok === false && effectiveLastAttempt.value?.source === "fork");
    const headerTableCount = computed(() => (fullTables.value.length > 0 || fullRevision.value !== null ? fullTables.value.length : Number.isInteger(props.summary?.tableCount) ? props.summary.tableCount : 0));
    const headerActiveRows = computed(() => {
      if (fullRevision.value === null) return Number.isInteger(props.summary?.activeRows) ? props.summary.activeRows : 0;
      let count = 0;
      for (const tbl of fullTables.value) {
        if (!tbl.enabled) continue;
        for (const r of tbl.rows || []) if (!r.archived) count += 1;
      }
      return count;
    });
    const activeTable = computed(() => (fullTables.value.length ? fullTables.value.find((tbl) => tbl.id === selectedTableId.value) || fullTables.value[0] : null));
    const visibleRows = computed(() => {
      const rows = activeTable.value?.rows;
      if (!Array.isArray(rows)) return [];
      return showArchived.value ? rows : rows.filter((r) => !r.archived);
    });
    const archivedCountInActiveTable = computed(() => (Array.isArray(activeTable.value?.rows) ? activeTable.value.rows.filter((r) => Boolean(r.archived)).length : 0));
    const controlsLocked = computed(() => Boolean(props.disabled || actionBusy.value || !props.runtimeActive));
    const archiveLocked = computed(() => Boolean(archiveInFlight.value || archiveCanReplaySameId.value || archivePartialTerminal.value || archiveFrozenPayload.value));
    const archiveCancelDisabled = computed(() => Boolean(controlsLocked.value || archiveInFlight.value || archiveCanReplaySameId.value));
    const archiveInputsLocked = computed(() => Boolean(controlsLocked.value || archiveCanReplaySameId.value || archivePartialTerminal.value));

    function resetRowDrafts() {
      addingRow.value = false;
      addDraftMeta.value = { scopeKey: "", tableId: "", baseRevision: null, colIds: [] };
      newRowCells.value = {};
      editingRowId.value = "";
      editDraftMeta.value = { scopeKey: "", tableId: "", baseRevision: null, colIds: [] };
      editRowCells.value = {};
    }

    function forceClearArchiveForm() {
      archiveTargetRow.value = null;
      archiveDraft.value = null;
      archiveError.value = "";
      archiveRequestId.value = "";
      archiveExpectedRevision.value = null;
      archiveFrozenPayload.value = null;
      archiveInFlight.value = false;
      archiveCanReplaySameId.value = false;
      archivePartialTerminal.value = false;
    }

    function selectTable(tableId) {
      if (!tableId || selectedTableId.value === tableId) return;
      selectedTableId.value = tableId;
      resetRowDrafts();
      if (archiveTargetRow.value && archiveTargetRow.value.tableId !== tableId && !archiveLocked.value) forceClearArchiveForm();
    }

    function knownHighestRevision() {
      const fullRev = Number.isInteger(fullRevision.value) ? fullRevision.value : null;
      const sumRev = Number.isInteger(props.summary?.revision) ? props.summary.revision : null;
      if (fullRev === null) return sumRev;
      if (sumRev === null) return fullRev;
      return Math.max(fullRev, sumRev);
    }

    function applyFullPayload(payload) {
      if (!payload || typeof payload !== "object") return false;
      const incomingRev = Number.isInteger(payload.revision) ? payload.revision : null;
      const floorRev = knownHighestRevision();
      if (floorRev !== null && incomingRev !== null) {
        if (incomingRev < floorRev) return false;
        if (incomingRev === floorRev) {
          const curFullRev = Number.isInteger(fullRevision.value) ? fullRevision.value : -1;
          const refAttempt = curFullRev === floorRev && fullAttempt.value ? fullAttempt.value : Number.isInteger(props.summary?.revision) && props.summary.revision === floorRev ? props.summary?.lastAttempt || null : null;
          if (refAttempt && payload.lastAttempt && compareIsoTimestamps(payload.lastAttempt.at, refAttempt.at) < 0) return false;
        }
      }
      if (Array.isArray(payload.tables)) fullTables.value = payload.tables;
      if (incomingRev !== null) fullRevision.value = incomingRev;
      if (payload.autoMode === "inline" || payload.autoMode === "fork") fullAutoMode.value = payload.autoMode;
      const normalizedMem = normalizeMemoryTables(payload);
      if (normalizedMem && (payload.autoMemoryInterval !== undefined || payload.autoMode === "fork")) fullAutoMemoryInterval.value = normalizedMem.autoMemoryInterval;
      if (typeof payload.forkSupported === "boolean") fullForkSupported.value = payload.forkSupported;
      if (payload.lastAttempt !== undefined) fullAttempt.value = payload.lastAttempt;
      selectedTableId.value = fullTables.value.length > 0 ? (fullTables.value.some((tbl) => tbl.id === selectedTableId.value) ? selectedTableId.value : fullTables.value[0].id) : "";
      return true;
    }

    async function loadTables() {
      if (typeof props.fetchTables !== "function") return;
      const scopeSnap = String(props.scopeKey || "");
      const genSnap = scopeGen;
      const seq = ++loadSeq;
      activeLoadCount += 1;
      loading.value = true;
      loadError.value = "";
      try {
        const res = await props.fetchTables();
        if (seq === loadSeq && genSnap === scopeGen && String(props.scopeKey || "") === scopeSnap) applyFullPayload(res);
      } catch (err) {
        if (seq === loadSeq && genSnap === scopeGen && String(props.scopeKey || "") === scopeSnap) loadError.value = err?.message || String(err);
      } finally {
        activeLoadCount = Math.max(0, activeLoadCount - 1);
        loading.value = activeLoadCount > 0;
      }
    }

    watch(
      () => String(props.scopeKey || ""),
      (nextScope, prevScope) => {
        if (nextScope === prevScope) return;
        scopeGen += 1;
        loadSeq += 1;
        resetRowDrafts();
        forceClearArchiveForm();
        fullTables.value = [];
        fullRevision.value = null;
        fullAutoMode.value = null;
        fullAutoMemoryInterval.value = null;
        fullForkSupported.value = null;
        fullAttempt.value = null;
        selectedTableId.value = "";
        actionError.value = "";
        actionStatus.value = "";
        actionWarning.value = "";
        loadError.value = "";
        restorePendingArchiveForCurrentScope();
        if (expanded.value) void loadTables();
      },
    );

    restorePendingArchiveForCurrentScope();

    function toggleExpanded() {
      expanded.value = !expanded.value;
      const needsSync = fullRevision.value === null || (Number.isInteger(props.summary?.revision) && props.summary.revision !== fullRevision.value) || memoryAttemptReceiptKey(props.summary?.lastAttempt) !== memoryAttemptReceiptKey(fullAttempt.value);
      if (expanded.value && needsSync) void loadTables();
    }

    onMounted(() => {
      if (restorePendingArchiveForCurrentScope()) expanded.value = true;
    });

    onBeforeUnmount(() => {
      isUnmounted.value = true;
      if (pendingListener) PENDING_ARCHIVE_LISTENERS.delete(pendingListener);
    });

    watch(
      () => [props.summary?.revision, props.summary?.autoMode, props.summary?.autoMemoryInterval, props.summary?.forkSupported],
      ([nextRev, nextMode, nextInterval, nextFork], [prevRev]) => {
        if (nextMode === "inline" || nextMode === "fork") fullAutoMode.value = nextMode;
        if (nextInterval !== undefined && nextInterval !== null) {
          fullAutoMemoryInterval.value = normalizeAutoMemoryInterval(nextInterval, nextMode === "inline" || nextMode === "fork" ? nextMode : autoMode.value);
        }
        if (typeof nextFork === "boolean") fullForkSupported.value = nextFork;
        if (expanded.value && nextRev !== prevRev && Number.isInteger(nextRev) && nextRev !== fullRevision.value) void loadTables();
      },
    );

    watch(autoMemoryInterval, (val) => { customIntervalDraft.value = String(val); }, { immediate: true });

    watch(
      () => memoryAttemptReceiptKey(props.summary?.lastAttempt),
      (nextKey, prevKey) => {
        if (nextKey === prevKey) return;
        if (!nextKey) {
          fullAttempt.value = null;
          return;
        }
        if (expanded.value && nextKey !== memoryAttemptReceiptKey(fullAttempt.value)) void loadTables();
      },
    );

    watch(
      () => props.runtimeActive,
      (isActive) => {
        if (isActive) return;
        resetRowDrafts();
        if (archiveTargetRow.value && !archiveLocked.value) forceClearArchiveForm();
      },
    );

    async function runMutation(fn, successKey) {
      const scopeSnap = String(props.scopeKey || "");
      const genSnap = scopeGen;
      actionBusy.value = true;
      actionError.value = "";
      actionStatus.value = "";
      actionWarning.value = "";
      try {
        const res = await fn();
        if (genSnap !== scopeGen || String(props.scopeKey || "") !== scopeSnap) return false;
        if (res && res.memoryTables && typeof res.memoryTables === "object") {
          if (applyFullPayload(res.memoryTables)) loadSeq += 1;
        } else if (res && res.memoryTables !== null) {
          await loadTables();
        }
        if (successKey) actionStatus.value = t(successKey);
        return true;
      } catch (err) {
        if (genSnap !== scopeGen || String(props.scopeKey || "") !== scopeSnap) return false;
        if (isRevisionConflictError(err)) {
          await loadTables();
          actionError.value = t("memRevisionConflict");
        } else {
          actionError.value = err?.message || String(err);
        }
        return false;
      } finally {
        actionBusy.value = false;
      }
    }

    async function handleInitDefaults() {
      if (controlsLocked.value) return;
      await runMutation(() => props.initDefaultTables({ expectedRevision: currentRevision.value, locale: resolveRoleplayLocale(localeRef.value) }), "memInitDoneToast");
    }

    async function handleAutoModeChange(nextMode) {
      if (controlsLocked.value || nextMode === autoMode.value || (nextMode === "fork" && !forkSupported.value)) return;
      await runMutation(() => props.setSettings({ expectedRevision: currentRevision.value, autoMode: nextMode }), "memSettingsSavedToast");
    }

    async function handleAutoMemoryIntervalChange(rawInterval) {
      if (controlsLocked.value) return;
      const clamped = normalizeAutoMemoryInterval(rawInterval, "inline");
      customIntervalDraft.value = String(clamped);
      if (clamped === autoMemoryInterval.value) return;
      await runMutation(() => props.setSettings({ expectedRevision: currentRevision.value, autoMemoryInterval: clamped }), "memSettingsSavedToast");
    }

    async function handleRetryFork() {
      if (controlsLocked.value) return;
      await runMutation(() => props.retryFork({ expectedRevision: currentRevision.value }), "memForkRetriedToast");
    }

    async function toggleActiveTableEnabled(ev) {
      const tbl = activeTable.value;
      if (!tbl || controlsLocked.value || typeof props.saveTableSchema !== "function") return;
      await runMutation(() => props.saveTableSchema({ expectedRevision: currentRevision.value, op: "update_table", tableId: tbl.id, enabled: Boolean(ev?.target?.checked) }), "memTableUpdatedToast");
    }

    function openAddRowForm() {
      const tbl = activeTable.value;
      if (!tbl || controlsLocked.value) return;
      const cells = {};
      const colIds = [];
      for (const col of tbl.columns || []) {
        cells[col.id] = "";
        colIds.push(col.id);
      }
      addDraftMeta.value = { scopeKey: String(props.scopeKey || ""), tableId: tbl.id, baseRevision: currentRevision.value, colIds };
      newRowCells.value = cells;
      addingRow.value = true;
      actionError.value = "";
    }

    async function commitAddRow() {
      if (!addingRow.value || controlsLocked.value) return;
      const meta = addDraftMeta.value;
      if (meta.scopeKey !== String(props.scopeKey || "") || !meta.tableId) {
        addingRow.value = false;
        actionError.value = t("memRevisionConflict");
        return;
      }
      const cells = {};
      let hasAny = false;
      for (const colId of meta.colIds) {
        const val = String(newRowCells.value[colId] ?? "");
        if (val.trim()) hasAny = true;
        cells[colId] = val;
      }
      if (!hasAny) {
        actionError.value = t("memRowEmptyError");
        return;
      }
      const expectedRev = Number.isInteger(meta.baseRevision) ? meta.baseRevision : currentRevision.value;
      if (await runMutation(() => props.mutateRows({ expectedRevision: expectedRev, ops: [{ op: "add_row", tableId: meta.tableId, cells }] }), "memRowAddedToast")) {
        addingRow.value = false;
      }
    }

    function startEditRow(row) {
      const tbl = activeTable.value;
      if (!tbl || !row || controlsLocked.value) return;
      const cells = {};
      const colIds = [];
      for (const col of tbl.columns || []) {
        cells[col.id] = typeof row.cells?.[col.id] === "string" ? row.cells[col.id] : "";
        colIds.push(col.id);
      }
      editDraftMeta.value = { scopeKey: String(props.scopeKey || ""), tableId: tbl.id, baseRevision: currentRevision.value, colIds };
      editRowCells.value = cells;
      editingRowId.value = row.id;
      actionError.value = "";
    }

    function cancelEditRow() {
      editingRowId.value = "";
      editDraftMeta.value = { scopeKey: "", tableId: "", baseRevision: null, colIds: [] };
    }

    async function commitEditRow(row) {
      if (!editingRowId.value || controlsLocked.value) return;
      const meta = editDraftMeta.value;
      const targetRowId = editingRowId.value;
      if (meta.scopeKey !== String(props.scopeKey || "") || !meta.tableId || (row && row.id && row.id !== targetRowId)) {
        cancelEditRow();
        actionError.value = t("memRevisionConflict");
        return;
      }
      const cells = {};
      for (const colId of meta.colIds) cells[colId] = String(editRowCells.value[colId] ?? "");
      const expectedRev = Number.isInteger(meta.baseRevision) ? meta.baseRevision : currentRevision.value;
      if (await runMutation(() => props.mutateRows({ expectedRevision: expectedRev, ops: [{ op: "update_row", tableId: meta.tableId, rowId: targetRowId, cells }] }), "memRowUpdatedToast")) {
        cancelEditRow();
      }
    }

    async function toggleRowArchived(row) {
      const tbl = activeTable.value;
      if (!tbl || !row || controlsLocked.value) return;
      await runMutation(() => props.mutateRows({ expectedRevision: currentRevision.value, ops: [{ op: "update_row", tableId: tbl.id, rowId: row.id, archived: !row.archived }] }), "memRowUpdatedToast");
    }

    async function handleDeleteRow(row) {
      const tbl = activeTable.value;
      if (!tbl || !row || controlsLocked.value) return;
      if (await runMutation(() => props.mutateRows({ expectedRevision: currentRevision.value, ops: [{ op: "delete_row", tableId: tbl.id, rowId: row.id }] }), "memRowDeletedToast")) {
        if (editingRowId.value === row.id) cancelEditRow();
        if (archiveTargetRow.value?.rowId === row.id) closeArchiveForm();
      }
    }

    function openArchiveForm(row) {
      const tbl = activeTable.value;
      if (!tbl || !row || restorePendingArchiveForCurrentScope() || controlsLocked.value) return;
      const baseRev = currentRevision.value;
      archiveTargetRow.value = { scopeKey: String(props.scopeKey || ""), tableId: tbl.id, rowId: row.id, baseRevision: baseRev };
      const draft = buildArchiveDraftFromRow(tbl, row);
      if (props.catalogWorldbooks.length > 0) draft.worldbookId = props.catalogWorldbooks[0].id || "";
      archiveDraft.value = draft;
      archiveRequestId.value = `arch-${Date.now()}-${++archiveIdSeq}`;
      archiveExpectedRevision.value = baseRev;
      archiveFrozenPayload.value = null;
      archiveInFlight.value = false;
      archiveCanReplaySameId.value = false;
      archivePartialTerminal.value = false;
      archiveError.value = "";
      actionWarning.value = "";
    }

    function closeArchiveForm() {
      if (controlsLocked.value || archiveInFlight.value || archiveCanReplaySameId.value) return;
      writeScopePendingArchive(props.scopeKey, null);
      forceClearArchiveForm();
    }

    async function refreshAndCloseArchiveForm() {
      if (archiveInFlight.value) return;
      writeScopePendingArchive(props.scopeKey, null);
      forceClearArchiveForm();
      await loadTables();
    }

    async function discardPendingArchiveAndRefresh() {
      if (archiveInFlight.value || controlsLocked.value) return;
      writeScopePendingArchive(props.scopeKey, null);
      forceClearArchiveForm();
      if (typeof props.onLibraryMutated === "function") void props.onLibraryMutated();
      await loadTables();
    }

    function snapshotPendingArchive(opts) {
      if (!archiveTargetRow.value || !archiveDraft.value || !archiveFrozenPayload.value) return;
      writeScopePendingArchive(archiveTargetRow.value.scopeKey, {
        scopeKey: archiveTargetRow.value.scopeKey,
        targetRow: { ...archiveTargetRow.value },
        draft: { ...archiveDraft.value },
        requestId: archiveRequestId.value,
        expectedRevision: archiveExpectedRevision.value,
        frozenPayload: archiveFrozenPayload.value,
        inFlight: Boolean(opts.inFlight),
        canReplay: Boolean(opts.canReplay),
        partialTerminal: Boolean(opts.partialTerminal),
        error: opts.error || "",
        warning: opts.warning || "",
      });
    }

    function isPartialResponseReplayable(res) {
      if (typeof res.replayable === "boolean") return res.replayable;
      return res.libraryWritten === true && res.sessionUpdated === false && res.alreadyArchived !== true && res.state === null && res.memoryTables === null;
    }

    async function submitArchive() {
      if (controlsLocked.value || !archiveTargetRow.value || !archiveDraft.value || archivePartialTerminal.value || archiveInFlight.value) return;
      const scopeSnap = String(props.scopeKey || "");
      const genSnap = scopeGen;
      if (archiveTargetRow.value.scopeKey !== scopeSnap) {
        forceClearArchiveForm();
        actionError.value = t("memRevisionConflict");
        return;
      }
      let payloadToSend = archiveFrozenPayload.value;
      if (!payloadToSend) {
        const expectedRev = Number.isInteger(archiveExpectedRevision.value) ? archiveExpectedRevision.value : currentRevision.value;
        const reqId = archiveRequestId.value || `arch-${Date.now()}-${++archiveIdSeq}`;
        archiveRequestId.value = reqId;
        archiveExpectedRevision.value = expectedRev;
        const built = buildArchivePayload(archiveDraft.value, { expectedRevision: expectedRev, requestId: reqId, tableId: archiveTargetRow.value.tableId, rowId: archiveTargetRow.value.rowId });
        if (built.errorKey) {
          archiveError.value = t(built.errorKey);
          return;
        }
        payloadToSend = JSON.parse(JSON.stringify(built.payload));
        archiveFrozenPayload.value = payloadToSend;
      }
      archiveError.value = "";
      actionError.value = "";
      actionStatus.value = "";
      actionWarning.value = "";
      archiveInFlight.value = true;
      actionBusy.value = true;
      snapshotPendingArchive({ inFlight: true, canReplay: true, partialTerminal: false, error: "", warning: "" });
      try {
        const res = await props.archiveRow(payloadToSend);
        if (isUnmounted.value || genSnap !== scopeGen || String(props.scopeKey || "") !== scopeSnap) {
          const stored = PENDING_ARCHIVES_BY_SCOPE.get(scopeSnap) || null;
          if (stored && stored.requestId === payloadToSend.requestId) {
            if (res && typeof res === "object" && !(res.libraryWritten && res.sessionUpdated === false && isPartialResponseReplayable(res))) writeScopePendingArchive(scopeSnap, null);
            else writeScopePendingArchive(scopeSnap, { ...stored, inFlight: false, canReplay: true, warning: (res && typeof res === "object" && res.warning) || t("memArchiveUncertainWarning") });
          }
          return;
        }
        if (!res || typeof res !== "object") {
          archiveCanReplaySameId.value = true;
          archivePartialTerminal.value = false;
          actionWarning.value = t("memArchiveUncertainWarning");
          snapshotPendingArchive({ inFlight: false, canReplay: true, partialTerminal: false, error: "", warning: actionWarning.value });
          return;
        }
        if (res.memoryTables && typeof res.memoryTables === "object" && applyFullPayload(res.memoryTables)) loadSeq += 1;
        if ((payloadToSend.target === "library_new" || payloadToSend.target === "library_append") && res.libraryWritten && typeof props.onLibraryMutated === "function") void props.onLibraryMutated();
        if (res.libraryWritten && res.sessionUpdated === false) {
          archiveInFlight.value = false;
          if (isPartialResponseReplayable(res)) {
            archiveCanReplaySameId.value = true;
            archivePartialTerminal.value = false;
            actionWarning.value = res.warning || t("memArchiveUncertainWarning");
            snapshotPendingArchive({ inFlight: false, canReplay: true, partialTerminal: false, error: "", warning: actionWarning.value });
          } else {
            archiveCanReplaySameId.value = false;
            archivePartialTerminal.value = true;
            writeScopePendingArchive(scopeSnap, null);
            actionWarning.value = res.warning || t("memArchivePartialWarning");
          }
          return;
        }
        if (res.warning) actionWarning.value = res.warning;
        actionStatus.value = res.alreadyArchived ? t("memArchiveAlreadyToast", { name: res.worldbookRef?.name || "" }) : t("memArchiveSuccessToast", { name: res.worldbookRef?.name || "" });
        writeScopePendingArchive(scopeSnap, null);
        forceClearArchiveForm();
      } catch (err) {
        const definitePreWrite = isRevisionConflictError(err) || isDefinitePreWriteRejection(err);
        if (isUnmounted.value || genSnap !== scopeGen || String(props.scopeKey || "") !== scopeSnap) {
          const stored = PENDING_ARCHIVES_BY_SCOPE.get(scopeSnap) || null;
          if (stored && stored.requestId === payloadToSend.requestId) {
            if (definitePreWrite) writeScopePendingArchive(scopeSnap, null);
            else writeScopePendingArchive(scopeSnap, { ...stored, inFlight: false, canReplay: true, error: err?.message || String(err) });
          }
          return;
        }
        if (definitePreWrite) {
          archiveFrozenPayload.value = null;
          archiveCanReplaySameId.value = false;
          archivePartialTerminal.value = false;
          writeScopePendingArchive(scopeSnap, null);
          if (isRevisionConflictError(err)) {
            await loadTables();
            archiveError.value = t("memRevisionConflict");
          } else {
            if (typeof props.onLibraryMutated === "function") void props.onLibraryMutated();
            archiveError.value = err?.message || String(err);
          }
        } else {
          archiveInFlight.value = false;
          archiveCanReplaySameId.value = true;
          archivePartialTerminal.value = false;
          archiveError.value = err?.message || String(err);
          snapshotPendingArchive({ inFlight: false, canReplay: true, partialTerminal: false, error: archiveError.value, warning: "" });
        }
      } finally {
        archiveInFlight.value = false;
        actionBusy.value = false;
      }
    }

    function rowPrimaryTitle(tbl, row) {
      const cols = Array.isArray(tbl?.columns) ? tbl.columns : [];
      if (!cols.length) return row.id;
      const firstVal = row.cells?.[cols[0].id];
      return typeof firstVal === "string" && firstVal.trim() ? firstVal.trim() : t("stateFieldEmpty");
    }

    return {
      t, expanded, loading, loadError, actionBusy, actionError, actionStatus, actionWarning,
      fullTables, activeTable, visibleRows, archivedCountInActiveTable, autoMode, autoMemoryInterval,
      autoIntervalPresets: AUTO_MEMORY_INTERVAL_PRESETS, customIntervalDraft, forkSupported,
      effectiveLastAttempt, canRetryFork, headerTableCount, headerActiveRows, controlsLocked,
      showArchived, addingRow, newRowCells, editingRowId, editRowCells, archiveTargetRow,
      archiveDraft, archiveError, archiveInFlight, archiveCanReplaySameId, archivePartialTerminal,
      archiveCancelDisabled, archiveInputsLocked, selectTable, loadTables, toggleExpanded,
      handleInitDefaults, handleAutoModeChange, handleAutoMemoryIntervalChange, handleRetryFork,
      toggleActiveTableEnabled, openAddRowForm, commitAddRow, startEditRow, cancelEditRow,
      commitEditRow, toggleRowArchived, handleDeleteRow, openArchiveForm, closeArchiveForm,
      refreshAndCloseArchiveForm, discardPendingArchiveAndRefresh, submitArchive, rowPrimaryTitle,
      rowSecondaryCols: (tbl) => (Array.isArray(tbl?.columns) ? tbl.columns.slice(1) : []),
    };
  },
  template: `
    <section class="ktrp-card-box ktrp-mem-panel" :aria-busy="loading || actionBusy" data-testid="kt-rp-memory-tables-panel">
      <div class="ktrp-row-between ktrp-mem-head">
        <div class="ktrp-inline-actions ktrp-mem-head-summary">
          <strong class="ktrp-box-head">{{ t('memTablesTitle') }}</strong>
          <span class="ktrp-chip" data-testid="kt-rp-mem-table-count">{{ t('memTablesCountChip', { count: headerTableCount }) }}</span>
          <span class="ktrp-chip ktrp-chip--accent" data-testid="kt-rp-mem-active-rows">{{ t('memActiveRowsChip', { count: headerActiveRows }) }}</span>
        </div>
        <ActionButton size="sm" variant="ghost" :aria-expanded="String(expanded)" data-testid="kt-rp-mem-toggle-btn" @click="toggleExpanded">
          {{ expanded ? t('collapseFieldBtn') : t('expandFieldBtn') }}
        </ActionButton>
      </div>

      <div v-if="expanded" class="ktrp-mem-body" data-testid="kt-rp-mem-body">
        <div class="ktrp-mvu-toolbar">
          <div class="ktrp-mvu-segmented" role="group" :aria-label="t('memAutoModeLabel')">
            <button type="button" class="ktrp-mvu-seg-btn" :class="{ 'is-active': autoMode === 'inline' }" :disabled="controlsLocked" data-testid="kt-rp-mem-mode-inline" @click="handleAutoModeChange('inline')">
              {{ t('mvuSettleInline') }}
            </button>
            <button type="button" class="ktrp-mvu-seg-btn" :class="{ 'is-active': autoMode === 'fork' }" :disabled="controlsLocked || !forkSupported" :title="!forkSupported ? t('mvuForkUnsupportedHint') : t('memAutoForkHint')" data-testid="kt-rp-mem-mode-fork" @click="handleAutoModeChange('fork')">
              {{ t('memAutoFork') }}
            </button>
          </div>
        </div>

        <div v-if="autoMode === 'fork'" class="ktrp-sub-card ktrp-mem-interval-bar" data-testid="kt-rp-mem-interval-bar">
          <div class="ktrp-row-between">
            <span class="ktrp-label">{{ t('memAutoIntervalLabel') }}</span>
            <div class="ktrp-inline-actions">
              <div class="ktrp-mvu-segmented" role="group" :aria-label="t('memAutoIntervalLabel')" data-testid="kt-rp-mem-interval-presets">
                <button
                  v-for="presetVal in autoIntervalPresets"
                  :key="presetVal"
                  type="button"
                  class="ktrp-mvu-seg-btn"
                  :class="{ 'is-active': autoMemoryInterval === presetVal }"
                  :disabled="controlsLocked"
                  :data-testid="'kt-rp-mem-interval-preset-' + presetVal"
                  @click="handleAutoMemoryIntervalChange(presetVal)"
                >
                  {{ presetVal === 0 ? t('memAutoIntervalOff') : presetVal === 1 ? t('memAutoIntervalEveryTurn') : t('memAutoIntervalEveryN', { count: presetVal }) }}
                </button>
              </div>
              <input v-model="customIntervalDraft" type="number" min="0" max="100" step="1" class="ktrp-input ktrp-mem-interval-input" :disabled="controlsLocked" :aria-label="t('memAutoIntervalCustomLabel')" data-testid="kt-rp-mem-interval-custom-input" />
              <ActionButton size="sm" variant="ghost" :disabled="controlsLocked" data-testid="kt-rp-mem-interval-apply-btn" @click="handleAutoMemoryIntervalChange(customIntervalDraft)">
                {{ t('memAutoIntervalApplyBtn') }}
              </ActionButton>
            </div>
          </div>
          <p class="ktrp-muted ktrp-director-hint">{{ t('memAutoIntervalHint') }}</p>
        </div>

        <div v-if="effectiveLastAttempt && effectiveLastAttempt.ok === false" class="ktrp-banner ktrp-banner--error" role="alert" data-testid="kt-rp-mem-attempt-error">
          <span><strong>{{ t('memLastAttemptFailed', { source: effectiveLastAttempt.source || '--' }) }}</strong> {{ effectiveLastAttempt.error }}</span>
          <ActionButton v-if="canRetryFork" size="sm" :disabled="controlsLocked" data-testid="kt-rp-mem-retry-fork-btn" @click="handleRetryFork">
            {{ t('memRetryForkBtn') }}
          </ActionButton>
        </div>

        <div v-if="actionError || loadError" class="ktrp-banner ktrp-banner--error" role="alert" data-testid="kt-rp-mem-error">
          <span>{{ actionError || loadError }}</span>
          <ActionButton size="sm" variant="ghost" @click="loadTables">{{ t('refresh') }}</ActionButton>
        </div>
        <div v-if="actionWarning" class="ktrp-banner ktrp-banner--info" role="status" data-testid="kt-rp-mem-warning"><span>{{ actionWarning }}</span></div>
        <p v-if="actionStatus" class="ktrp-muted" role="status" data-testid="kt-rp-mem-status">{{ actionStatus }}</p>

        <div v-if="loading && fullTables.length === 0" class="ktrp-muted" role="status">{{ t('loading') }}</div>
        <div v-else-if="fullTables.length === 0" class="ktrp-sub-card ktrp-mem-empty" data-testid="kt-rp-mem-empty">
          <p class="ktrp-muted">{{ t('memEmptyHint') }}</p>
          <ActionButton size="sm" variant="primary" :disabled="controlsLocked" data-testid="kt-rp-mem-init-defaults-btn" @click="handleInitDefaults">
            {{ t('memInitDefaultsBtn') }}
          </ActionButton>
        </div>

        <template v-else>
          <div class="ktrp-mem-tabs" role="tablist" data-testid="kt-rp-mem-tabs">
            <button
              v-for="tbl in fullTables"
              :key="tbl.id"
              type="button"
              role="tab"
              class="ktrp-mem-tab"
              :class="{ 'is-active': activeTable && activeTable.id === tbl.id, 'is-disabled': !tbl.enabled }"
              :aria-selected="String(Boolean(activeTable && activeTable.id === tbl.id))"
              :data-testid="'kt-rp-mem-tab-' + tbl.id"
              @click="selectTable(tbl.id)"
            >
              <span>{{ tbl.name }}</span>
              <span class="ktrp-mem-tab-count">{{ (tbl.rows || []).filter((r) => !r.archived).length }}</span>
            </button>
          </div>

          <template v-if="activeTable">
            <div class="ktrp-row-between ktrp-mem-table-bar">
              <label v-if="saveTableSchema" class="ktrp-mvu-option">
                <input type="checkbox" :checked="activeTable.enabled" :disabled="controlsLocked" data-testid="kt-rp-mem-table-enabled-checkbox" @change="toggleActiveTableEnabled" />
                <span>{{ t('memTableInjectEnabled') }}</span>
              </label>
              <button type="button" class="ktrp-mvu-icon-btn" :disabled="controlsLocked" data-testid="kt-rp-mem-add-row-btn" @click="openAddRowForm">
                + {{ t('memAddRowBtn') }}
              </button>
            </div>

            <label v-if="archivedCountInActiveTable > 0" class="ktrp-mvu-option ktrp-mem-archived-toggle">
              <input v-model="showArchived" type="checkbox" data-testid="kt-rp-mem-show-archived" />
              <span>{{ t('memShowArchivedLabel', { count: archivedCountInActiveTable }) }}</span>
            </label>

            <div v-if="addingRow" class="ktrp-sub-card ktrp-mem-row-form" data-testid="kt-rp-mem-add-row-form">
              <div v-for="col in activeTable.columns" :key="col.id" class="ktrp-mem-cell-field">
                <label class="ktrp-label">{{ col.label }}</label>
                <input v-model="newRowCells[col.id]" type="text" class="ktrp-input" :disabled="controlsLocked" :data-testid="'kt-rp-mem-new-cell-' + col.id" @keyup.enter="commitAddRow" />
              </div>
              <div class="ktrp-row-end">
                <ActionButton size="sm" variant="ghost" :disabled="controlsLocked" @click="addingRow = false">{{ t('editorCancelBtn') }}</ActionButton>
                <ActionButton size="sm" variant="primary" :disabled="controlsLocked" data-testid="kt-rp-mem-save-new-row-btn" @click="commitAddRow">{{ t('editorAddBtn') }}</ActionButton>
              </div>
            </div>

            <div v-if="visibleRows.length" class="ktrp-mem-row-list" data-testid="kt-rp-mem-row-list">
              <div v-for="row in visibleRows" :key="row.id" class="ktrp-mem-row-card" :class="{ 'is-archived': row.archived }" :data-testid="'kt-rp-mem-row-' + row.id">
                <div v-if="editingRowId === row.id" class="ktrp-mem-row-form">
                  <div v-for="col in activeTable.columns" :key="col.id" class="ktrp-mem-cell-field">
                    <label class="ktrp-label">{{ col.label }}</label>
                    <input v-model="editRowCells[col.id]" type="text" class="ktrp-input" :disabled="controlsLocked" @keyup.enter="commitEditRow(row)" />
                  </div>
                  <div class="ktrp-row-end">
                    <ActionButton size="sm" variant="ghost" :disabled="controlsLocked" @click="cancelEditRow">{{ t('editorCancelBtn') }}</ActionButton>
                    <ActionButton size="sm" variant="primary" :disabled="controlsLocked" @click="commitEditRow(row)">{{ t('mvuEditApplyBtn') }}</ActionButton>
                  </div>
                </div>

                <template v-else>
                  <div class="ktrp-row-between">
                    <strong class="ktrp-mem-row-title">{{ rowPrimaryTitle(activeTable, row) }}</strong>
                    <span v-if="row.archived" class="ktrp-chip">{{ t('memArchivedBadge') }}</span>
                  </div>
                  <dl v-if="rowSecondaryCols(activeTable).length" class="ktrp-mem-row-kv">
                    <div v-for="col in rowSecondaryCols(activeTable)" :key="col.id" class="ktrp-mem-row-kv-pair">
                      <dt>{{ col.label }}</dt>
                      <dd>{{ row.cells?.[col.id] || t('stateFieldEmpty') }}</dd>
                    </div>
                  </dl>
                  <div class="ktrp-inline-actions ktrp-mem-row-actions">
                    <button type="button" class="ktrp-mvu-icon-btn" :disabled="controlsLocked" :data-testid="'kt-rp-mem-row-edit-' + row.id" @click="startEditRow(row)">{{ t('mvuEditBtn') }}</button>
                    <button type="button" class="ktrp-mvu-icon-btn" :disabled="controlsLocked" :data-testid="'kt-rp-mem-row-archive-' + row.id" @click="openArchiveForm(row)">{{ t('memArchiveBtn') }}</button>
                    <button v-if="row.archived" type="button" class="ktrp-mvu-icon-btn" :disabled="controlsLocked" @click="toggleRowArchived(row)">{{ t('memUnarchiveBtn') }}</button>
                    <button type="button" class="ktrp-mvu-icon-btn is-danger" :disabled="controlsLocked" :data-testid="'kt-rp-mem-row-delete-' + row.id" @click="handleDeleteRow(row)">{{ t('editorRemoveItem') }}</button>
                  </div>
                </template>
              </div>
            </div>
            <p v-else class="ktrp-muted" data-testid="kt-rp-mem-no-rows">{{ t('memNoRows') }}</p>
          </template>
        </template>

        <div v-if="archiveTargetRow && archiveDraft" class="ktrp-sub-card ktrp-mem-archive-form" data-testid="kt-rp-mem-archive-form">
          <div class="ktrp-row-between">
            <strong class="ktrp-box-head">{{ t('memArchiveTitle') }}</strong>
            <button type="button" class="ktrp-mvu-icon-btn" :disabled="archiveCancelDisabled" data-testid="kt-rp-mem-archive-cancel-btn" @click="closeArchiveForm">
              {{ t('editorCancelBtn') }}
            </button>
          </div>
          <p class="ktrp-muted ktrp-director-hint">{{ t('memArchiveScopeHint') }}</p>

          <div class="ktrp-mem-cell-field">
            <label class="ktrp-label">{{ t('memArchiveEntryNameLabel') }}</label>
            <input v-model="archiveDraft.entryName" type="text" class="ktrp-input" :disabled="archiveInputsLocked" data-testid="kt-rp-mem-archive-entry-name" />
          </div>
          <div class="ktrp-mem-cell-field">
            <label class="ktrp-label">{{ t('memArchiveKeysLabel') }}</label>
            <input v-model="archiveDraft.keysText" type="text" class="ktrp-input" :placeholder="t('memArchiveKeysPlaceholder')" :disabled="archiveInputsLocked" data-testid="kt-rp-mem-archive-keys" />
          </div>
          <div class="ktrp-mem-cell-field">
            <label class="ktrp-label">{{ t('memArchiveContentLabel') }}</label>
            <textarea v-model="archiveDraft.content" class="ktrp-textarea" rows="3" :disabled="archiveInputsLocked" data-testid="kt-rp-mem-archive-content" />
          </div>
          <label class="ktrp-mvu-option">
            <input v-model="archiveDraft.constant" type="checkbox" :disabled="archiveInputsLocked" data-testid="kt-rp-mem-archive-constant" />
            <span>{{ t('memArchiveConstantLabel') }}</span>
          </label>
          <div class="ktrp-mem-cell-field">
            <label class="ktrp-label">{{ t('memArchiveTargetLabel') }}</label>
            <select v-model="archiveDraft.target" class="ktrp-select" :disabled="archiveInputsLocked" data-testid="kt-rp-mem-archive-target">
              <option value="session_snapshot">{{ t('memArchiveTargetSession') }}</option>
              <option value="library_append">{{ t('memArchiveTargetLibraryAppend') }}</option>
              <option value="library_new">{{ t('memArchiveTargetLibraryNew') }}</option>
            </select>
          </div>
          <div v-if="archiveDraft.target === 'library_append'" class="ktrp-mem-cell-field">
            <select v-model="archiveDraft.worldbookId" class="ktrp-select" :disabled="archiveInputsLocked" data-testid="kt-rp-mem-archive-wb-select">
              <option value="">{{ t('memArchiveSelectWorldbookPlaceholder') }}</option>
              <option v-for="wb in catalogWorldbooks" :key="wb.id" :value="wb.id">{{ wb.name }}</option>
            </select>
          </div>
          <div v-if="archiveDraft.target === 'library_new'" class="ktrp-mem-cell-field">
            <input v-model="archiveDraft.newWorldbookName" type="text" class="ktrp-input" :placeholder="t('memArchiveNewWorldbookPlaceholder')" :disabled="archiveInputsLocked" data-testid="kt-rp-mem-archive-new-wb-name" />
          </div>
          <label v-if="archiveDraft.target !== 'session_snapshot'" class="ktrp-mvu-option">
            <input v-model="archiveDraft.bindToSession" type="checkbox" :disabled="archiveInputsLocked" data-testid="kt-rp-mem-archive-bind" />
            <span>{{ t('memArchiveBindToSessionLabel') }}</span>
          </label>
          <div class="ktrp-mem-cell-field">
            <label class="ktrp-label">{{ t('memArchivePostActionLabel') }}</label>
            <select v-model="archiveDraft.postAction" class="ktrp-select" :disabled="archiveInputsLocked" data-testid="kt-rp-mem-archive-post-action">
              <option value="mark_archived">{{ t('memArchivePostMark') }}</option>
              <option value="remove_row">{{ t('memArchivePostRemove') }}</option>
              <option value="keep">{{ t('memArchivePostKeep') }}</option>
            </select>
          </div>
          <p v-if="archiveError" class="ktrp-error-inline" role="alert" data-testid="kt-rp-mem-archive-error">{{ archiveError }}</p>
          <div class="ktrp-row-end">
            <ActionButton v-if="archivePartialTerminal" size="sm" variant="primary" :disabled="controlsLocked" data-testid="kt-rp-mem-archive-refresh-close-btn" @click="refreshAndCloseArchiveForm">
              {{ t('memArchiveRefreshCloseBtn') }}
            </ActionButton>
            <template v-else-if="archiveCanReplaySameId">
              <ActionButton size="sm" variant="ghost" :disabled="controlsLocked || archiveInFlight" data-testid="kt-rp-mem-archive-discard-btn" @click="discardPendingArchiveAndRefresh">
                {{ t('memArchiveDiscardRefreshBtn') }}
              </ActionButton>
              <ActionButton size="sm" variant="primary" :disabled="controlsLocked" data-testid="kt-rp-mem-archive-replay-btn" @click="submitArchive">
                {{ t('memArchiveReplayBtn') }}
              </ActionButton>
            </template>
            <ActionButton v-else size="sm" variant="primary" :disabled="controlsLocked" data-testid="kt-rp-mem-archive-submit-btn" @click="submitArchive">
              {{ t('memArchiveConfirmBtn') }}
            </ActionButton>
          </div>
        </div>
      </div>
    </section>
  `,
};
