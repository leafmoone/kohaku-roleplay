import { Teleport, computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ActionButton, useLocale } from "@kohakuterrarium/ui-sdk";

import { normalizeAutoMemoryInterval, normalizeMemoryTables } from "./helpers.js";
import { useRoleplayText } from "./strings.js";

const AUTO_MEMORY_INTERVAL_PRESETS = Object.freeze([0, 1, 5, 10, 20]);

/**
 * Exact receipt identity key from raw ISO timestamp string, ok flag, and source.
 * Never coerces ISO timestamps via Number() or Date.parse() so microsecond-distinct
 * receipts with unchanged revision are always distinguished accurately.
 */
export function memoryAttemptReceiptKey(attempt) {
  if (!attempt || typeof attempt !== "object") return "";
  const at = attempt.at === undefined || attempt.at === null ? "" : String(attempt.at);
  const ok = Boolean(attempt.ok);
  const source = typeof attempt.source === "string" ? attempt.source : "";
  return JSON.stringify([at, ok, source]);
}

function normalizeUtcIsoForOrder(rawAt) {
  const text = rawAt === undefined || rawAt === null ? "" : String(rawAt).trim();
  if (!text) return "";
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|\+00:00)$/.exec(text);
  if (!m) return text;
  const frac = (m[2] || "").padEnd(6, "0").slice(0, 9);
  return `${m[1]}.${frac}`;
}

export function compareIsoTimestamps(atA, atB) {
  const normA = normalizeUtcIsoForOrder(atA);
  const normB = normalizeUtcIsoForOrder(atB);
  if (normA === normB) return 0;
  if (!normA) return -1;
  if (!normB) return 1;
  return normA > normB ? 1 : -1;
}

/**
 * Split user-entered comma/semicolon/newline keyword text into clean unique keyword strings.
 */
export function parseArchiveKeysText(rawText) {
  const seen = new Set();
  const out = [];
  for (const part of String(rawText || "").split(/[,;\n，、；]+/)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 64) break;
  }
  return out;
}

/**
 * Build a prefilled worldbook archive draft from one memory table row.
 * Uses the first non-empty column value as entryName, extracts short tokens as keys,
 * and formats every column as structured `Label: Value` lines.
 */
export function buildArchiveDraftFromRow(table, row) {
  const cols = Array.isArray(table?.columns) ? table.columns : [];
  const cells = row && row.cells && typeof row.cells === "object" ? row.cells : {};
  let entryName = "";
  const keyCandidates = [];
  const contentLines = [];

  for (const col of cols) {
    const val = typeof cells[col.id] === "string" ? cells[col.id].trim() : "";
    if (!val) continue;
    if (!entryName) entryName = val.slice(0, 120);
    contentLines.push(`${col.label}: ${val}`);
    for (const seg of val.split(/[,;/|、，；\n]+/)) {
      const token = seg.trim();
      if (token && token.length <= 32 && !keyCandidates.includes(token)) {
        keyCandidates.push(token);
      }
      if (keyCandidates.length >= 8) break;
    }
  }

  if (!entryName) {
    entryName = `${table?.name || "Memory"} #${row?.id || "row"}`.slice(0, 120);
  }
  if (!keyCandidates.length && entryName) {
    keyCandidates.push(entryName.slice(0, 32));
  }
  const tableHeader = table?.name ? `[${table.name}]\n` : "";
  const content = contentLines.length ? `${tableHeader}${contentLines.join("\n")}` : entryName;

  return {
    entryName,
    keysText: keyCandidates.join(", "),
    content,
    constant: false,
    target: "session_snapshot",
    worldbookId: "",
    newWorldbookName: "",
    bindToSession: false,
    postAction: "mark_archived",
  };
}

/**
 * Validate and build the strict Archive payload expected by `archive_memory_row`.
 * Preserves the caller's requestId and expectedRevision for idempotent replay.
 */
export function buildArchivePayload(draft, meta) {
  const entryName = String(draft?.entryName || "").trim();
  const content = String(draft?.content || "").trim();
  const keys = parseArchiveKeysText(draft?.keysText);
  const constant = Boolean(draft?.constant);
  const target =
    draft?.target === "library_append" || draft?.target === "library_new"
      ? draft.target
      : "session_snapshot";

  if (!entryName) return { errorKey: "memArchiveErrEntryName" };
  if (!content) return { errorKey: "memArchiveErrContent" };
  if (!constant && keys.length === 0) return { errorKey: "memArchiveErrKeys" };

  const worldbookId = target === "library_append" ? String(draft?.worldbookId || "").trim() : "";
  const newWorldbookName =
    target === "library_new" ? String(draft?.newWorldbookName || "").trim() : "";

  if (target === "library_append" && !worldbookId) {
    return { errorKey: "memArchiveErrSelectWorldbook" };
  }
  if (target === "library_new" && !newWorldbookName) {
    return { errorKey: "memArchiveErrNewWorldbookName" };
  }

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
  if (target === "library_append") {
    payload.worldbookId = worldbookId;
  } else if (target === "library_new") {
    payload.newWorldbookName = newWorldbookName;
  }
  return { payload };
}

// Module-level pending archive registry keyed by scopeKey so keyed panel remounts
// (e.g. switching session/tab and returning to the same scope) restore an in-flight
// or unconfirmed archive request with its exact original requestId & frozen payload.
const PENDING_ARCHIVES_BY_SCOPE = new Map();
const PENDING_ARCHIVE_LISTENERS = new Set();

export function getPendingArchiveForScope(scopeKey) {
  const key = String(scopeKey || "");
  return PENDING_ARCHIVES_BY_SCOPE.get(key) || null;
}

export function clearPendingArchiveForScope(scopeKey) {
  if (scopeKey === undefined) {
    PENDING_ARCHIVES_BY_SCOPE.clear();
    return;
  }
  PENDING_ARCHIVES_BY_SCOPE.delete(String(scopeKey || ""));
}

/**
 * Determine whether an RPC rejection is a definite client/pre-write rejection (e.g. HTTP 400/404/422)
 * where the backend rejected parameters or missing resources before committing a library write.
 * Network errors, 408/429 timeouts, 5xx errors, or untyped SDK errors return false so frozen replay stays safe.
 */
export function isDefinitePreWriteRejection(err) {
  if (!err || typeof err !== "object") return false;
  const rawStatus =
    err.status ??
    err.statusCode ??
    err.httpStatus ??
    err.response?.status ??
    err.cause?.status ??
    null;
  const status = typeof rawStatus === "number" ? rawStatus : Number.isInteger(Number(rawStatus)) ? Number(rawStatus) : null;
  if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return true;
  }
  const code = String(err.code || err.errorCode || err.type || "").toLowerCase();
  if (
    code === "bad_request" ||
    code === "invalid_argument" ||
    code === "validation_error" ||
    code === "not_found" ||
    code === "owner_argument_error" ||
    code === "worldbook_not_found"
  ) {
    return true;
  }
  return false;
}

/**
 * Structured Memory Tables & Memory Books archive panel for Tavern and Novel director views.
 * Adaptive dual layout: compact row cards in the narrow 320-420px dock panel, plus a
 * Teleport full-table spreadsheet modal for multi-column batch viewing & editing.
 */
