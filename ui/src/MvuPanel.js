import { computed, onMounted, ref, watch } from "vue";
import { ActionButton } from "@kohakuterrarium/ui-sdk";

import {
  MvuTreeBranch,
  buildDiffIndex,
  buildTreeFromFlatValues,
  isPlainObject,
} from "./MvuStatusBar.js";
import { useRoleplayText } from "./strings.js";

/**
 * Build an exact receipt identity key from raw ISO timestamp string, ok flag, and source.
 * Never coerces ISO timestamps via Number() or Date.parse() so microsecond-distinct
 * receipts with unchanged revision are always distinguished accurately.
 */
export function mvuAttemptReceiptKey(attempt) {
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

function compareIsoTimestamps(atA, atB) {
  const normA = normalizeUtcIsoForOrder(atA);
  const normB = normalizeUtcIsoForOrder(atB);
  if (normA === normB) return 0;
  if (!normA) return -1;
  if (!normB) return 1;
  return normA > normB ? 1 : -1;
}

/**
 * Full-featured generic MVU manager & tree editor for the role dock panel.
 * Loads the complete MVU tree on demand via `get_mvu_tree`, keeps in sync with
 * `mvu.revision`, supports inline editing, adding/deleting keys, rollback,
 * settleMode switching ("inline" | "fork"), and public path selection for Play.
 */
export const MvuPanel = {
  name: "RoleplayMvuPanel",
  components: { ActionButton, MvuTreeBranch },
  props: {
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

    const activeTab = ref("tree");
    const searchQuery = ref("");

    // Complete tree snapshot fetched on demand via get_mvu_tree
    const treeLoading = ref(false);
    const treeError = ref("");
    const fullTree = ref(null);
    const treeRevision = ref(null);
    const fullDiff = ref(null);
    const fullAttempt = ref(null);
    const fullHistoryCount = ref(null);
    const fullSettleMode = ref(null);
    const fullForkSupported = ref(null);
    const actionBusy = ref(false);
    const actionError = ref("");
    const actionStatus = ref("");
    let loadSeq = 0;

    // Public path selection state (for Play visibility & header pins)
    const draft = ref(new Map());
    const acknowledged = ref(null);
    const saving = ref(false);
    const feedback = ref("");

    const options = computed(() => (Array.isArray(props.mvu?.options) ? props.mvu.options : []));
    const selected = computed(() => new Set(Array.isArray(props.mvu?.selected) ? props.mvu.selected : []));
    const savedSelection = computed(() => acknowledged.value ?? selected.value);
    const checked = computed(() => {
      const ids = new Set(savedSelection.value);
      for (const [id, isChecked] of draft.value) {
        if (isChecked) ids.add(id);
        else ids.delete(id);
      }
      return ids;
    });
    const dirty = computed(() =>
      options.value.some(({ id }) => checked.value.has(id) !== savedSelection.value.has(id)),
    );
    const canSave = computed(() => !props.disabled && !saving.value && dirty.value);

    const currentRevision = computed(() => {
      if (Number.isInteger(treeRevision.value)) return treeRevision.value;
      if (Number.isInteger(props.mvu?.revision)) return props.mvu.revision;
      return 0;
    });

    const settleMode = computed(() => {
      const mode = fullSettleMode.value || props.mvu?.settleMode;
      return mode === "fork" ? "fork" : "inline";
    });

    const forkSupported = computed(() => {
      if (typeof fullForkSupported.value === "boolean") return fullForkSupported.value;
      if (typeof props.mvu?.forkSupported === "boolean") return props.mvu.forkSupported;
      return false;
    });

    const historyCount = computed(() => {
      if (Number.isInteger(fullHistoryCount.value) && fullHistoryCount.value >= 0) {
        return fullHistoryCount.value;
      }
      if (Number.isInteger(props.mvu?.historyCount) && props.mvu.historyCount >= 0) {
        return props.mvu.historyCount;
      }
      return 0;
    });

    const effectiveLastDiff = computed(() => {
      const a = fullDiff.value;
      const b = props.mvu?.lastDiff || null;
      if (a && b) {
        const revA = Number.isInteger(a.revision) ? a.revision : -1;
        const revB = Number.isInteger(b.revision) ? b.revision : -1;
        if (revB > revA) return b;
        return a;
      }
      return a || b;
    });
    const effectiveLastAttempt = computed(() => {
      const full = fullAttempt.value;
      const broadcast = props.mvu?.lastAttempt || null;
      if (!full) return broadcast;
      if (!broadcast) return full;
      const fullKey = mvuAttemptReceiptKey(full);
      const broadcastKey = mvuAttemptReceiptKey(broadcast);
      if (fullKey === broadcastKey) return full;
      const propRev = Number.isInteger(props.mvu?.revision) ? props.mvu.revision : -1;
      const fullRev = Number.isInteger(treeRevision.value) ? treeRevision.value : -1;
      if (fullRev > propRev) return full;
      if (propRev > fullRev) return broadcast;
      return compareIsoTimestamps(full.at, broadcast.at) > 0 ? full : broadcast;
    });

    const displayTree = computed(() => {
      if (isPlainObject(fullTree.value)) return fullTree.value;
      if (isPlainObject(props.mvu?.publicTree)) return props.mvu.publicTree;
      return buildTreeFromFlatValues(props.mvu?.values);
    });

    const topLevelCount = computed(() => Object.keys(displayTree.value || {}).length);
    const diffIndex = computed(() => buildDiffIndex(effectiveLastDiff.value));
    const controlsLocked = computed(() => Boolean(props.disabled || actionBusy.value || !props.runtimeActive));

    const canEditTree = computed(
      () => typeof props.editValue === "function" && isPlainObject(displayTree.value),
    );

    const canRetryFork = computed(
      () =>
        typeof props.retryMvuFork === "function" &&
        settleMode.value === "fork" &&
        Boolean(
          effectiveLastAttempt.value &&
            effectiveLastAttempt.value.ok === false &&
            effectiveLastAttempt.value.source === "fork",
        ),
    );

    function applyTreePayload(payload) {
      if (!payload || typeof payload !== "object") return;
      if (isPlainObject(payload.tree)) {
        fullTree.value = payload.tree;
      }
      if (Number.isInteger(payload.revision)) {
        treeRevision.value = payload.revision;
      }
      if (payload.lastDiff !== undefined) {
        fullDiff.value = payload.lastDiff;
      }
      if (payload.lastAttempt !== undefined) {
        fullAttempt.value = payload.lastAttempt;
      }
      if (Number.isInteger(payload.historyCount)) {
        fullHistoryCount.value = payload.historyCount;
      }
      if (payload.settleMode === "inline" || payload.settleMode === "fork") {
        fullSettleMode.value = payload.settleMode;
      }
      if (typeof payload.forkSupported === "boolean") {
        fullForkSupported.value = payload.forkSupported;
      }
    }

    async function loadFullTree() {
      if (typeof props.fetchTree !== "function") return;
      const seq = ++loadSeq;
      treeLoading.value = true;
      treeError.value = "";
      try {
        const res = await props.fetchTree();
        if (seq !== loadSeq) return;
        applyTreePayload(res);
      } catch (err) {
        if (seq === loadSeq) {
          treeError.value = err?.message || String(err);
        }
      } finally {
        if (seq === loadSeq) {
          treeLoading.value = false;
        }
      }
    }

    onMounted(() => {
      void loadFullTree();
    });

    watch(
      () => [
        props.mvu?.revision,
        props.mvu?.historyCount,
        props.mvu?.settleMode,
        props.mvu?.forkSupported,
      ],
      ([nextRev, nextHist, nextMode, nextFork], [prevRev]) => {
        if (Number.isInteger(nextHist)) fullHistoryCount.value = nextHist;
        if (nextMode === "inline" || nextMode === "fork") fullSettleMode.value = nextMode;
        if (typeof nextFork === "boolean") fullForkSupported.value = nextFork;
        if (nextRev !== prevRev && Number.isInteger(nextRev) && nextRev !== treeRevision.value) {
          void loadFullTree();
        }
      },
    );

    watch(
      () => mvuAttemptReceiptKey(props.mvu?.lastAttempt),
      (nextKey, prevKey) => {
        if (nextKey === prevKey) return;
        if (!nextKey) {
          fullAttempt.value = null;
          return;
        }
        // Broadcast lastAttempt masks detailed error text; fetch full tree whenever a new
        // receipt arrives (including microsecond-distinct consecutive failures or no-ops
        // that did not bump revision). Stale in-flight reads are discarded via loadSeq.
        if (nextKey !== mvuAttemptReceiptKey(fullAttempt.value)) {
          void loadFullTree();
        }
      },
    );

    function matchesProjection(ids) {
      return ids.size === selected.value.size && [...ids].every((id) => selected.value.has(id));
    }

    watch(selected, () => {
      if (acknowledged.value && matchesProjection(acknowledged.value)) acknowledged.value = null;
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
        const replyIds = reply?.mvu?.selected;
        const saved = new Set(Array.isArray(replyIds) ? replyIds : ids);
        acknowledged.value = matchesProjection(saved) ? null : saved;
        draft.value.clear();
        feedback.value = "saved";
      } catch (_err) {
        feedback.value = "error";
      } finally {
        saving.value = false;
      }
    }

    function isRevisionConflictError(err) {
      const msg = String(err?.message || err || "").toLowerCase();
      return msg.includes("revision") || msg.includes("conflict") || msg.includes("stale");
    }

    async function handleTreeEdit(path, value) {
      if (controlsLocked.value || typeof props.editValue !== "function") return;
      actionBusy.value = true;
      actionError.value = "";
      actionStatus.value = "";
      try {
        const res = await props.editValue({
          expectedRevision: currentRevision.value,
          op: "set",
          path,
          value,
        });
        if (res && res.mvuTree) {
          applyTreePayload(res.mvuTree);
        } else {
          await loadFullTree();
        }
        actionStatus.value = t("mvuEditSavedToast");
      } catch (err) {
        if (isRevisionConflictError(err)) {
          await loadFullTree();
          actionError.value = t("mvuRevisionConflict");
        } else {
          actionError.value = err?.message || String(err);
        }
        throw err;
      } finally {
        actionBusy.value = false;
      }
    }

    async function handleTreeDelete(path) {
      if (controlsLocked.value || typeof props.editValue !== "function") return;
      actionBusy.value = true;
      actionError.value = "";
      actionStatus.value = "";
      try {
        const res = await props.editValue({
          expectedRevision: currentRevision.value,
          op: "delete",
          path,
        });
        if (res && res.mvuTree) {
          applyTreePayload(res.mvuTree);
        } else {
          await loadFullTree();
        }
        actionStatus.value = t("mvuEditSavedToast");
      } catch (err) {
        if (isRevisionConflictError(err)) {
          await loadFullTree();
          actionError.value = t("mvuRevisionConflict");
        } else {
          actionError.value = err?.message || String(err);
        }
        throw err;
      } finally {
        actionBusy.value = false;
      }
    }

    async function handleRollback() {
      if (controlsLocked.value || historyCount.value <= 0 || typeof props.rollbackMvu !== "function") {
        return;
      }
      actionBusy.value = true;
      actionError.value = "";
      actionStatus.value = "";
      try {
        const res = await props.rollbackMvu({ expectedRevision: currentRevision.value });
        if (res && res.mvuTree) {
          applyTreePayload(res.mvuTree);
        } else {
          await loadFullTree();
        }
        actionStatus.value = t("mvuRollbackDoneToast");
      } catch (err) {
        if (isRevisionConflictError(err)) {
          await loadFullTree();
          actionError.value = t("mvuRevisionConflict");
        } else {
          actionError.value = err?.message || String(err);
        }
      } finally {
        actionBusy.value = false;
      }
    }

    async function handleSettleModeChange(nextMode) {
      if (controlsLocked.value || nextMode === settleMode.value) return;
      if (nextMode === "fork" && !forkSupported.value) return;
      if (typeof props.setMvuSettings !== "function") return;
      actionBusy.value = true;
      actionError.value = "";
      actionStatus.value = "";
      try {
        const res = await props.setMvuSettings({
          expectedRevision: currentRevision.value,
          settleMode: nextMode,
        });
        fullSettleMode.value = res?.mvu?.settleMode || nextMode;
        if (Number.isInteger(res?.mvu?.revision)) {
          treeRevision.value = res.mvu.revision;
        }
        actionStatus.value = t("mvuSettleModeSavedToast");
      } catch (err) {
        if (isRevisionConflictError(err)) {
          await loadFullTree();
          actionError.value = t("mvuRevisionConflict");
        } else {
          actionError.value = err?.message || String(err);
        }
      } finally {
        actionBusy.value = false;
      }
    }

    const retryMvuFork = async (payload) => {
      const res = await props.retryMvuFork(payload);
      if (res && res.mvuTree) {
        applyTreePayload(res.mvuTree);
      } else {
        await loadFullTree();
      }
      return res;
    };

    async function handleRetryFork() {
      if (controlsLocked.value || !props.runtimeActive || typeof props.retryMvuFork !== "function") {
        return;
      }
      actionBusy.value = true;
      actionError.value = "";
      actionStatus.value = "";
      try {
        await retryMvuFork({ expectedRevision: currentRevision.value });
        actionStatus.value = t("mvuForkRetriedToast");
      } catch (err) {
        if (isRevisionConflictError(err)) {
          await loadFullTree();
          actionError.value = t("mvuRevisionConflict");
        } else {
          actionError.value = err?.message || String(err);
        }
      } finally {
        actionBusy.value = false;
      }
    }

    function diffSourceLabel(source) {
      const map = {
        tool: "mvuSourceTool",
        fallback: "mvuSourceFallback",
        fork: "mvuSourceFork",
        manual: "mvuSourceManual",
        rollback: "mvuSourceRollback",
        opening: "mvuSourceOpening",
      };
      return map[source] ? t(map[source]) : String(source || "");
    }

    function testId(kind, id) {
      return `kt-rp-mvu-${kind}-${encodeURIComponent(id)}`;
    }

    return {
      t,
      activeTab,
      searchQuery,
      treeLoading,
      treeError,
      displayTree,
      topLevelCount,
      diffIndex,
      effectiveLastDiff,
      effectiveLastAttempt,
      settleMode,
      forkSupported,
      historyCount,
      controlsLocked,
      canEditTree,
      canRetryFork,
      actionBusy,
      actionError,
      actionStatus,
      options,
      checked,
      saving,
      feedback,
      canSave,
      setChecked,
      save,
      loadFullTree,
      handleTreeEdit,
      handleTreeDelete,
      handleRollback,
      handleSettleModeChange,
      handleRetryFork,
      diffSourceLabel,
      testId,
    };
  },
  template: `
    <section class="ktrp-card-box ktrp-mvu-panel" data-testid="kt-rp-mvu-section" :aria-busy="saving || actionBusy || treeLoading">
      <div class="ktrp-row-between ktrp-mvu-header">
        <div class="ktrp-inline-actions">
          <div class="ktrp-box-head">{{ t('mvuTitle') }}</div>
          <span
            v-if="effectiveLastDiff && effectiveLastDiff.changes && effectiveLastDiff.changes.length"
            class="ktrp-chip ktrp-chip--accent"
            data-testid="kt-rp-mvu-diff-summary"
          >
            {{
              t('mvuLastDiffSummary', {
                source: diffSourceLabel(effectiveLastDiff.source),
                count: effectiveLastDiff.changes.length,
              })
            }}
          </span>
        </div>

        <div class="ktrp-inline-actions">
          <ActionButton
            v-if="rollbackMvu"
            size="sm"
            variant="ghost"
            :disabled="controlsLocked || historyCount <= 0"
            data-testid="kt-rp-mvu-rollback-btn"
            @click="handleRollback"
          >
            {{ t('mvuRollbackBtn', { count: historyCount }) }}
          </ActionButton>
        </div>
      </div>

      <div class="ktrp-mvu-toolbar" data-testid="kt-rp-mvu-toolbar">
        <div class="ktrp-mvu-segmented" role="tablist">
          <button
            type="button"
            role="tab"
            class="ktrp-mvu-seg-btn"
            :class="{ 'is-active': activeTab === 'tree' }"
            :aria-selected="String(activeTab === 'tree')"
            data-testid="kt-rp-mvu-tab-tree"
            @click="activeTab = 'tree'"
          >
            {{ t('mvuTabStatusEditor') }}
          </button>
          <button
            type="button"
            role="tab"
            class="ktrp-mvu-seg-btn"
            :class="{ 'is-active': activeTab === 'public' }"
            :aria-selected="String(activeTab === 'public')"
            data-testid="kt-rp-mvu-tab-public"
            @click="activeTab = 'public'"
          >
            {{ t('mvuTabPublicPaths') }}
          </button>
        </div>

        <div
          v-if="setMvuSettings"
          class="ktrp-mvu-segmented"
          role="group"
          :aria-label="t('mvuSettleModeLabel')"
          data-testid="kt-rp-mvu-settle-mode"
        >
          <button
            type="button"
            class="ktrp-mvu-seg-btn"
            :class="{ 'is-active': settleMode === 'inline' }"
            :disabled="controlsLocked"
            data-testid="kt-rp-mvu-mode-inline"
            @click="handleSettleModeChange('inline')"
          >
            {{ t('mvuSettleInline') }}
          </button>
          <button
            type="button"
            class="ktrp-mvu-seg-btn"
            :class="{ 'is-active': settleMode === 'fork' }"
            :disabled="controlsLocked || !forkSupported"
            :title="!forkSupported ? t('mvuForkUnsupportedHint') : t('mvuSettleForkHint')"
            data-testid="kt-rp-mvu-mode-fork"
            @click="handleSettleModeChange('fork')"
          >
            {{ t('mvuSettleFork') }}
          </button>
        </div>
      </div>

      <p v-if="disabled" class="ktrp-muted" data-testid="kt-rp-mvu-busy-hint">
        {{ t('mvuBusyHint') }}
      </p>

      <p v-if="mvu.invalidInitializers > 0" class="ktrp-muted" data-testid="kt-rp-mvu-invalid-initializers">
        {{ t('mvuInvalidInitializers', { count: mvu.invalidInitializers }) }}
      </p>
      <p
        v-if="Number.isInteger(mvu.invalidOpeningUpdates) && mvu.invalidOpeningUpdates > 0"
        class="ktrp-muted"
        data-testid="kt-rp-mvu-invalid-opening-updates"
      >
        {{ t('mvuInvalidOpeningUpdates') }}
      </p>

      <div
        v-if="effectiveLastAttempt && effectiveLastAttempt.ok === false"
        class="ktrp-banner ktrp-banner--error"
        role="alert"
        data-testid="kt-rp-mvu-attempt-error"
      >
        <span>
          <strong>{{ t('mvuLastAttemptFailed', { source: diffSourceLabel(effectiveLastAttempt.source) }) }}</strong>
          {{ effectiveLastAttempt.error }}
        </span>
        <ActionButton
          v-if="canRetryFork"
          size="sm"
          :disabled="controlsLocked || !runtimeActive"
          data-testid="kt-rp-mvu-retry-fork-btn"
          @click="handleRetryFork"
        >
          {{ t('mvuRetryForkBtn') }}
        </ActionButton>
      </div>

      <div
        v-if="actionError || treeError"
        class="ktrp-banner ktrp-banner--error"
        role="alert"
        data-testid="kt-rp-mvu-action-error"
      >
        <span>{{ actionError || treeError }}</span>
        <ActionButton size="sm" variant="ghost" @click="loadFullTree">{{ t('refresh') }}</ActionButton>
      </div>

      <p
        v-if="actionStatus"
        class="ktrp-muted"
        role="status"
        data-testid="kt-rp-mvu-action-status"
      >
        {{ actionStatus }}
      </p>

      <!-- Tab 1: Generic MVU Status Tree & Inline Editor -->
      <div v-if="activeTab === 'tree'" class="ktrp-mvu-tree-pane" data-testid="kt-rp-mvu-tree-pane">
        <div v-if="topLevelCount > 6" class="ktrp-mvu-search-row">
          <input
            v-model="searchQuery"
            type="search"
            class="ktrp-input ktrp-mvu-search"
            :placeholder="t('mvuSearchPlaceholder')"
            data-testid="kt-rp-mvu-search"
          />
        </div>

        <p v-if="treeLoading && topLevelCount === 0" class="ktrp-muted" role="status">
          {{ t('loading') }}
        </p>
        <MvuTreeBranch
          v-else-if="topLevelCount > 0 || canEditTree"
          :node="displayTree"
          :base-path="[]"
          :diff-index="diffIndex"
          :editable="canEditTree"
          :disabled="controlsLocked"
          :depth="0"
          :search-query="searchQuery"
          :on-edit-value="handleTreeEdit"
          :on-delete-path="handleTreeDelete"
        />
        <p v-else class="ktrp-muted" data-testid="kt-rp-mvu-empty">{{ t('mvuNoValues') }}</p>
      </div>

      <!-- Tab 2: Public Path Visibility Checkboxes (for Play & Header Pins) -->
      <div v-else class="ktrp-mvu-public-pane" data-testid="kt-rp-mvu-public-pane">
        <template v-if="options.length">
          <p class="ktrp-muted">{{ t('mvuSelectionHint') }}</p>
          <fieldset class="ktrp-mvu-options" data-testid="kt-rp-mvu-options" :disabled="disabled || saving">
            <legend class="ktrp-box-head">{{ t('mvuOptions') }}</legend>
            <div class="ktrp-mvu-option-list">
              <label v-for="option in options" :key="option.id" class="ktrp-mvu-option">
                <input
                  type="checkbox"
                  :checked="checked.has(option.id)"
                  :data-testid="testId('option', option.id)"
                  @change="setChecked(option.id, $event.target.checked)"
                />
                <span>{{ option.label }}</span>
              </label>
            </div>
          </fieldset>
          <div class="ktrp-row-end">
            <ActionButton size="sm" :disabled="!canSave" data-testid="kt-rp-mvu-save" @click="save">
              {{ t(saving ? 'mvuSaving' : 'mvuSave') }}
            </ActionButton>
          </div>
          <p v-if="feedback === 'error'" class="ktrp-error-inline" role="alert" data-testid="kt-rp-mvu-error">
            {{ t('mvuSaveFailed') }}
          </p>
          <p v-else-if="feedback === 'saved'" class="ktrp-muted" role="status" data-testid="kt-rp-mvu-saved">
            {{ t('mvuSaved') }}
          </p>
        </template>
        <p v-else class="ktrp-muted" data-testid="kt-rp-mvu-no-options">{{ t('mvuNoOptions') }}</p>
      </div>
    </section>
  `,
};
