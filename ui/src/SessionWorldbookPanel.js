import { computed, ref, watch } from "vue";
import { ActionButton, useOwner } from "@kohakuterrarium/ui-sdk";

import {
  formatWorldbookIssueLabel,
  normalizeWorldbookDiagnostics,
  normalizeWorldbookEntries,
} from "./helpers.js";
import { useRoleplayText } from "./strings.js";

/**
 * Tavern session worldbook management, embedded card-lore diagnostics, and live
 * worldbook slot snapshot reader extracted from RoleplayDockPanel.
 */
export const SessionWorldbookPanel = {
  name: "RoleplaySessionWorldbookPanel",
  components: { ActionButton },
  props: {
    scopeKey: { type: String, default: "" },
    cardName: { type: String, default: "" },
    worldbookEntriesCount: { type: Number, default: null },
    worldbookRef: { type: Object, default: null },
    worldbookDiagnostics: { type: Object, default: null },
    cardLoreDiagnostics: { type: Object, default: null },
    catalogWorldbooks: { type: Array, default: () => [] },
    catalogLoading: { type: Boolean, default: false },
    busy: { type: Boolean, default: false },
    worldbookError: { type: String, default: "" },
    applyLibraryBook: { type: Function, required: true },
    uploadBookJson: { type: Function, required: true },
    clearBook: { type: Function, required: true },
  },
  setup(props) {
    const owner = useOwner();
    const t = useRoleplayText();

    const worldbookInput = ref(null);
    const localWorldbookError = ref("");
    const selectedSessionWorldbookId = ref("");

    // Session worldbook snapshot reader state ("attached" | "embedded")
    const activeWorldbookSlot = ref("");
    const slotSnapshot = ref(null);
    const slotLoading = ref(false);
    const slotError = ref("");
    const slotEntryQuery = ref("");
    const slotEntryFilter = ref("all");
    const selectedSlotEntryIndex = ref(null);
    let slotSeq = 0;

    const displayedWorldbookError = computed(
      () => localWorldbookError.value || props.worldbookError,
    );

    const sessionWorldbookDiag = computed(() =>
      normalizeWorldbookDiagnostics(props.worldbookDiagnostics),
    );
    const cardLoreDiag = computed(() =>
      normalizeWorldbookDiagnostics(props.cardLoreDiagnostics),
    );
    const attachedWorldbookRef = computed(() => {
      const refObj = props.worldbookRef;
      if (refObj && typeof refObj === "object" && typeof refObj.id === "string" && refObj.id) {
        return {
          id: refObj.id,
          name: typeof refObj.name === "string" ? refObj.name : refObj.id,
        };
      }
      return null;
    });
    const hasAttachedWorldbook = computed(
      () => props.worldbookEntriesCount != null || Boolean(sessionWorldbookDiag.value),
    );
    const hasEmbeddedWorldbook = computed(() => Boolean(cardLoreDiag.value));
    const sessionWorldbookSourceLabel = computed(() => {
      if (attachedWorldbookRef.value) {
        return t("sessionWorldbookActiveSourceLibrary", {
          name: attachedWorldbookRef.value.name,
        });
      }
      if (hasAttachedWorldbook.value) {
        return t("sessionWorldbookActiveSourceLocal");
      }
      return t("sessionWorldbookActiveSourceNone");
    });

    const slotEntries = computed(() =>
      normalizeWorldbookEntries(slotSnapshot.value?.entries),
    );
    const slotSupportedCount = computed(
      () => slotEntries.value.filter((entry) => !entry.issue).length,
    );
    const slotIssuesCount = computed(
      () => slotEntries.value.filter((entry) => Boolean(entry.issue)).length,
    );
    const filteredSlotEntries = computed(() => {
      const filterMode = slotEntryFilter.value;
      const q = slotEntryQuery.value.trim().toLowerCase();
      return slotEntries.value.filter((entry) => {
        if (filterMode === "supported" && entry.issue) return false;
        if (filterMode === "issues" && !entry.issue) return false;
        if (!q) return true;
        const title = (
          entry.name || t("worldbookEntryUntitled", { index: entry.index + 1 })
        ).toLowerCase();
        if (title.includes(q)) return true;
        if (entry.keys.some((k) => k.toLowerCase().includes(q))) return true;
        if (entry.secondaryKeys.some((k) => k.toLowerCase().includes(q))) return true;
        return false;
      });
    });
    const selectedSlotEntry = computed(() => {
      const list = filteredSlotEntries.value;
      if (!list.length) return null;
      return (
        list.find((entry) => entry.index === selectedSlotEntryIndex.value) ||
        list[0]
      );
    });

    watch(
      filteredSlotEntries,
      (list) => {
        if (!list.length) {
          selectedSlotEntryIndex.value = null;
          return;
        }
        if (!list.some((entry) => entry.index === selectedSlotEntryIndex.value)) {
          selectedSlotEntryIndex.value = list[0].index;
        }
      },
      { immediate: true },
    );

    watch(
      () => props.worldbookRef?.id || "",
      (refId) => {
        selectedSessionWorldbookId.value = typeof refId === "string" ? refId : "";
      },
      { immediate: true },
    );

    function resetSlotInspector() {
      slotSeq += 1;
      activeWorldbookSlot.value = "";
      slotSnapshot.value = null;
      slotLoading.value = false;
      slotError.value = "";
      slotEntryQuery.value = "";
      slotEntryFilter.value = "all";
      selectedSlotEntryIndex.value = null;
    }

    watch(
      () => props.scopeKey,
      () => {
        localWorldbookError.value = "";
        resetSlotInspector();
      },
    );

    function worldbookIssueLabel(issueOrCode, countArg) {
      return formatWorldbookIssueLabel(t, issueOrCode, countArg);
    }

    async function loadWorldbookSlot(slot, forceReload) {
      if (slot !== "attached" && slot !== "embedded") return;
      if (!forceReload && activeWorldbookSlot.value === slot) {
        resetSlotInspector();
        return;
      }
      const scopeSnap = props.scopeKey;
      const seq = ++slotSeq;
      activeWorldbookSlot.value = slot;
      slotSnapshot.value = null;
      slotError.value = "";
      slotEntryQuery.value = "";
      slotEntryFilter.value = "all";
      selectedSlotEntryIndex.value = null;
      slotLoading.value = true;
      try {
        const result = await owner.call("worldbook_slot_detail", { slot });
        if (seq !== slotSeq || props.scopeKey !== scopeSnap) return;
        slotSnapshot.value = result
          ? {
              slot,
              name:
                result.name ||
                (slot === "embedded"
                  ? props.cardName || ""
                  : attachedWorldbookRef.value?.name || ""),
              diagnostics: normalizeWorldbookDiagnostics(result.diagnostics),
              entries: normalizeWorldbookEntries(result.entries),
            }
          : null;
      } catch (err) {
        if (seq === slotSeq && props.scopeKey === scopeSnap) {
          slotError.value = err?.message || String(err);
        }
      } finally {
        if (seq === slotSeq && props.scopeKey === scopeSnap) {
          slotLoading.value = false;
        }
      }
    }

    function selectSlotEntry(index) {
      selectedSlotEntryIndex.value = index;
    }

    async function applySessionLibraryWorldbook() {
      if (props.busy) return;
      localWorldbookError.value = "";
      const bookId = selectedSessionWorldbookId.value
        ? selectedSessionWorldbookId.value
        : null;
      const ok = await props.applyLibraryBook(bookId);
      if (ok && activeWorldbookSlot.value === "attached") {
        if (bookId) {
          await loadWorldbookSlot("attached", true);
        } else {
          resetSlotInspector();
        }
      }
    }

    function triggerWorldbookUpload() {
      if (props.busy) return;
      localWorldbookError.value = "";
      worldbookInput.value?.click();
    }

    async function handleWorldbookFileChange(event) {
      const file = event.target?.files?.[0];
      if (event.target) event.target.value = "";
      if (!file || props.busy) return;
      localWorldbookError.value = "";
      if (file.size <= 0 || file.size > 12 * 1024 * 1024) {
        localWorldbookError.value = t("worldbookInvalidJson");
        return;
      }
      let parsed;
      try {
        const rawText = await file.text();
        parsed = JSON.parse(rawText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          localWorldbookError.value = t("worldbookInvalidJson");
          return;
        }
      } catch {
        localWorldbookError.value = t("worldbookInvalidJson");
        return;
      }
      const ok = await props.uploadBookJson(parsed);
      if (ok && activeWorldbookSlot.value === "attached") {
        await loadWorldbookSlot("attached", true);
      }
    }

    async function clearSessionWorldbook() {
      if (props.busy) return;
      localWorldbookError.value = "";
      const ok = await props.clearBook();
      if (ok && activeWorldbookSlot.value === "attached") {
        resetSlotInspector();
      }
    }

    return {
      t,
      worldbookInput,
      selectedSessionWorldbookId,
      displayedWorldbookError,
      sessionWorldbookDiag,
      cardLoreDiag,
      hasAttachedWorldbook,
      hasEmbeddedWorldbook,
      sessionWorldbookSourceLabel,
      activeWorldbookSlot,
      slotSnapshot,
      slotLoading,
      slotError,
      slotEntries,
      slotSupportedCount,
      slotIssuesCount,
      slotEntryQuery,
      slotEntryFilter,
      filteredSlotEntries,
      selectedSlotEntry,
      worldbookIssueLabel,
      resetSlotInspector,
      loadWorldbookSlot,
      selectSlotEntry,
      applySessionLibraryWorldbook,
      triggerWorldbookUpload,
      handleWorldbookFileChange,
      clearSessionWorldbook,
    };
  },
  template: `
    <div class="ktrp-card-box" data-testid="kt-rp-tavern-worldbook">
      <div class="ktrp-row-between">
        <div class="ktrp-box-head">{{ t('tavernSessionWorldbookTitle') }}</div>
        <span
          v-if="worldbookEntriesCount != null"
          class="ktrp-chip ktrp-chip--accent"
          data-testid="kt-rp-worldbook-count"
        >
          {{ t('worldbookEntriesCount', { count: worldbookEntriesCount }) }}
        </span>
      </div>
      <p class="ktrp-muted">{{ t('worldbookSessionHint') }}</p>

      <div class="ktrp-chip-row">
        <span class="ktrp-chip" data-testid="kt-rp-session-worldbook-source">
          {{ sessionWorldbookSourceLabel }}
        </span>
      </div>

      <div v-if="displayedWorldbookError" class="ktrp-banner ktrp-banner--error" role="alert" data-testid="kt-rp-worldbook-error">
        <span>{{ displayedWorldbookError }}</span>
      </div>

      <!-- Library worldbook selector + apply button -->
      <div class="ktrp-row-between" data-testid="kt-rp-session-worldbook-library-picker">
        <select
          v-model="selectedSessionWorldbookId"
          class="ktrp-select"
          :disabled="busy || catalogLoading"
          data-testid="kt-rp-session-worldbook-select"
        >
          <option value="">{{ t('sessionWorldbookExplicitNone') }}</option>
          <option
            v-for="wb in catalogWorldbooks"
            :key="wb.id"
            :value="wb.id"
          >
            {{ wb.name }} ({{ wb.supportedEntries }}/{{ wb.totalEntries }})
          </option>
        </select>
        <ActionButton
          size="sm"
          variant="primary"
          :disabled="busy"
          data-testid="kt-rp-session-worldbook-apply-btn"
          @click="applySessionLibraryWorldbook"
        >
          {{ t('sessionWorldbookApplyLibraryBtn') }}
        </ActionButton>
      </div>

      <!-- Direct local JSON upload & clear controls -->
      <div class="ktrp-row-end">
        <ActionButton
          size="sm"
          :disabled="busy"
          data-testid="kt-rp-worldbook-bind-btn"
          @click="triggerWorldbookUpload"
        >
          {{ worldbookEntriesCount != null ? t('worldbookReplaceBtn') : t('worldbookBindBtn') }}
        </ActionButton>
        <ActionButton
          v-if="worldbookEntriesCount != null"
          size="sm"
          variant="danger"
          :disabled="busy"
          data-testid="kt-rp-worldbook-clear-btn"
          @click="clearSessionWorldbook"
        >
          {{ t('worldbookClearBtn') }}
        </ActionButton>
        <input
          ref="worldbookInput"
          type="file"
          accept=".json,application/json"
          hidden
          tabindex="-1"
          :disabled="busy"
          data-testid="kt-rp-worldbook-input"
          @change="handleWorldbookFileChange"
        />
      </div>

      <details
        v-if="sessionWorldbookDiag"
        class="ktrp-diag-block ktrp-diag-details"
        data-testid="kt-rp-session-worldbook-diag"
      >
        <summary class="ktrp-diag-summary">
          <span class="ktrp-diag-summary-row">
            <span class="ktrp-diag-title">{{ t('worldbookDiagSessionTitle') }}</span>
            <span class="ktrp-chip" data-testid="kt-rp-session-worldbook-diag-summary">
              {{
                t('worldbookDiagSummary', {
                  supported: sessionWorldbookDiag.supportedEntries,
                  total: sessionWorldbookDiag.totalEntries,
                  skipped: sessionWorldbookDiag.skippedEntries,
                })
              }}
            </span>
          </span>
        </summary>
        <div class="ktrp-diag-body">
          <p v-if="!sessionWorldbookDiag.issues.length" class="ktrp-muted">
            {{ t('worldbookDiagAllSupported') }}
          </p>
          <div v-else class="ktrp-tag-list" data-testid="kt-rp-session-worldbook-diag-issues">
            <span
              v-for="issue in sessionWorldbookDiag.issues"
              :key="issue.code"
              class="ktrp-chip"
              :data-testid="'kt-rp-session-worldbook-issue-' + issue.code"
            >
              {{ worldbookIssueLabel(issue, 1) }}
            </span>
          </div>
        </div>
      </details>

      <div v-if="hasAttachedWorldbook" class="ktrp-row-end">
        <ActionButton
          size="sm"
          variant="ghost"
          :disabled="busy || (slotLoading && activeWorldbookSlot === 'attached')"
          data-testid="kt-rp-session-worldbook-inspect-attached-btn"
          @click="loadWorldbookSlot('attached', false)"
        >
          {{
            activeWorldbookSlot === 'attached'
              ? t('sessionWorldbookHideInspectorBtn')
              : t('sessionWorldbookInspectAttachedBtn')
          }}
        </ActionButton>
      </div>
    </div>

    <div
      v-if="cardLoreDiag"
      class="ktrp-card-box"
      data-testid="kt-rp-card-lore-diag"
    >
      <details class="ktrp-diag-details">
        <summary class="ktrp-diag-summary">
          <span class="ktrp-diag-summary-row">
            <span class="ktrp-box-head">{{ t('worldbookDiagCardTitle') }}</span>
            <span class="ktrp-chip" data-testid="kt-rp-card-lore-diag-summary">
              {{
                t('worldbookDiagSummary', {
                  supported: cardLoreDiag.supportedEntries,
                  total: cardLoreDiag.totalEntries,
                  skipped: cardLoreDiag.skippedEntries,
                })
              }}
            </span>
          </span>
        </summary>
        <div class="ktrp-diag-body">
          <p v-if="!cardLoreDiag.issues.length" class="ktrp-muted">
            {{ t('worldbookDiagAllSupported') }}
          </p>
          <div v-else class="ktrp-tag-list" data-testid="kt-rp-card-lore-diag-issues">
            <span
              v-for="issue in cardLoreDiag.issues"
              :key="issue.code"
              class="ktrp-chip"
              :data-testid="'kt-rp-card-lore-issue-' + issue.code"
            >
              {{ worldbookIssueLabel(issue, 1) }}
            </span>
          </div>
        </div>
      </details>
      <div v-if="hasEmbeddedWorldbook" class="ktrp-row-end">
        <ActionButton
          size="sm"
          variant="ghost"
          :disabled="busy || (slotLoading && activeWorldbookSlot === 'embedded')"
          data-testid="kt-rp-session-worldbook-inspect-embedded-btn"
          @click="loadWorldbookSlot('embedded', false)"
        >
          {{
            activeWorldbookSlot === 'embedded'
              ? t('sessionWorldbookHideInspectorBtn')
              : t('sessionWorldbookInspectEmbeddedBtn')
          }}
        </ActionButton>
      </div>
    </div>

    <!-- Session Worldbook Snapshot Reader (Attached or Embedded) -->
    <div
      v-if="activeWorldbookSlot"
      class="ktrp-card-box"
      data-testid="kt-rp-session-worldbook-reader"
      :data-slot="activeWorldbookSlot"
    >
      <div class="ktrp-row-between">
        <div class="ktrp-box-head" data-testid="kt-rp-session-worldbook-reader-title">
          {{
            activeWorldbookSlot === 'embedded'
              ? t('cardEmbeddedWorldbookTitle')
              : t('tavernSessionWorldbookTitle')
          }}
          <span v-if="slotSnapshot?.name" class="ktrp-muted">
            ({{ slotSnapshot.name }})
          </span>
        </div>
        <ActionButton
          size="sm"
          variant="ghost"
          data-testid="kt-rp-session-worldbook-reader-close-btn"
          @click="resetSlotInspector"
        >
          {{ t('sessionWorldbookHideInspectorBtn') }}
        </ActionButton>
      </div>

      <div v-if="slotLoading" class="ktrp-empty" role="status" data-testid="kt-rp-session-worldbook-reader-loading">
        {{ t('loading') }}
      </div>
      <div
        v-else-if="slotError"
        class="ktrp-banner ktrp-banner--error"
        role="alert"
        data-testid="kt-rp-session-worldbook-reader-error"
      >
        <span>{{ slotError }}</span>
      </div>
      <template v-else-if="slotSnapshot">
        <div class="ktrp-row-between">
          <strong>{{ t('worldbookEntriesDirectoryTitle', { count: slotEntries.length }) }}</strong>
          <div class="ktrp-inline-actions">
            <button
              type="button"
              class="ktrp-chip"
              :class="{ 'ktrp-chip--accent': slotEntryFilter === 'all' }"
              data-testid="kt-rp-session-worldbook-filter-all"
              @click="slotEntryFilter = 'all'"
            >
              {{ t('worldbookFilterAll', { count: slotEntries.length }) }}
            </button>
            <button
              type="button"
              class="ktrp-chip"
              :class="{ 'ktrp-chip--accent': slotEntryFilter === 'supported' }"
              data-testid="kt-rp-session-worldbook-filter-supported"
              @click="slotEntryFilter = 'supported'"
            >
              {{ t('worldbookFilterSupported', { count: slotSupportedCount }) }}
            </button>
            <button
              type="button"
              class="ktrp-chip"
              :class="{ 'ktrp-chip--accent': slotEntryFilter === 'issues' }"
              data-testid="kt-rp-session-worldbook-filter-issues"
              @click="slotEntryFilter = 'issues'"
            >
              {{ t('worldbookFilterIssues', { count: slotIssuesCount }) }}
            </button>
          </div>
        </div>

        <input
          v-model="slotEntryQuery"
          type="search"
          class="ktrp-input"
          :placeholder="t('worldbookEntrySearchPlaceholder')"
          data-testid="kt-rp-session-worldbook-entry-search"
        />

        <div
          v-if="!slotEntries.length"
          class="ktrp-empty"
          data-testid="kt-rp-session-worldbook-entries-empty"
        >
          {{ t('worldbookNoEntries') }}
        </div>
        <div
          v-else-if="!filteredSlotEntries.length"
          class="ktrp-empty"
          data-testid="kt-rp-session-worldbook-entries-no-match"
        >
          {{ t('worldbookNoEntryMatches') }}
        </div>
        <template v-else>
          <div
            class="ktrp-card-grid"
            role="listbox"
            data-testid="kt-rp-session-worldbook-entry-list"
          >
            <button
              v-for="entry in filteredSlotEntries"
              :key="entry.index"
              type="button"
              class="ktrp-card-tile"
              role="option"
              :aria-selected="selectedSlotEntry && entry.index === selectedSlotEntry.index"
              :data-testid="'kt-rp-session-worldbook-entry-item-' + entry.index"
              @click="selectSlotEntry(entry.index)"
            >
              <div class="ktrp-card-tile-meta">
                <span class="ktrp-card-tile-name">
                  {{ entry.name || t('worldbookEntryUntitled', { index: entry.index + 1 }) }}
                </span>
                <span class="ktrp-chip-row">
                  <span class="ktrp-chip">
                    {{ entry.enabled ? t('worldbookEntryEnabledBadge') : t('worldbookEntryDisabledBadge') }}
                  </span>
                  <span v-if="entry.position" class="ktrp-chip">
                    {{ t('worldbookEntryPositionLabel', { position: entry.position }) }}
                  </span>
                  <span
                    v-if="entry.issue"
                    class="ktrp-chip"
                    :data-testid="'kt-rp-session-worldbook-entry-issue-' + entry.index"
                  >
                    {{ worldbookIssueLabel(entry.issue, 1) }}
                  </span>
                  <span v-else class="ktrp-chip ktrp-chip--accent">
                    {{ t('worldbookEntrySupportedBadge') }}
                  </span>
                </span>
              </div>
            </button>
          </div>

          <div
            v-if="selectedSlotEntry"
            class="ktrp-sub-card"
            data-testid="kt-rp-session-worldbook-entry-detail"
          >
            <h4 data-testid="kt-rp-session-worldbook-entry-title">
              {{
                selectedSlotEntry.name ||
                t('worldbookEntryUntitled', { index: selectedSlotEntry.index + 1 })
              }}
            </h4>
            <div class="ktrp-chip-row" data-testid="kt-rp-session-worldbook-entry-badges">
              <span class="ktrp-chip">
                {{
                  selectedSlotEntry.enabled
                    ? t('worldbookEntryEnabledBadge')
                    : t('worldbookEntryDisabledBadge')
                }}
              </span>
              <span v-if="selectedSlotEntry.position" class="ktrp-chip">
                {{ t('worldbookEntryPositionLabel', { position: selectedSlotEntry.position }) }}
              </span>
              <span
                v-if="selectedSlotEntry.issue"
                class="ktrp-chip"
                data-testid="kt-rp-session-worldbook-entry-detail-issue"
              >
                {{ worldbookIssueLabel(selectedSlotEntry.issue, 1) }}
              </span>
              <span v-else class="ktrp-chip ktrp-chip--accent">
                {{ t('worldbookEntrySupportedBadge') }}
              </span>
            </div>

            <div class="ktrp-field-block" data-testid="kt-rp-session-worldbook-entry-keys">
              <span class="ktrp-label">{{ t('worldbookEntryPrimaryKeys') }}</span>
              <div v-if="selectedSlotEntry.keys.length" class="ktrp-tag-list">
                <span
                  v-for="(k, idx) in selectedSlotEntry.keys"
                  :key="idx"
                  class="ktrp-tag"
                >{{ k }}</span>
              </div>
              <p v-else class="ktrp-muted">{{ t('worldbookEntryNoKeys') }}</p>
            </div>

            <div
              v-if="selectedSlotEntry.secondaryKeys.length"
              class="ktrp-field-block"
              data-testid="kt-rp-session-worldbook-entry-secondary-keys"
            >
              <span class="ktrp-label">{{ t('worldbookEntrySecondaryKeys') }}</span>
              <div class="ktrp-tag-list">
                <span
                  v-for="(k, idx) in selectedSlotEntry.secondaryKeys"
                  :key="idx"
                  class="ktrp-tag"
                >{{ k }}</span>
              </div>
            </div>

            <div class="ktrp-field-block">
              <span class="ktrp-label">{{ t('worldbookEntryContentTitle') }}</span>
              <pre
                v-if="selectedSlotEntry.content"
                class="ktrp-pre"
                data-testid="kt-rp-session-worldbook-entry-content"
              >{{ selectedSlotEntry.content }}</pre>
              <p
                v-else
                class="ktrp-muted"
                data-testid="kt-rp-session-worldbook-entry-content"
              >{{ t('worldbookEntryEmptyContent') }}</p>
            </div>
          </div>
        </template>
      </template>
    </div>
  `,
};