export const MemoryTablesPanel = {
  name: "RoleplayMemoryTablesPanel",
  components: { ActionButton, Teleport },
  props: {
    scopeKey: { type: String, default: "" },
    summary: { type: Object, default: null },
    catalogWorldbooks: { type: Array, default: () => [] },
    fetchTables: { type: Function, required: true },
    initDefaultTables: { type: Function, required: true },
    saveTableSchema: { type: Function, required: true },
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
    const wideModalOpen = ref(false);
    const loading = ref(false);
    const loadError = ref("");
    const actionBusy = ref(false);
    const actionError = ref("");
    const actionStatus = ref("");
    const actionWarning = ref("");

    // Full snapshot from get_memory_tables
    const fullTables = ref([]);
    const fullRevision = ref(null);
    const fullAutoMode = ref(null);
    const fullAutoMemoryInterval = ref(null);
    const fullForkSupported = ref(null);
    const fullAttempt = ref(null);
    const fullDiff = ref(null);
    const customIntervalDraft = ref("0");
    let loadSeq = 0;
    let activeLoadCount = 0;
    let scopeGen = 0;

    // Active table & view controls
    const selectedTableId = ref("");
    const showArchived = ref(false);

    // Inline row add / edit state (bound to scopeKey + tableId + rowId + baseRevision + snapshot columns)
    const addingRow = ref(false);
    const addRowScopeKey = ref("");
    const addRowTableId = ref("");
    const addRowBaseRevision = ref(null);
    const addRowColumnIds = ref([]);
    const newRowCells = ref({});

    const editingRowId = ref("");
    const editRowScopeKey = ref("");
    const editRowTableId = ref("");
    const editRowBaseRevision = ref(null);
    const editRowColumnIds = ref([]);
    const editRowCells = ref({});

    // Schema create / edit state (bound to scopeKey + tableId + baseRevision)
    const schemaMode = ref(""); // "" | "create" | "edit"
    const schemaScopeKey = ref("");
    const schemaTableId = ref("");
    const schemaBaseRevision = ref(null);
    const schemaName = ref("");
    const schemaDescription = ref("");
    const schemaEnabled = ref(true);
    const schemaColumns = ref([]);

    // One-click archive to worldbook micro-form (freezes exact payload on first send for safe idempotent replay)
    const archiveTargetRow = ref(null); // { scopeKey, tableId, rowId, baseRevision } | null
    const archiveDraft = ref(null);
    const archiveError = ref("");
    const archiveRequestId = ref("");
    const archiveExpectedRevision = ref(null);
    const archiveFrozenPayload = ref(null);
    const archiveInFlight = ref(false);
    const archiveCanReplaySameId = ref(false);
    const archivePartialTerminal = ref(false);
    // Reactive mirror of the module-level pending archive registry for the current scopeKey
    // so keyed panel remounts never lose an unconfirmed requestId / frozen payload.
    const pendingUnconfirmedArchive = ref(null);
    let archiveIdSeq = 0;

    const isUnmounted = ref(false);
    let pendingListener = null;

    function readScopePendingArchive(scopeKeyStr) {
      return PENDING_ARCHIVES_BY_SCOPE.get(String(scopeKeyStr || "")) || null;
    }

    function writeScopePendingArchive(scopeKeyStr, entry) {
      const key = String(scopeKeyStr || "");
      if (!entry) {
        PENDING_ARCHIVES_BY_SCOPE.delete(key);
      } else {
        PENDING_ARCHIVES_BY_SCOPE.set(key, entry);
      }
      for (const listener of PENDING_ARCHIVE_LISTENERS) {
        listener(key, entry || null);
      }
    }

    function restorePendingArchiveForCurrentScope() {
      const curScope = String(props.scopeKey || "");
      const pending = readScopePendingArchive(curScope);
      pendingUnconfirmedArchive.value = pending;
      if (!pending || pending.scopeKey !== curScope) {
        return false;
      }
      archiveTargetRow.value = { ...pending.targetRow };
      archiveDraft.value = { ...pending.draft };
      archiveRequestId.value = pending.requestId;
      archiveExpectedRevision.value = pending.expectedRevision;
      archiveFrozenPayload.value = pending.frozenPayload;
      archiveInFlight.value = Boolean(pending.inFlight);
      archiveCanReplaySameId.value = Boolean(pending.canReplay);
      archivePartialTerminal.value = Boolean(pending.partialTerminal);
      archiveError.value = pending.error || "";
      actionWarning.value = pending.warning || "";
      return true;
    }

    pendingListener = (changedScope, entry) => {
      if (isUnmounted.value || changedScope !== String(props.scopeKey || "")) return;
      pendingUnconfirmedArchive.value = entry;
      if (!entry) {
        // Only auto-clear if a sibling/background instance resolved our pending request;
        // do NOT wipe the active form if we already explicitly transitioned into terminal partial
        // or unfroze a pre-write error on this instance.
        if (archiveFrozenPayload.value && !archivePartialTerminal.value) {
          forceClearArchiveForm();
        }
        return;
      }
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
    };
    PENDING_ARCHIVE_LISTENERS.add(pendingListener);

    const currentRevision = computed(() => {
      if (Number.isInteger(fullRevision.value)) return fullRevision.value;
      if (Number.isInteger(props.summary?.revision)) return props.summary.revision;
      return 0;
    });

    const autoMode = computed(() => {
      const m = fullAutoMode.value || props.summary?.autoMode;
      return m === "fork" ? "fork" : "inline";
    });

    const autoMemoryInterval = computed(() => {
      const raw =
        fullAutoMemoryInterval.value !== null
          ? fullAutoMemoryInterval.value
          : props.summary?.autoMemoryInterval;
      return normalizeAutoMemoryInterval(raw, autoMode.value);
    });

    const forkSupported = computed(() => {
      if (typeof fullForkSupported.value === "boolean") return fullForkSupported.value;
      if (typeof props.summary?.forkSupported === "boolean") return props.summary.forkSupported;
      return false;
    });

    const effectiveLastAttempt = computed(() => {
      const full = fullAttempt.value;
      const broadcast = props.summary?.lastAttempt || null;
      if (!full) return broadcast;
      if (!broadcast) return full;
      if (memoryAttemptReceiptKey(full) === memoryAttemptReceiptKey(broadcast)) return full;
      const propRev = Number.isInteger(props.summary?.revision) ? props.summary.revision : -1;
      const fullRev = Number.isInteger(fullRevision.value) ? fullRevision.value : -1;
      if (fullRev > propRev) return full;
      if (propRev > fullRev) return broadcast;
      return compareIsoTimestamps(full.at, broadcast.at) > 0 ? full : broadcast;
    });

    const canRetryFork = computed(
      () =>
        autoMode.value === "fork" &&
        Boolean(
          effectiveLastAttempt.value &&
            effectiveLastAttempt.value.ok === false &&
            effectiveLastAttempt.value.source === "fork",
        ),
    );

    const headerTableCount = computed(() => {
      if (fullTables.value.length > 0 || fullRevision.value !== null) {
        return fullTables.value.length;
      }
      return Number.isInteger(props.summary?.tableCount) ? props.summary.tableCount : 0;
    });

    const headerActiveRows = computed(() => {
      if (fullRevision.value !== null) {
        let count = 0;
        for (const tbl of fullTables.value) {
          if (!tbl.enabled) continue;
          for (const r of tbl.rows || []) {
            if (!r.archived) count += 1;
          }
        }
        return count;
      }
      return Number.isInteger(props.summary?.activeRows) ? props.summary.activeRows : 0;
    });

    const activeTable = computed(() => {
      const list = fullTables.value;
      if (!list.length) return null;
      return list.find((tbl) => tbl.id === selectedTableId.value) || list[0];
    });

    const visibleRows = computed(() => {
      const tbl = activeTable.value;
      if (!tbl || !Array.isArray(tbl.rows)) return [];
      if (showArchived.value) return tbl.rows;
      return tbl.rows.filter((r) => !r.archived);
    });

    const archivedCountInActiveTable = computed(() => {
      const tbl = activeTable.value;
      if (!tbl || !Array.isArray(tbl.rows)) return 0;
      return tbl.rows.filter((r) => Boolean(r.archived)).length;
    });

    const controlsLocked = computed(() => Boolean(props.disabled || actionBusy.value || !props.runtimeActive));
    const archiveLocked = computed(() =>
      Boolean(
        archiveInFlight.value ||
          archiveCanReplaySameId.value ||
          archivePartialTerminal.value ||
          archiveFrozenPayload.value,
      ),
    );
    const archiveCancelDisabled = computed(() =>
      Boolean(controlsLocked.value || archiveInFlight.value || archiveCanReplaySameId.value),
    );

    function resetAllDrafts() {
      addingRow.value = false;
      addRowScopeKey.value = "";
      addRowTableId.value = "";
      addRowBaseRevision.value = null;
      addRowColumnIds.value = [];
      newRowCells.value = {};

      editingRowId.value = "";
      editRowScopeKey.value = "";
      editRowTableId.value = "";
      editRowBaseRevision.value = null;
      editRowColumnIds.value = [];
      editRowCells.value = {};

      schemaMode.value = "";
      schemaScopeKey.value = "";
      schemaTableId.value = "";
      schemaBaseRevision.value = null;

      forceClearArchiveForm();
    }

    function selectTable(tableId) {
      if (!tableId || selectedTableId.value === tableId) return;
      selectedTableId.value = tableId;
      addingRow.value = false;
      addRowScopeKey.value = "";
      addRowTableId.value = "";
      addRowBaseRevision.value = null;
      addRowColumnIds.value = [];
      editingRowId.value = "";
      editRowScopeKey.value = "";
      editRowTableId.value = "";
      editRowBaseRevision.value = null;
      editRowColumnIds.value = [];
      if (schemaMode.value) {
        schemaMode.value = "";
        schemaScopeKey.value = "";
        schemaTableId.value = "";
        schemaBaseRevision.value = null;
      }
      // Never discard an in-flight or unconfirmed archive form on tab switch;
      // keep it visible and locked until the backend confirms or settles it.
      if (
        archiveTargetRow.value &&
        archiveTargetRow.value.tableId !== tableId &&
        !archiveLocked.value
      ) {
        forceClearArchiveForm();
      }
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

      // Monotonic snapshot ordering within the current scope jointly adjudicated by
      // both local fullRevision and broadcast summary.revision:
      // never let an older write (e.g. rev 11) overwrite or preempt a newer broadcast/GET (e.g. rev 12).
      if (floorRev !== null && incomingRev !== null) {
        if (incomingRev < floorRev) {
          return false;
        }
        if (incomingRev === floorRev) {
          const curFullRev = Number.isInteger(fullRevision.value) ? fullRevision.value : -1;
          const refAttempt =
            curFullRev === floorRev && fullAttempt.value
              ? fullAttempt.value
              : Number.isInteger(props.summary?.revision) && props.summary.revision === floorRev
                ? props.summary?.lastAttempt || null
                : null;
          if (refAttempt && payload.lastAttempt) {
            const cmp = compareIsoTimestamps(payload.lastAttempt.at, refAttempt.at);
            if (cmp < 0) {
              return false;
            }
          }
        }
      }

      if (Array.isArray(payload.tables)) {
        fullTables.value = payload.tables;
      }
      if (incomingRev !== null) {
        fullRevision.value = incomingRev;
      }
      if (payload.autoMode === "inline" || payload.autoMode === "fork") {
        fullAutoMode.value = payload.autoMode;
      }
      const normalizedMem = normalizeMemoryTables(payload);
      if (normalizedMem && (payload.autoMemoryInterval !== undefined || payload.autoMode === "fork")) {
        fullAutoMemoryInterval.value = normalizedMem.autoMemoryInterval;
      }
      if (typeof payload.forkSupported === "boolean") {
        fullForkSupported.value = payload.forkSupported;
      }
      if (payload.lastAttempt !== undefined) {
        fullAttempt.value = payload.lastAttempt;
      }
      if (payload.lastDiff !== undefined) {
        fullDiff.value = payload.lastDiff;
      }
      if (fullTables.value.length > 0) {
        if (!fullTables.value.some((tbl) => tbl.id === selectedTableId.value)) {
          selectedTableId.value = fullTables.value[0].id;
        }
      } else {
        selectedTableId.value = "";
      }
      return true;
    }

    function needsFullSyncWithSummary() {
      if (fullRevision.value === null) return true;
      const sumRev = props.summary?.revision;
      if (Number.isInteger(sumRev) && sumRev !== fullRevision.value) {
        return true;
      }
      const sumAttemptKey = memoryAttemptReceiptKey(props.summary?.lastAttempt);
      const fullAttemptKey = memoryAttemptReceiptKey(fullAttempt.value);
      if (sumAttemptKey !== fullAttemptKey) {
        return true;
      }
      return false;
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
        if (seq !== loadSeq || genSnap !== scopeGen || String(props.scopeKey || "") !== scopeSnap) return;
        applyFullPayload(res);
      } catch (err) {
        if (seq === loadSeq && genSnap === scopeGen && String(props.scopeKey || "") === scopeSnap) {
          loadError.value = err?.message || String(err);
        }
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
        resetAllDrafts();
        fullTables.value = [];
        fullRevision.value = null;
        fullAutoMode.value = null;
        fullAutoMemoryInterval.value = null;
        fullForkSupported.value = null;
        fullAttempt.value = null;
        fullDiff.value = null;
        selectedTableId.value = "";
        actionError.value = "";
        actionStatus.value = "";
        actionWarning.value = "";
        loadError.value = "";
        restorePendingArchiveForCurrentScope();
        if (expanded.value) {
          void loadTables();
        }
      },
    );

    // Restore any pending unconfirmed archive for this scope immediately on (re-)mount.
    restorePendingArchiveForCurrentScope();

    function toggleExpanded() {
      expanded.value = !expanded.value;
      if (expanded.value && needsFullSyncWithSummary()) {
        void loadTables();
      }
    }

    function openWideModal() {
      wideModalOpen.value = true;
      if (!expanded.value) expanded.value = true;
      void loadTables();
    }

    function closeWideModal() {
      wideModalOpen.value = false;
    }

    function onModalKeydown(ev) {
      if (wideModalOpen.value && ev && ev.key === "Escape") {
        ev.preventDefault();
        closeWideModal();
      }
    }

    onMounted(() => {
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("keydown", onModalKeydown);
      }
    });

    onBeforeUnmount(() => {
      isUnmounted.value = true;
      if (pendingListener) {
        PENDING_ARCHIVE_LISTENERS.delete(pendingListener);
      }
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("keydown", onModalKeydown);
      }
    });

    watch(
      () => [
        props.summary?.revision,
        props.summary?.autoMode,
        props.summary?.autoMemoryInterval,
        props.summary?.forkSupported,
      ],
      ([nextRev, nextMode, nextInterval, nextFork], [prevRev]) => {
        if (nextMode === "inline" || nextMode === "fork") fullAutoMode.value = nextMode;
        if (nextInterval !== undefined && nextInterval !== null) {
          fullAutoMemoryInterval.value = normalizeAutoMemoryInterval(
            nextInterval,
            nextMode === "inline" || nextMode === "fork" ? nextMode : autoMode.value,
          );
        }
        if (typeof nextFork === "boolean") fullForkSupported.value = nextFork;
        if (
          expanded.value &&
          nextRev !== prevRev &&
          Number.isInteger(nextRev) &&
          nextRev !== fullRevision.value
        ) {
          void loadTables();
        }
      },
    );

    watch(
      autoMemoryInterval,
      (val) => {
        customIntervalDraft.value = String(val);
      },
      { immediate: true },
    );

    watch(
      () => memoryAttemptReceiptKey(props.summary?.lastAttempt),
      (nextKey, prevKey) => {
        if (nextKey === prevKey) return;
        if (!nextKey) {
          fullAttempt.value = null;
          return;
        }
        if (expanded.value && nextKey !== memoryAttemptReceiptKey(fullAttempt.value)) {
          void loadTables();
        }
      },
    );

    function isRevisionConflictError(err) {
      const msg = String(err?.message || err || "").toLowerCase();
      return msg.includes("revision") || msg.includes("conflict") || msg.includes("stale");
    }

    async function runMutation(fn, successKey) {
      const scopeSnap = String(props.scopeKey || "");
      const genSnap = scopeGen;
      actionBusy.value = true;
      actionError.value = "";
      actionStatus.value = "";
      actionWarning.value = "";
      try {
        const res = await fn();
        if (genSnap !== scopeGen || String(props.scopeKey || "") !== scopeSnap || res === null) {
          return null;
        }
        if (res && res.memoryTables && typeof res.memoryTables === "object") {
          // Only advance loadSeq when the mutation snapshot actually supersedes or matches
          // the highest known revision (including summary broadcasts). An older write (e.g. rev 11)
          // arriving while a newer GET (e.g. rev 12) is in flight MUST NOT discard that newer GET.
          const applied = applyFullPayload(res.memoryTables);
          if (applied) {
            loadSeq += 1;
          }
        } else if (res && res.memoryTables !== null) {
          await loadTables();
        }
        if (successKey) actionStatus.value = t(successKey);
        return res;
      } catch (err) {
        if (genSnap !== scopeGen || String(props.scopeKey || "") !== scopeSnap) {
          return null;
        }
        if (isRevisionConflictError(err)) {
          await loadTables();
          actionError.value = t("memRevisionConflict");
        } else {
          actionError.value = err?.message || String(err);
        }
        throw err;
      } finally {
        actionBusy.value = false;
      }
    }

    async function handleInitDefaults() {
      if (controlsLocked.value) return;
      const loc = String(localeRef.value || "").startsWith("zh") ? "zh-CN" : "en";
      try {
        await runMutation(
          () => props.initDefaultTables({ expectedRevision: currentRevision.value, locale: loc }),
          "memInitDoneToast",
        );
      } catch (_err) {
        // Error surfaced in actionError.
      }
    }

    async function handleAutoModeChange(nextMode) {
      if (controlsLocked.value || nextMode === autoMode.value) return;
      if (nextMode === "fork" && !forkSupported.value) return;
      try {
        await runMutation(
          () => props.setSettings({ expectedRevision: currentRevision.value, autoMode: nextMode }),
          "memSettingsSavedToast",
        );
      } catch (_err) {
        // Error surfaced in actionError.
      }
    }

    async function handleAutoMemoryIntervalChange(rawInterval) {
      if (controlsLocked.value) return;
      const clamped = normalizeAutoMemoryInterval(rawInterval, "inline");
      customIntervalDraft.value = String(clamped);
      if (clamped === autoMemoryInterval.value) return;
      try {
        await runMutation(
          () =>
            props.setSettings({
              expectedRevision: currentRevision.value,
              autoMemoryInterval: clamped,
            }),
          "memSettingsSavedToast",
        );
      } catch (_err) {
        // Error surfaced in actionError.
      }
    }

    async function handleRetryFork() {
      if (controlsLocked.value || !props.runtimeActive) return;
      try {
        await runMutation(
          () => props.retryFork({ expectedRevision: currentRevision.value }),
          "memForkRetriedToast",
        );
      } catch (_err) {
        // Error surfaced in actionError.
      }
    }

    watch(
      () => props.runtimeActive,
      (isActive) => {
        if (isActive) return;
        addingRow.value = false;
        addRowScopeKey.value = "";
        addRowTableId.value = "";
        addRowBaseRevision.value = null;
        addRowColumnIds.value = [];
        editingRowId.value = "";
        editRowScopeKey.value = "";
        editRowTableId.value = "";
        editRowBaseRevision.value = null;
        editRowColumnIds.value = [];
        cancelSchemaForm();
        if (archiveTargetRow.value && !archiveLocked.value) {
          forceClearArchiveForm();
        }
      },
    );

    function openCreateTableForm() {
      if (controlsLocked.value) return;
      schemaMode.value = "create";
      schemaScopeKey.value = String(props.scopeKey || "");
      schemaTableId.value = "";
      schemaBaseRevision.value = currentRevision.value;
      schemaName.value = "";
      schemaDescription.value = "";
      schemaEnabled.value = true;
      schemaColumns.value = [{ id: null, label: "" }, { id: null, label: "" }];
      actionError.value = "";
    }

    function openEditTableForm() {
      const tbl = activeTable.value;
      if (!tbl || controlsLocked.value) return;
      schemaMode.value = "edit";
      schemaScopeKey.value = String(props.scopeKey || "");
      schemaTableId.value = tbl.id;
      schemaBaseRevision.value = currentRevision.value;
      schemaName.value = tbl.name || "";
      schemaDescription.value = tbl.description || "";
      schemaEnabled.value = Boolean(tbl.enabled);
      schemaColumns.value = (tbl.columns || []).map((c) => ({ id: c.id, label: c.label }));
      actionError.value = "";
    }

    function cancelSchemaForm() {
      schemaMode.value = "";
      schemaScopeKey.value = "";
      schemaTableId.value = "";
      schemaBaseRevision.value = null;
      actionError.value = "";
    }

    function addSchemaColumn() {
      if (schemaColumns.value.length >= 12) return;
      schemaColumns.value = [...schemaColumns.value, { id: null, label: "" }];
    }

    function removeSchemaColumn(idx) {
      if (schemaColumns.value.length <= 1) return;
      schemaColumns.value = schemaColumns.value.filter((_, i) => i !== idx);
    }

    async function commitSchemaForm() {
      if (controlsLocked.value || !schemaMode.value) return;
      const curScope = String(props.scopeKey || "");
      if (schemaScopeKey.value !== curScope) {
        cancelSchemaForm();
        actionError.value = t("memRevisionConflict");
        return;
      }
      const isCreate = schemaMode.value === "create";
      if (!isCreate && !schemaTableId.value) {
        cancelSchemaForm();
        actionError.value = t("memRevisionConflict");
        return;
      }
      // Never silently redirect a schema draft opened for Table A onto Table B.
      if (!isCreate && activeTable.value && activeTable.value.id !== schemaTableId.value) {
        cancelSchemaForm();
        actionError.value = t("memRevisionConflict");
        return;
      }
      const name = String(schemaName.value || "").trim();
      const cols = schemaColumns.value
        .map((c) => {
          const label = String(c.label || "").trim();
          if (!label) return null;
          return c.id ? { id: c.id, label } : { label };
        })
        .filter(Boolean);
      if (!name || cols.length === 0) {
        actionError.value = t("memSchemaInvalid");
        return;
      }
      const expectedRev = Number.isInteger(schemaBaseRevision.value)
        ? schemaBaseRevision.value
        : currentRevision.value;
      const payload = {
        expectedRevision: expectedRev,
        op: isCreate ? "create_table" : "update_table",
        name,
        description: String(schemaDescription.value || "").trim(),
        enabled: Boolean(schemaEnabled.value),
        columns: cols,
      };
      if (!isCreate) {
        payload.tableId = schemaTableId.value;
      }
      try {
        const res = await runMutation(
          () => props.saveTableSchema(payload),
          isCreate ? "memTableCreatedToast" : "memTableUpdatedToast",
        );
        cancelSchemaForm();
        if (isCreate && res?.memoryTables?.tables?.length) {
          const lastTbl = res.memoryTables.tables[res.memoryTables.tables.length - 1];
          if (lastTbl && lastTbl.id) selectedTableId.value = lastTbl.id;
        }
      } catch (_err) {
        // Error surfaced in actionError; keep draft closed only if revision conflicted? Keep open so user sees conflict or re-open on latest.
      }
    }

    async function toggleActiveTableEnabled(ev) {
      const tbl = activeTable.value;
      if (!tbl || controlsLocked.value) return;
      const nextEnabled = Boolean(ev?.target?.checked);
      try {
        await runMutation(
          () =>
            props.saveTableSchema({
              expectedRevision: currentRevision.value,
              op: "update_table",
              tableId: tbl.id,
              enabled: nextEnabled,
            }),
          "memTableUpdatedToast",
        );
      } catch (_err) {
        // Error surfaced in actionError.
      }
    }

    async function handleDeleteActiveTable() {
      const targetTableId = schemaMode.value === "edit" ? schemaTableId.value : activeTable.value?.id;
      if (!targetTableId || controlsLocked.value) return;
      const expectedRev =
        schemaMode.value === "edit" && Number.isInteger(schemaBaseRevision.value)
          ? schemaBaseRevision.value
          : currentRevision.value;
      try {
        await runMutation(
          () =>
            props.saveTableSchema({
              expectedRevision: expectedRev,
              op: "delete_table",
              tableId: targetTableId,
            }),
          "memTableDeletedToast",
        );
        cancelSchemaForm();
      } catch (_err) {
        // Error surfaced in actionError.
      }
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
      addRowScopeKey.value = String(props.scopeKey || "");
      addRowTableId.value = tbl.id;
      addRowBaseRevision.value = currentRevision.value;
      addRowColumnIds.value = colIds;
      newRowCells.value = cells;
      addingRow.value = true;
      actionError.value = "";
    }

    async function commitAddRow() {
      if (!addingRow.value || controlsLocked.value) return;
      if (addRowScopeKey.value !== String(props.scopeKey || "") || !addRowTableId.value) {
        addingRow.value = false;
        actionError.value = t("memRevisionConflict");
        return;
      }
      const cells = {};
      let hasAny = false;
      for (const colId of addRowColumnIds.value) {
        const val = String(newRowCells.value[colId] ?? "");
        if (val.trim()) hasAny = true;
        cells[colId] = val;
      }
      if (!hasAny) {
        actionError.value = t("memRowEmptyError");
        return;
      }
      const expectedRev = Number.isInteger(addRowBaseRevision.value)
        ? addRowBaseRevision.value
        : currentRevision.value;
      try {
        await runMutation(
          () =>
            props.mutateRows({
              expectedRevision: expectedRev,
              ops: [{ op: "add_row", tableId: addRowTableId.value, cells }],
            }),
          "memRowAddedToast",
        );
        addingRow.value = false;
        addRowScopeKey.value = "";
        addRowTableId.value = "";
        addRowBaseRevision.value = null;
        addRowColumnIds.value = [];
      } catch (_err) {
        // Error surfaced in actionError.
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
      editRowScopeKey.value = String(props.scopeKey || "");
      editRowTableId.value = tbl.id;
      editRowBaseRevision.value = currentRevision.value;
      editRowColumnIds.value = colIds;
      editRowCells.value = cells;
      editingRowId.value = row.id;
      actionError.value = "";
    }

    function cancelEditRow() {
      editingRowId.value = "";
      editRowScopeKey.value = "";
      editRowTableId.value = "";
      editRowBaseRevision.value = null;
      editRowColumnIds.value = [];
    }

    async function commitEditRow(row) {
      if (!editingRowId.value || controlsLocked.value) return;
      const targetRowId = editingRowId.value;
      if (
        editRowScopeKey.value !== String(props.scopeKey || "") ||
        !editRowTableId.value ||
        (row && row.id && row.id !== targetRowId)
      ) {
        cancelEditRow();
        actionError.value = t("memRevisionConflict");
        return;
      }
      const cells = {};
      for (const colId of editRowColumnIds.value) {
        cells[colId] = String(editRowCells.value[colId] ?? "");
      }
      const expectedRev = Number.isInteger(editRowBaseRevision.value)
        ? editRowBaseRevision.value
        : currentRevision.value;
      try {
        await runMutation(
          () =>
            props.mutateRows({
              expectedRevision: expectedRev,
              ops: [
                {
                  op: "update_row",
                  tableId: editRowTableId.value,
                  rowId: targetRowId,
                  cells,
                },
              ],
            }),
          "memRowUpdatedToast",
        );
        cancelEditRow();
      } catch (_err) {
        // Error surfaced in actionError.
      }
    }

    async function toggleRowArchived(row) {
      const tbl = activeTable.value;
      if (!tbl || !row || controlsLocked.value) return;
      try {
        await runMutation(
          () =>
            props.mutateRows({
              expectedRevision: currentRevision.value,
              ops: [
                {
                  op: "update_row",
                  tableId: tbl.id,
                  rowId: row.id,
                  archived: !row.archived,
                },
              ],
            }),
          "memRowUpdatedToast",
        );
      } catch (_err) {
        // Error surfaced in actionError.
      }
    }

    async function handleDeleteRow(row) {
      const tbl = activeTable.value;
      if (!tbl || !row || controlsLocked.value) return;
      try {
        await runMutation(
          () =>
            props.mutateRows({
              expectedRevision: currentRevision.value,
              ops: [{ op: "delete_row", tableId: tbl.id, rowId: row.id }],
            }),
          "memRowDeletedToast",
        );
        if (editingRowId.value === row.id) editingRowId.value = "";
        if (archiveTargetRow.value?.rowId === row.id) closeArchiveForm();
      } catch (_err) {
        // Error surfaced in actionError.
      }
    }

    function openArchiveForm(row) {
      const tbl = activeTable.value;
      if (!tbl || !row) return;
      // If an unconfirmed archive operation is still pending in this scope (even across a remount),
      // restore it directly instead of minting a fresh requestId that could duplicate a library write.
      if (restorePendingArchiveForCurrentScope()) {
        return;
      }
      if (controlsLocked.value) return;

      const curScope = String(props.scopeKey || "");
      const baseRev = currentRevision.value;
      archiveTargetRow.value = {
        scopeKey: curScope,
        tableId: tbl.id,
        rowId: row.id,
        baseRevision: baseRev,
      };
      const draft = buildArchiveDraftFromRow(tbl, row);
      if (props.catalogWorldbooks.length > 0) {
        draft.worldbookId = props.catalogWorldbooks[0].id || "";
      }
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

    function closeArchiveForm() {
      // Do not allow closing/discarding an archive while controls are locked, its RPC is in flight,
      // or it is awaiting exact-ID replay after an uncertain delivery; doing so could duplicate writes.
      if (controlsLocked.value || archiveInFlight.value || archiveCanReplaySameId.value) {
        return;
      }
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
      // Explicit escape hatch when SDK drops an error status code on a definite rejection
      // or the user confirms they checked the library/session and wants to exit replay mode.
      if (archiveInFlight.value || controlsLocked.value) return;
      writeScopePendingArchive(props.scopeKey, null);
      forceClearArchiveForm();
      if (typeof props.onLibraryMutated === "function") {
        void props.onLibraryMutated();
      }
      await loadTables();
    }

    function snapshotPendingArchive(opts) {
      if (!archiveTargetRow.value || !archiveDraft.value || !archiveFrozenPayload.value) return;
      const scopeKeyStr = archiveTargetRow.value.scopeKey;
      writeScopePendingArchive(scopeKeyStr, {
        scopeKey: scopeKeyStr,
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
      // Never parse warning strings. Prefer the single backend boolean contract `replayable`;
      // fall back conservatively only when an older payload omits `replayable`.
      if (typeof res.replayable === "boolean") {
        return res.replayable;
      }
      return (
        res.libraryWritten === true &&
        res.sessionUpdated === false &&
        res.alreadyArchived !== true &&
        res.state === null &&
        res.memoryTables === null
      );
    }

    function onArchiveDraftMutated() {
      // Once an archive payload has been dispatched and frozen for idempotent replay or terminal partial notice,
      // inputs are locked to prevent parameter mismatch or duplicate library writes.
    }

    async function submitArchive(isReplay) {
      if (controlsLocked.value || !archiveTargetRow.value || !archiveDraft.value) return;
      if (archivePartialTerminal.value) {
        // Terminal partial receipt is immutable on the backend; do not loop replay.
        return;
      }
      if (archiveInFlight.value) {
        // Already in flight (possibly from a prior mounted instance); wait for completion.
        return;
      }
      const scopeSnap = String(props.scopeKey || "");
      const genSnap = scopeGen;
      if (archiveTargetRow.value.scopeKey !== scopeSnap) {
        forceClearArchiveForm();
        actionError.value = t("memRevisionConflict");
        return;
      }

      let payloadToSend = null;
      if (archiveFrozenPayload.value) {
        // Any retry after an uncertain transport failure or unconfirmed session write
        // MUST replay the exact frozen payload (same requestId, expectedRevision, and fields).
        payloadToSend = archiveFrozenPayload.value;
      } else {
        const expectedRev = Number.isInteger(archiveExpectedRevision.value)
          ? archiveExpectedRevision.value
          : currentRevision.value;
        const reqId = archiveRequestId.value || `arch-${Date.now()}-${++archiveIdSeq}`;
        archiveRequestId.value = reqId;
        archiveExpectedRevision.value = expectedRev;

        const built = buildArchivePayload(archiveDraft.value, {
          expectedRevision: expectedRev,
          requestId: reqId,
          tableId: archiveTargetRow.value.tableId,
          rowId: archiveTargetRow.value.rowId,
        });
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
      snapshotPendingArchive({
        inFlight: true,
        canReplay: true,
        partialTerminal: false,
        error: "",
        warning: "",
      });
      try {
        const res = await props.archiveRow(payloadToSend);
        if (isUnmounted.value || genSnap !== scopeGen || String(props.scopeKey || "") !== scopeSnap) {
          const stored = readScopePendingArchive(scopeSnap);
          if (stored && stored.requestId === payloadToSend.requestId) {
            if (res && typeof res === "object" && !(res.libraryWritten && res.sessionUpdated === false && isPartialResponseReplayable(res))) {
              // Confirmed terminal outcome for the background/unmounted scope; clear its pending entry.
              writeScopePendingArchive(scopeSnap, null);
            } else {
              writeScopePendingArchive(scopeSnap, {
                ...stored,
                inFlight: false,
                canReplay: true,
                warning: (res && typeof res === "object" && res.warning) || t("memArchiveUncertainWarning"),
              });
            }
          }
          return;
        }
        if (!res || typeof res !== "object") {
          // Uncertain delivery (null/empty response without scope change): allow exact frozen replay only.
          archiveCanReplaySameId.value = true;
          archivePartialTerminal.value = false;
          actionWarning.value = t("memArchiveUncertainWarning");
          snapshotPendingArchive({
            inFlight: false,
            canReplay: true,
            partialTerminal: false,
            error: "",
            warning: actionWarning.value,
          });
          return;
        }
        if (res.memoryTables && typeof res.memoryTables === "object") {
          const applied = applyFullPayload(res.memoryTables);
          if (applied) {
            loadSeq += 1;
          }
        }
        if (
          (payloadToSend.target === "library_new" || payloadToSend.target === "library_append") &&
          res.libraryWritten &&
          typeof props.onLibraryMutated === "function"
        ) {
          void props.onLibraryMutated();
        }
        if (res.libraryWritten && res.sessionUpdated === false) {
          if (isPartialResponseReplayable(res)) {
            // Library committed, but session write/notification failed before a terminal receipt
            // was saved (explicit replayable=true). Keep frozen payload and allow exact-ID replay.
            archiveInFlight.value = false;
            archiveCanReplaySameId.value = true;
            archivePartialTerminal.value = false;
            actionWarning.value = res.warning || t("memArchiveUncertainWarning");
            snapshotPendingArchive({
              inFlight: false,
              canReplay: true,
              partialTerminal: false,
              error: "",
              warning: actionWarning.value,
            });
            return;
          }
          // Backend permanently persisted the partial archive receipt (replayable=false); replaying
          // will only return alreadyArchived:true without modifying the session. Surface terminal
          // guidance and offer Refresh & Close instead of looping replay or minting a duplicate write.
          archiveInFlight.value = false;
          archiveCanReplaySameId.value = false;
          archivePartialTerminal.value = true;
          writeScopePendingArchive(scopeSnap, null);
          actionWarning.value = res.warning || t("memArchivePartialWarning");
          return;
        }
        if (res.warning) {
          actionWarning.value = res.warning;
        }
        actionStatus.value = res.alreadyArchived
          ? t("memArchiveAlreadyToast", { name: res.worldbookRef?.name || "" })
          : t("memArchiveSuccessToast", { name: res.worldbookRef?.name || "" });
        writeScopePendingArchive(scopeSnap, null);
        forceClearArchiveForm();
      } catch (err) {
        const definitePreWrite = isRevisionConflictError(err) || isDefinitePreWriteRejection(err);
        if (isUnmounted.value || genSnap !== scopeGen || String(props.scopeKey || "") !== scopeSnap) {
          const stored = readScopePendingArchive(scopeSnap);
          if (stored && stored.requestId === payloadToSend.requestId) {
            if (definitePreWrite) {
              writeScopePendingArchive(scopeSnap, null);
            } else {
              writeScopePendingArchive(scopeSnap, {
                ...stored,
                inFlight: false,
                canReplay: true,
                error: err?.message || String(err),
              });
            }
          }
          return;
        }
        if (isRevisionConflictError(err)) {
          // Definite pre-write rejection on revision mismatch: unfreeze and refresh tables.
          archiveFrozenPayload.value = null;
          archiveCanReplaySameId.value = false;
          archivePartialTerminal.value = false;
          writeScopePendingArchive(scopeSnap, null);
          await loadTables();
          archiveError.value = t("memRevisionConflict");
        } else if (isDefinitePreWriteRejection(err)) {
          // Definite pre-write rejection (e.g. HTTP 400/404/422, deleted worldbook, invalid args):
          // unfreeze so the user can fix parameters or cancel without being stuck in replay mode.
          archiveFrozenPayload.value = null;
          archiveCanReplaySameId.value = false;
          archivePartialTerminal.value = false;
          writeScopePendingArchive(scopeSnap, null);
          if (typeof props.onLibraryMutated === "function") {
            void props.onLibraryMutated();
          }
          archiveError.value = err?.message || String(err);
        } else {
          // Transport timeout / dropped response / ambiguous failure without definite 4xx status:
          // keep frozen payload for exact-ID replay and expose explicit Discard & Refresh escape hatch.
          archiveInFlight.value = false;
          archiveCanReplaySameId.value = true;
          archivePartialTerminal.value = false;
          archiveError.value = err?.message || String(err);
          snapshotPendingArchive({
            inFlight: false,
            canReplay: true,
            partialTerminal: false,
            error: archiveError.value,
            warning: "",
          });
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

    function rowSecondaryCols(tbl) {
      const cols = Array.isArray(tbl?.columns) ? tbl.columns : [];
      return cols.slice(1);
    }

    return {
      t,
      expanded,
      wideModalOpen,
      loading,
      loadError,
      actionBusy,
      actionError,
      actionStatus,
      actionWarning,
      fullTables,
      selectedTableId,
      activeTable,
      visibleRows,
      archivedCountInActiveTable,
      showArchived,
      headerTableCount,
      headerActiveRows,
      autoMode,
      autoMemoryInterval,
      autoIntervalPresets: AUTO_MEMORY_INTERVAL_PRESETS,
      customIntervalDraft,
      forkSupported,
      effectiveLastAttempt,
      canRetryFork,
      controlsLocked,
      addingRow,
      newRowCells,
      editingRowId,
      editRowCells,
      schemaMode,
      schemaName,
      schemaDescription,
      schemaEnabled,
      schemaColumns,
      archiveTargetRow,
      archiveDraft,
      archiveError,
      archiveFrozenPayload,
      archiveInFlight,
      archiveCanReplaySameId,
      archivePartialTerminal,
      archiveCancelDisabled,
      pendingUnconfirmedArchive,
      loadTables,
      selectTable,
      toggleExpanded,
      openWideModal,
      closeWideModal,
      handleInitDefaults,
      handleAutoModeChange,
      handleAutoMemoryIntervalChange,
      handleRetryFork,
      openCreateTableForm,
      openEditTableForm,
      cancelSchemaForm,
      addSchemaColumn,
      removeSchemaColumn,
      commitSchemaForm,
      toggleActiveTableEnabled,
      handleDeleteActiveTable,
      openAddRowForm,
      commitAddRow,
      startEditRow,
      cancelEditRow,
      commitEditRow,
      toggleRowArchived,
      handleDeleteRow,
      openArchiveForm,
      closeArchiveForm,
      refreshAndCloseArchiveForm,
      discardPendingArchiveAndRefresh,
      onArchiveDraftMutated,
      submitArchive,
      rowPrimaryTitle,
      rowSecondaryCols,
    };
  },
  template: `
    <section
      class="ktrp-card-box ktrp-mem-panel"
      :aria-busy="loading || actionBusy"
      data-testid="kt-rp-memory-tables-panel"
    >
      <div class="ktrp-row-between ktrp-mem-head">
        <div class="ktrp-inline-actions ktrp-mem-head-summary">
          <strong class="ktrp-box-head">{{ t('memTablesTitle') }}</strong>
          <span class="ktrp-chip" data-testid="kt-rp-mem-table-count">
            {{ t('memTablesCountChip', { count: headerTableCount }) }}
          </span>
          <span class="ktrp-chip ktrp-chip--accent" data-testid="kt-rp-mem-active-rows">
            {{ t('memActiveRowsChip', { count: headerActiveRows }) }}
          </span>
        </div>

        <div class="ktrp-inline-actions">
          <ActionButton
            v-if="expanded && fullTables.length"
            size="sm"
            variant="ghost"
            :disabled="loading"
            data-testid="kt-rp-mem-wide-btn"
            @click="openWideModal"
          >
            {{ t('memWideViewBtn') }}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="ghost"
            :aria-expanded="String(expanded)"
            data-testid="kt-rp-mem-toggle-btn"
            @click="toggleExpanded"
          >
            {{ expanded ? t('collapseFieldBtn') : t('expandFieldBtn') }}
          </ActionButton>
        </div>
      </div>

      <div v-if="expanded" class="ktrp-mem-body" data-testid="kt-rp-mem-body">
        <!-- Mode switch & global actions -->
        <div class="ktrp-mvu-toolbar">
          <div class="ktrp-mvu-segmented" role="group" :aria-label="t('memAutoModeLabel')">
            <button
              type="button"
              class="ktrp-mvu-seg-btn"
              :class="{ 'is-active': autoMode === 'inline' }"
              :disabled="controlsLocked"
              data-testid="kt-rp-mem-mode-inline"
              @click="handleAutoModeChange('inline')"
            >
              {{ t('mvuSettleInline') }}
            </button>
            <button
              type="button"
              class="ktrp-mvu-seg-btn"
              :class="{ 'is-active': autoMode === 'fork' }"
              :disabled="controlsLocked || !forkSupported"
              :title="!forkSupported ? t('mvuForkUnsupportedHint') : t('memAutoForkHint')"
              data-testid="kt-rp-mem-mode-fork"
              @click="handleAutoModeChange('fork')"
            >
              {{ t('memAutoFork') }}
            </button>
          </div>
          <div class="ktrp-inline-actions">
            <ActionButton
              size="sm"
              variant="ghost"
              :disabled="controlsLocked"
              data-testid="kt-rp-mem-new-table-btn"
              @click="openCreateTableForm"
            >
              + {{ t('memNewTableBtn') }}
            </ActionButton>
          </div>
        </div>

        <div
          v-if="autoMode === 'fork'"
          class="ktrp-sub-card ktrp-mem-interval-bar"
          data-testid="kt-rp-mem-interval-bar"
        >
          <div class="ktrp-row-between">
            <span class="ktrp-label">{{ t('memAutoIntervalLabel') }}</span>
            <div class="ktrp-inline-actions">
              <div
                class="ktrp-mvu-segmented"
                role="group"
                :aria-label="t('memAutoIntervalLabel')"
                data-testid="kt-rp-mem-interval-presets"
              >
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
                  {{
                    presetVal === 0
                      ? t('memAutoIntervalOff')
                      : presetVal === 1
                        ? t('memAutoIntervalEveryTurn')
                        : t('memAutoIntervalEveryN', { count: presetVal })
                  }}
                </button>
              </div>
              <input
                v-model="customIntervalDraft"
                type="number"
                min="0"
                max="100"
                step="1"
                class="ktrp-input ktrp-mem-interval-input"
                :disabled="controlsLocked"
                :aria-label="t('memAutoIntervalCustomLabel')"
                data-testid="kt-rp-mem-interval-custom-input"
              />
              <ActionButton
                size="sm"
                variant="ghost"
                :disabled="controlsLocked"
                data-testid="kt-rp-mem-interval-apply-btn"
                @click="handleAutoMemoryIntervalChange(customIntervalDraft)"
              >
                {{ t('memAutoIntervalApplyBtn') }}
              </ActionButton>
            </div>
          </div>
          <p class="ktrp-muted ktrp-director-hint">{{ t('memAutoIntervalHint') }}</p>
        </div>

        <!-- Fork / attempt failure banner -->
        <div
          v-if="effectiveLastAttempt && effectiveLastAttempt.ok === false"
          class="ktrp-banner ktrp-banner--error"
          role="alert"
          data-testid="kt-rp-mem-attempt-error"
        >
          <span>
            <strong>{{ t('memLastAttemptFailed', { source: effectiveLastAttempt.source || '--' }) }}</strong>
            {{ effectiveLastAttempt.error }}
          </span>
          <ActionButton
            v-if="canRetryFork"
            size="sm"
            :disabled="controlsLocked || !runtimeActive"
            data-testid="kt-rp-mem-retry-fork-btn"
            @click="handleRetryFork"
          >
            {{ t('memRetryForkBtn') }}
          </ActionButton>
        </div>

        <div
          v-if="actionError || loadError"
          class="ktrp-banner ktrp-banner--error"
          role="alert"
          data-testid="kt-rp-mem-error"
        >
          <span>{{ actionError || loadError }}</span>
          <ActionButton size="sm" variant="ghost" @click="loadTables">{{ t('refresh') }}</ActionButton>
        </div>

        <div
          v-if="actionWarning"
          class="ktrp-banner ktrp-banner--info"
          role="status"
          data-testid="kt-rp-mem-warning"
        >
          <span>{{ actionWarning }}</span>
        </div>

        <p v-if="actionStatus" class="ktrp-muted" role="status" data-testid="kt-rp-mem-status">
          {{ actionStatus }}
        </p>

        <!-- Schema create / edit form -->
        <div v-if="schemaMode" class="ktrp-sub-card ktrp-mem-schema-form" data-testid="kt-rp-mem-schema-form">
          <div class="ktrp-box-head">
            {{ schemaMode === 'create' ? t('memCreateTableTitle') : t('memEditTableTitle') }}
          </div>
          <input
            v-model="schemaName"
            type="text"
            class="ktrp-input"
            :placeholder="t('memTableNamePlaceholder')"
            :disabled="controlsLocked"
            data-testid="kt-rp-mem-schema-name"
          />
          <input
            v-model="schemaDescription"
            type="text"
            class="ktrp-input"
            :placeholder="t('memTableDescPlaceholder')"
            :disabled="controlsLocked"
          />
          <label class="ktrp-mvu-option">
            <input v-model="schemaEnabled" type="checkbox" :disabled="controlsLocked" />
            <span>{{ t('memTableEnabledLabel') }}</span>
          </label>
          <div class="ktrp-mem-schema-cols">
            <span class="ktrp-label">{{ t('memColumnsLabel') }}</span>
            <div v-for="(col, idx) in schemaColumns" :key="col.id || ('new-' + idx)" class="ktrp-inline-add">
              <input
                v-model="col.label"
                type="text"
                class="ktrp-input"
                :placeholder="t('memColumnLabelPlaceholder', { index: idx + 1 })"
                :disabled="controlsLocked"
                :data-testid="'kt-rp-mem-schema-col-' + idx"
              />
              <button
                type="button"
                class="ktrp-mvu-icon-btn is-danger"
                :disabled="controlsLocked || schemaColumns.length <= 1"
                @click="removeSchemaColumn(idx)"
              >
                {{ t('editorRemoveItem') }}
              </button>
            </div>
            <button
              type="button"
              class="ktrp-mvu-icon-btn"
              :disabled="controlsLocked || schemaColumns.length >= 12"
              data-testid="kt-rp-mem-schema-add-col"
              @click="addSchemaColumn"
            >
              + {{ t('memAddColumnBtn') }}
            </button>
          </div>
          <div class="ktrp-row-between">
            <ActionButton
              v-if="schemaMode === 'edit'"
              size="sm"
              variant="danger"
              :disabled="controlsLocked"
              data-testid="kt-rp-mem-delete-table-btn"
              @click="handleDeleteActiveTable"
            >
              {{ t('memDeleteTableBtn') }}
            </ActionButton>
            <span v-else />
            <div class="ktrp-inline-actions">
              <ActionButton size="sm" variant="ghost" :disabled="controlsLocked" @click="cancelSchemaForm">
                {{ t('editorCancelBtn') }}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                :disabled="controlsLocked"
                data-testid="kt-rp-mem-schema-save-btn"
                @click="commitSchemaForm"
              >
                {{ t('mvuEditApplyBtn') }}
              </ActionButton>
            </div>
          </div>
        </div>

        <!-- Empty state: one-click init 4 templates or create custom -->
        <div v-if="loading && fullTables.length === 0" class="ktrp-muted" role="status">
          {{ t('loading') }}
        </div>
        <div
          v-else-if="fullTables.length === 0"
          class="ktrp-sub-card ktrp-mem-empty"
          data-testid="kt-rp-mem-empty"
        >
          <p class="ktrp-muted">{{ t('memEmptyHint') }}</p>
          <div class="ktrp-inline-actions">
            <ActionButton
              size="sm"
              variant="primary"
              :disabled="controlsLocked"
              data-testid="kt-rp-mem-init-defaults-btn"
              @click="handleInitDefaults"
            >
              {{ t('memInitDefaultsBtn') }}
            </ActionButton>
            <ActionButton
              size="sm"
              :disabled="controlsLocked"
              @click="openCreateTableForm"
            >
              {{ t('memNewTableBtn') }}
            </ActionButton>
          </div>
        </div>

        <!-- Tables tab strip + active table card list -->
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
              <label class="ktrp-mvu-option">
                <input
                  type="checkbox"
                  :checked="activeTable.enabled"
                  :disabled="controlsLocked"
                  data-testid="kt-rp-mem-table-enabled-checkbox"
                  @change="toggleActiveTableEnabled"
                />
                <span>{{ t('memTableInjectEnabled') }}</span>
              </label>
              <div class="ktrp-inline-actions">
                <button
                  type="button"
                  class="ktrp-mvu-icon-btn"
                  :disabled="controlsLocked"
                  data-testid="kt-rp-mem-edit-schema-btn"
                  @click="openEditTableForm"
                >
                  {{ t('memEditColumnsBtn') }}
                </button>
                <button
                  type="button"
                  class="ktrp-mvu-icon-btn"
                  :disabled="controlsLocked"
                  data-testid="kt-rp-mem-add-row-btn"
                  @click="openAddRowForm"
                >
                  + {{ t('memAddRowBtn') }}
                </button>
              </div>
            </div>

            <label v-if="archivedCountInActiveTable > 0" class="ktrp-mvu-option ktrp-mem-archived-toggle">
              <input
                v-model="showArchived"
                type="checkbox"
                data-testid="kt-rp-mem-show-archived"
              />
              <span>{{ t('memShowArchivedLabel', { count: archivedCountInActiveTable }) }}</span>
            </label>

            <!-- Inline Add Row form -->
            <div v-if="addingRow" class="ktrp-sub-card ktrp-mem-row-form" data-testid="kt-rp-mem-add-row-form">
              <div v-for="col in activeTable.columns" :key="col.id" class="ktrp-mem-cell-field">
                <label class="ktrp-label">{{ col.label }}</label>
                <input
                  v-model="newRowCells[col.id]"
                  type="text"
                  class="ktrp-input"
                  :disabled="controlsLocked"
                  :data-testid="'kt-rp-mem-new-cell-' + col.id"
                  @keyup.enter="commitAddRow"
                />
              </div>
              <div class="ktrp-row-end">
                <ActionButton size="sm" variant="ghost" :disabled="controlsLocked" @click="addingRow = false">
                  {{ t('editorCancelBtn') }}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="primary"
                  :disabled="controlsLocked"
                  data-testid="kt-rp-mem-save-new-row-btn"
                  @click="commitAddRow"
                >
                  {{ t('editorAddBtn') }}
                </ActionButton>
              </div>
            </div>

            <!-- Compact Row Cards for narrow dock -->
            <div v-if="visibleRows.length" class="ktrp-mem-row-list" data-testid="kt-rp-mem-row-list">
              <div
                v-for="row in visibleRows"
                :key="row.id"
                class="ktrp-mem-row-card"
                :class="{ 'is-archived': row.archived }"
                :data-testid="'kt-rp-mem-row-' + row.id"
              >
                <template v-if="editingRowId === row.id">
                  <div class="ktrp-mem-row-form">
                    <div v-for="col in activeTable.columns" :key="col.id" class="ktrp-mem-cell-field">
                      <label class="ktrp-label">{{ col.label }}</label>
                      <input
                        v-model="editRowCells[col.id]"
                        type="text"
                        class="ktrp-input"
                        :disabled="controlsLocked"
                        @keyup.enter="commitEditRow(row)"
                      />
                    </div>
                    <div class="ktrp-row-end">
                      <ActionButton size="sm" variant="ghost" :disabled="controlsLocked" @click="cancelEditRow">
                        {{ t('editorCancelBtn') }}
                      </ActionButton>
                      <ActionButton size="sm" variant="primary" :disabled="controlsLocked" @click="commitEditRow(row)">
                        {{ t('mvuEditApplyBtn') }}
                      </ActionButton>
                    </div>
                  </div>
                </template>

                <template v-else>
                  <div class="ktrp-row-between">
                    <strong class="ktrp-mem-row-title">{{ rowPrimaryTitle(activeTable, row) }}</strong>
                    <span v-if="row.archived" class="ktrp-chip">{{ t('memArchivedBadge') }}</span>
                  </div>
                  <dl v-if="rowSecondaryCols(activeTable).length" class="ktrp-mem-row-kv">
                    <div
                      v-for="col in rowSecondaryCols(activeTable)"
                      :key="col.id"
                      class="ktrp-mem-row-kv-pair"
                    >
                      <dt>{{ col.label }}</dt>
                      <dd>{{ row.cells?.[col.id] || t('stateFieldEmpty') }}</dd>
                    </div>
                  </dl>
                  <div class="ktrp-inline-actions ktrp-mem-row-actions">
                    <button
                      type="button"
                      class="ktrp-mvu-icon-btn"
                      :disabled="controlsLocked"
                      :data-testid="'kt-rp-mem-row-edit-' + row.id"
                      @click="startEditRow(row)"
                    >
                      {{ t('mvuEditBtn') }}
                    </button>
                    <button
                      type="button"
                      class="ktrp-mvu-icon-btn"
                      :disabled="controlsLocked"
                      :data-testid="'kt-rp-mem-row-archive-' + row.id"
                      @click="openArchiveForm(row)"
                    >
                      {{ t('memArchiveBtn') }}
                    </button>
                    <button
                      v-if="row.archived"
                      type="button"
                      class="ktrp-mvu-icon-btn"
                      :disabled="controlsLocked"
                      @click="toggleRowArchived(row)"
                    >
                      {{ t('memUnarchiveBtn') }}
                    </button>
                    <button
                      type="button"
                      class="ktrp-mvu-icon-btn is-danger"
                      :disabled="controlsLocked"
                      :data-testid="'kt-rp-mem-row-delete-' + row.id"
                      @click="handleDeleteRow(row)"
                    >
                      {{ t('editorRemoveItem') }}
                    </button>
                  </div>
                </template>
              </div>
            </div>
            <p v-else class="ktrp-muted" data-testid="kt-rp-mem-no-rows">
              {{ t('memNoRows') }}
            </p>
          </template>
        </template>

        <!-- One-Click Archive to Worldbook (Memory Books) micro-form -->
        <div
          v-if="archiveTargetRow && archiveDraft"
          class="ktrp-sub-card ktrp-mem-archive-form"
          data-testid="kt-rp-mem-archive-form"
        >
          <div class="ktrp-row-between">
            <strong class="ktrp-box-head">{{ t('memArchiveTitle') }}</strong>
            <button
              type="button"
              class="ktrp-mvu-icon-btn"
              :disabled="archiveCancelDisabled"
              data-testid="kt-rp-mem-archive-cancel-btn"
              @click="closeArchiveForm"
            >
              {{ t('editorCancelBtn') }}
            </button>
          </div>
          <p class="ktrp-muted ktrp-director-hint">{{ t('memArchiveScopeHint') }}</p>

          <div class="ktrp-mem-cell-field">
            <label class="ktrp-label">{{ t('memArchiveEntryNameLabel') }}</label>
            <input
              v-model="archiveDraft.entryName"
              type="text"
              class="ktrp-input"
              :disabled="controlsLocked || archiveCanReplaySameId || archivePartialTerminal"
              data-testid="kt-rp-mem-archive-entry-name"
              @input="onArchiveDraftMutated"
            />
          </div>

          <div class="ktrp-mem-cell-field">
            <label class="ktrp-label">{{ t('memArchiveKeysLabel') }}</label>
            <input
              v-model="archiveDraft.keysText"
              type="text"
              class="ktrp-input"
              :placeholder="t('memArchiveKeysPlaceholder')"
              :disabled="controlsLocked || archiveCanReplaySameId || archivePartialTerminal"
              data-testid="kt-rp-mem-archive-keys"
              @input="onArchiveDraftMutated"
            />
          </div>

          <div class="ktrp-mem-cell-field">
            <label class="ktrp-label">{{ t('memArchiveContentLabel') }}</label>
            <textarea
              v-model="archiveDraft.content"
              class="ktrp-textarea"
              rows="3"
              :disabled="controlsLocked || archiveCanReplaySameId || archivePartialTerminal"
              data-testid="kt-rp-mem-archive-content"
              @input="onArchiveDraftMutated"
            />
          </div>

          <label class="ktrp-mvu-option">
            <input
              v-model="archiveDraft.constant"
              type="checkbox"
              :disabled="controlsLocked || archiveCanReplaySameId || archivePartialTerminal"
              data-testid="kt-rp-mem-archive-constant"
              @change="onArchiveDraftMutated"
            />
            <span>{{ t('memArchiveConstantLabel') }}</span>
          </label>

          <div class="ktrp-mem-cell-field">
            <label class="ktrp-label">{{ t('memArchiveTargetLabel') }}</label>
            <select
              v-model="archiveDraft.target"
              class="ktrp-select"
              :disabled="controlsLocked || archiveCanReplaySameId || archivePartialTerminal"
              data-testid="kt-rp-mem-archive-target"
              @change="onArchiveDraftMutated"
            >
              <option value="session_snapshot">{{ t('memArchiveTargetSession') }}</option>
              <option value="library_append">{{ t('memArchiveTargetLibraryAppend') }}</option>
              <option value="library_new">{{ t('memArchiveTargetLibraryNew') }}</option>
            </select>
          </div>

          <div v-if="archiveDraft.target === 'library_append'" class="ktrp-mem-cell-field">
            <select
              v-model="archiveDraft.worldbookId"
              class="ktrp-select"
              :disabled="controlsLocked || archiveCanReplaySameId || archivePartialTerminal"
              data-testid="kt-rp-mem-archive-wb-select"
              @change="onArchiveDraftMutated"
            >
              <option value="">{{ t('memArchiveSelectWorldbookPlaceholder') }}</option>
              <option v-for="wb in catalogWorldbooks" :key="wb.id" :value="wb.id">
                {{ wb.name }}
              </option>
            </select>
          </div>

          <div v-if="archiveDraft.target === 'library_new'" class="ktrp-mem-cell-field">
            <input
              v-model="archiveDraft.newWorldbookName"
              type="text"
              class="ktrp-input"
              :placeholder="t('memArchiveNewWorldbookPlaceholder')"
              :disabled="controlsLocked || archiveCanReplaySameId || archivePartialTerminal"
              data-testid="kt-rp-mem-archive-new-wb-name"
              @input="onArchiveDraftMutated"
            />
          </div>

          <label v-if="archiveDraft.target !== 'session_snapshot'" class="ktrp-mvu-option">
            <input
              v-model="archiveDraft.bindToSession"
              type="checkbox"
              :disabled="controlsLocked || archiveCanReplaySameId || archivePartialTerminal"
              data-testid="kt-rp-mem-archive-bind"
              @change="onArchiveDraftMutated"
            />
            <span>{{ t('memArchiveBindToSessionLabel') }}</span>
          </label>

          <div class="ktrp-mem-cell-field">
            <label class="ktrp-label">{{ t('memArchivePostActionLabel') }}</label>
            <select
              v-model="archiveDraft.postAction"
              class="ktrp-select"
              :disabled="controlsLocked || archiveCanReplaySameId || archivePartialTerminal"
              data-testid="kt-rp-mem-archive-post-action"
              @change="onArchiveDraftMutated"
            >
              <option value="mark_archived">{{ t('memArchivePostMark') }}</option>
              <option value="remove_row">{{ t('memArchivePostRemove') }}</option>
              <option value="keep">{{ t('memArchivePostKeep') }}</option>
            </select>
          </div>

          <p v-if="archiveError" class="ktrp-error-inline" role="alert" data-testid="kt-rp-mem-archive-error">
            {{ archiveError }}
          </p>

          <div class="ktrp-row-end">
            <ActionButton
              v-if="archivePartialTerminal"
              size="sm"
              variant="primary"
              :disabled="controlsLocked"
              data-testid="kt-rp-mem-archive-refresh-close-btn"
              @click="refreshAndCloseArchiveForm"
            >
              {{ t('memArchiveRefreshCloseBtn') }}
            </ActionButton>
            <template v-else-if="archiveCanReplaySameId">
              <ActionButton
                size="sm"
                variant="ghost"
                :disabled="controlsLocked || archiveInFlight"
                data-testid="kt-rp-mem-archive-discard-btn"
                @click="discardPendingArchiveAndRefresh"
              >
                {{ t('memArchiveDiscardRefreshBtn') }}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="primary"
                :disabled="controlsLocked"
                data-testid="kt-rp-mem-archive-replay-btn"
                @click="submitArchive(true)"
              >
                {{ t('memArchiveReplayBtn') }}
              </ActionButton>
            </template>
            <ActionButton
              v-else
              size="sm"
              variant="primary"
              :disabled="controlsLocked"
              data-testid="kt-rp-mem-archive-submit-btn"
              @click="submitArchive(false)"
            >
              {{ t('memArchiveConfirmBtn') }}
            </ActionButton>
          </div>
        </div>
      </div>

      <!-- Wide Spreadsheet Modal (Teleport to body for multi-column editing) -->
      <Teleport to="body">
        <div
          v-if="wideModalOpen"
          class="ktrp-mem-modal-backdrop"
          role="dialog"
          aria-modal="true"
          :aria-label="t('memWideViewTitle')"
          data-testid="kt-rp-mem-wide-modal"
          @click.self="closeWideModal"
        >
          <div class="ktrp-mem-modal-sheet">
            <header class="ktrp-row-between ktrp-mem-modal-head">
              <div class="ktrp-inline-actions">
                <strong class="ktrp-box-head">{{ t('memWideViewTitle') }}</strong>
                <span class="ktrp-chip">{{ t('memActiveRowsChip', { count: headerActiveRows }) }}</span>
              </div>
              <div class="ktrp-inline-actions">
                <ActionButton
                  size="sm"
                  variant="ghost"
                  :disabled="controlsLocked"
                  data-testid="kt-rp-mem-wide-new-table-btn"
                  @click="openCreateTableForm(); closeWideModal()"
                >
                  + {{ t('memNewTableBtn') }}
                </ActionButton>
                <ActionButton size="sm" data-testid="kt-rp-mem-wide-close-btn" @click="closeWideModal">
                  {{ t('cardWebPanelCloseBtn') }}
                </ActionButton>
              </div>
            </header>

            <p v-if="actionError" class="ktrp-error-inline" role="alert" data-testid="kt-rp-mem-wide-error">
              {{ actionError }}
            </p>
            <p v-if="actionWarning" class="ktrp-warn-banner" role="status" data-testid="kt-rp-mem-wide-warning">
              {{ actionWarning }}
            </p>
            <p v-if="actionStatus" class="ktrp-success-inline" role="status" data-testid="kt-rp-mem-wide-status">
              {{ actionStatus }}
            </p>

            <div class="ktrp-mem-tabs">
              <button
                v-for="tbl in fullTables"
                :key="'wide-' + tbl.id"
                type="button"
                class="ktrp-mem-tab"
                :class="{ 'is-active': activeTable && activeTable.id === tbl.id, 'is-disabled': !tbl.enabled }"
                @click="selectTable(tbl.id)"
              >
                <span>{{ tbl.name }}</span>
                <span class="ktrp-mem-tab-count">{{ (tbl.rows || []).filter((r) => !r.archived).length }}</span>
              </button>
            </div>

            <div v-if="activeTable" class="ktrp-mem-modal-content">
              <div class="ktrp-row-between">
                <div class="ktrp-inline-actions">
                  <label class="ktrp-mvu-option">
                    <input
                      type="checkbox"
                      :checked="activeTable.enabled"
                      :disabled="controlsLocked"
                      @change="toggleActiveTableEnabled"
                    />
                    <span>{{ t('memTableInjectEnabled') }}</span>
                  </label>
                  <label v-if="archivedCountInActiveTable > 0" class="ktrp-mvu-option">
                    <input v-model="showArchived" type="checkbox" />
                    <span>{{ t('memShowArchivedLabel', { count: archivedCountInActiveTable }) }}</span>
                  </label>
                </div>
                <div class="ktrp-inline-actions">
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    :disabled="controlsLocked"
                    data-testid="kt-rp-mem-wide-edit-schema-btn"
                    @click="openEditTableForm(); closeWideModal()"
                  >
                    {{ t('memEditColumnsBtn') }}
                  </ActionButton>
                  <ActionButton size="sm" variant="primary" :disabled="controlsLocked" @click="openAddRowForm">
                    + {{ t('memAddRowBtn') }}
                  </ActionButton>
                </div>
              </div>

              <div class="ktrp-mem-spreadsheet-wrap">
                <table class="ktrp-mem-spreadsheet" data-testid="kt-rp-mem-spreadsheet">
                  <thead>
                    <tr>
                      <th v-for="col in activeTable.columns" :key="col.id">{{ col.label }}</th>
                      <th class="ktrp-mem-col-actions">{{ t('memActionsCol') }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-if="addingRow">
                      <td v-for="col in activeTable.columns" :key="'add-' + col.id">
                        <input
                          v-model="newRowCells[col.id]"
                          type="text"
                          class="ktrp-input"
                          :disabled="controlsLocked"
                          @keyup.enter="commitAddRow"
                        />
                      </td>
                      <td class="ktrp-mem-col-actions">
                        <div class="ktrp-inline-actions">
                          <ActionButton size="sm" variant="primary" :disabled="controlsLocked" @click="commitAddRow">
                            {{ t('editorAddBtn') }}
                          </ActionButton>
                          <ActionButton size="sm" variant="ghost" :disabled="controlsLocked" @click="addingRow = false">
                            {{ t('editorCancelBtn') }}
                          </ActionButton>
                        </div>
                      </td>
                    </tr>

                    <tr
                      v-for="row in visibleRows"
                      :key="'wide-row-' + row.id"
                      :class="{ 'is-archived': row.archived }"
                    >
                      <template v-if="editingRowId === row.id">
                        <td v-for="col in activeTable.columns" :key="'edit-' + col.id">
                          <input
                            v-model="editRowCells[col.id]"
                            type="text"
                            class="ktrp-input"
                            :disabled="controlsLocked"
                            @keyup.enter="commitEditRow(row)"
                          />
                        </td>
                        <td class="ktrp-mem-col-actions">
                          <div class="ktrp-inline-actions">
                            <ActionButton size="sm" variant="primary" :disabled="controlsLocked" @click="commitEditRow(row)">
                              {{ t('mvuEditApplyBtn') }}
                            </ActionButton>
                            <ActionButton size="sm" variant="ghost" :disabled="controlsLocked" @click="cancelEditRow">
                              {{ t('editorCancelBtn') }}
                            </ActionButton>
                          </div>
                        </td>
                      </template>
                      <template v-else>
                        <td v-for="col in activeTable.columns" :key="col.id">
                          {{ row.cells?.[col.id] || t('stateFieldEmpty') }}
                        </td>
                        <td class="ktrp-mem-col-actions">
                          <div class="ktrp-inline-actions">
                            <button type="button" class="ktrp-mvu-icon-btn" :disabled="controlsLocked" @click="startEditRow(row)">
                              {{ t('mvuEditBtn') }}
                            </button>
                            <button
                              type="button"
                              class="ktrp-mvu-icon-btn"
                              :disabled="controlsLocked"
                              @click="openArchiveForm(row); closeWideModal()"
                            >
                              {{ t('memArchiveBtn') }}
                            </button>
                            <button
                              type="button"
                              class="ktrp-mvu-icon-btn is-danger"
                              :disabled="controlsLocked"
                              @click="handleDeleteRow(row)"
                            >
                              {{ t('editorRemoveItem') }}
                            </button>
                          </div>
                        </td>
                      </template>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </Teleport>
    </section>
  `,
};
