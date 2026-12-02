import { computed, onUnmounted, ref, watch } from "vue";
import { ActionButton, openTab } from "@kohakuterrarium/ui-sdk";

import {
  formatPresetIssueLabel,
  groupPresetBlocksBySlot,
  normalizeSessionPreset,
} from "./helpers.js";
import { useRoleplayText } from "./strings.js";

/**
 * Shared renderer for grouped single-choice radio pills and multi-toggle chips.
 */
const PresetGroupList = {
  name: "RoleplayPresetGroupList",
  props: {
    groups: { type: Array, required: true },
    busy: { type: Boolean, default: false },
    onToggle: { type: Function, required: true },
  },
  setup() {
    const t = useRoleplayText();

    function groupHasIssues(group) {
      return Array.isArray(group?.blocks) && group.blocks.some((blk) => Array.isArray(blk.issues) && blk.issues.length > 0);
    }

    function blockTitle(blk) {
      const preview = blk.content ? blk.content.slice(0, 220) : "";
      const issues = Array.isArray(blk.issues) && blk.issues.length
        ? blk.issues.map((code) => formatPresetIssueLabel(t, code, 1)).join(", ")
        : "";
      if (issues && preview) return `${issues}\n${preview}`;
      return issues || preview;
    }

    return { t, groupHasIssues, blockTitle };
  },
  template: `
    <div class="ktrp-preset-groups">
      <div
        v-for="group in groups"
        :key="group.id"
        class="ktrp-preset-group"
        :data-testid="'kt-rp-preset-group-' + group.id"
      >
        <div class="ktrp-row-between ktrp-preset-group-head">
          <span class="ktrp-label">
            {{ group.ungrouped ? t('presetUngroupedGroupName') : group.name }}
          </span>
          <span class="ktrp-chip">
            {{
              group.selectionMode === 'single'
                ? t('presetSelectionSingleBadge')
                : t('presetSelectionMultiBadge')
            }}
          </span>
        </div>

        <div
          class="ktrp-preset-control-row"
          :role="group.selectionMode === 'single' ? 'radiogroup' : 'group'"
          :aria-label="group.ungrouped ? t('presetUngroupedGroupName') : group.name"
        >
          <button
            v-for="blk in group.blocks"
            :key="blk.id"
            type="button"
            :role="group.selectionMode === 'single' ? 'radio' : 'switch'"
            :aria-checked="String(blk.enabled)"
            :class="[
              group.selectionMode === 'single' ? 'ktrp-preset-pill' : 'ktrp-preset-chip-switch',
              { 'is-active': blk.enabled },
            ]"
            :disabled="busy"
            :title="blockTitle(blk)"
            :data-testid="'kt-rp-preset-block-' + blk.id"
            @click="onToggle(blk)"
          >
            <span class="ktrp-preset-btn-dot" aria-hidden="true" />
            <span>{{ blk.name }}</span>
            <span
              v-if="blk.issues && blk.issues.length"
              class="ktrp-chip ktrp-chip--warn ktrp-preset-flag-badge"
            >
              {{ t('presetFlaggedShortBadge') }}
            </span>
          </button>
        </div>
        <p
          v-if="groupHasIssues(group)"
          class="ktrp-muted ktrp-director-hint"
          data-testid="kt-rp-preset-flagged-notice"
        >
          {{ t('presetFlaggedManualHint') }}
        </p>
      </div>
    </div>
  `,
};

/**
 * Reusable In-Session Preset & Writing Style Switcher for Tavern & Novel Director.
 * Supports collapsible card layout in the role dock (compact=false) and immediate
 * expanded drawer/popover layout in Play and NovelReaderView (compact=true).
 */
export const PresetControls = {
  name: "RoleplayPresetControls",
  components: {
    ActionButton,
    PresetGroupList,
  },
  props: {
    preset: { type: Object, default: null },
    presetRevision: { type: Number, default: null },
    callAction: { type: Function, required: true },
    refreshSession: { type: Function, default: null },
    disabled: { type: Boolean, default: false },
    compact: { type: Boolean, default: false },
  },
  setup(props) {
    const t = useRoleplayText();

    const expanded = ref(Boolean(props.compact));
    const libraryPresets = ref([]);
    const libraryLoaded = ref(false);
    const listLoading = ref(false);
    const mutating = ref(false);
    const actionError = ref("");

    let unmounted = false;
    let listSeq = 0;

    onUnmounted(() => {
      unmounted = true;
      listSeq += 1;
    });

    const normalizedPreset = computed(() => normalizeSessionPreset(props.preset));
    const effectiveRevision = computed(() => {
      if (Number.isInteger(props.presetRevision) && props.presetRevision >= 0) {
        return props.presetRevision;
      }
      if (
        normalizedPreset.value &&
        Number.isInteger(normalizedPreset.value.revision) &&
        normalizedPreset.value.revision >= 0
      ) {
        return normalizedPreset.value.revision;
      }
      return 0;
    });
    const selectedPresetIdValue = computed(() => normalizedPreset.value?.presetId || "");

    const builtInPresets = computed(() =>
      libraryPresets.value.filter((item) => Boolean(item && item.builtIn)),
    );
    const importedPresets = computed(() =>
      libraryPresets.value.filter((item) => Boolean(item && !item.builtIn)),
    );
    const missingActivePresetOption = computed(() => {
      const current = normalizedPreset.value;
      if (!current) return null;
      if (libraryPresets.value.some((item) => item && item.id === current.presetId)) {
        return null;
      }
      return { id: current.presetId, name: current.name };
    });

    const tailGroups = computed(() => {
      if (!normalizedPreset.value) return [];
      return groupPresetBlocksBySlot(
        normalizedPreset.value.groups,
        normalizedPreset.value.blocks,
        "tail",
      );
    });
    const headGroups = computed(() => {
      if (!normalizedPreset.value) return [];
      return groupPresetBlocksBySlot(
        normalizedPreset.value.groups,
        normalizedPreset.value.blocks,
        "head",
      );
    });
    const headTotalCount = computed(() => {
      if (!normalizedPreset.value) return 0;
      return normalizedPreset.value.blocks.filter((blk) => blk.slot === "head").length;
    });

    async function loadLibraryPresets(preserveError) {
      if (unmounted || typeof props.callAction !== "function") return;
      const seq = ++listSeq;
      listLoading.value = true;
      try {
        const res = await props.callAction("list_library_presets", {});
        if (unmounted || seq !== listSeq) return;
        const rows = Array.isArray(res?.presets) ? res.presets : [];
        libraryPresets.value = rows.filter(
          (item) => item && typeof item === "object" && typeof item.id === "string" && item.id.length > 0,
        );
        libraryLoaded.value = true;
      } catch (err) {
        if (!unmounted && seq === listSeq && !preserveError) {
          actionError.value = err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === listSeq) {
          listLoading.value = false;
        }
      }
    }

    async function refreshAuthoritativeSession(preserveError) {
      if (unmounted || typeof props.refreshSession !== "function") return;
      try {
        await props.refreshSession();
      } catch (err) {
        if (!unmounted && !preserveError) {
          actionError.value = err?.message || String(err);
        }
      }
    }

    async function syncAfterMutationError() {
      await Promise.all([
        loadLibraryPresets(true),
        refreshAuthoritativeSession(true),
      ]);
    }

    async function refreshAll() {
      if (unmounted || props.disabled || mutating.value) return;
      actionError.value = "";
      await Promise.all([
        loadLibraryPresets(false),
        refreshAuthoritativeSession(false),
      ]);
    }

    watch(
      expanded,
      (isOpen) => {
        if (isOpen && !libraryLoaded.value && !listLoading.value) {
          void loadLibraryPresets(false);
        }
      },
      { immediate: true },
    );

    function toggleExpanded() {
      if (props.compact) return;
      expanded.value = !expanded.value;
    }

    function openPresetLibraryTab() {
      try {
        openTab("kohaku-roleplay/presets");
      } catch (err) {
        actionError.value = err?.message || String(err);
      }
    }

    async function onSelectPresetChange(event) {
      const target = event?.target;
      const rawValue = target ? String(target.value || "") : "";
      const nextPresetId = rawValue ? rawValue : null;
      if (props.disabled || mutating.value) {
        if (target) target.value = selectedPresetIdValue.value;
        return;
      }
      if ((nextPresetId || "") === selectedPresetIdValue.value) {
        return;
      }
      mutating.value = true;
      actionError.value = "";
      try {
        await props.callAction("bind_session_preset", {
          presetId: nextPresetId,
          expectedRevision: effectiveRevision.value,
        });
      } catch (err) {
        if (!unmounted) {
          actionError.value = err?.message || String(err);
          await syncAfterMutationError();
          if (!unmounted && target) target.value = selectedPresetIdValue.value;
        }
      } finally {
        if (!unmounted) {
          mutating.value = false;
          if (target && target.value !== selectedPresetIdValue.value) {
            target.value = selectedPresetIdValue.value;
          }
        }
      }
    }

    async function toggleBlock(block) {
      if (
        unmounted ||
        props.disabled ||
        mutating.value ||
        !normalizedPreset.value ||
        !block ||
        !block.id
      ) {
        return;
      }
      mutating.value = true;
      actionError.value = "";
      try {
        await props.callAction("toggle_preset_block", {
          blockId: block.id,
          enabled: !block.enabled,
          expectedRevision: effectiveRevision.value,
        });
      } catch (err) {
        if (!unmounted) {
          actionError.value = err?.message || String(err);
          await syncAfterMutationError();
        }
      } finally {
        if (!unmounted) {
          mutating.value = false;
        }
      }
    }

    async function resetPresetBlocks() {
      if (unmounted || props.disabled || mutating.value || !normalizedPreset.value) {
        return;
      }
      mutating.value = true;
      actionError.value = "";
      try {
        await props.callAction("reset_preset_blocks", {
          expectedRevision: effectiveRevision.value,
        });
      } catch (err) {
        if (!unmounted) {
          actionError.value = err?.message || String(err);
          await syncAfterMutationError();
        }
      } finally {
        if (!unmounted) {
          mutating.value = false;
        }
      }
    }

    return {
      t,
      expanded,
      libraryPresets,
      listLoading,
      mutating,
      actionError,
      normalizedPreset,
      effectiveRevision,
      selectedPresetIdValue,
      builtInPresets,
      importedPresets,
      missingActivePresetOption,
      tailGroups,
      headGroups,
      headTotalCount,
      loadLibraryPresets,
      refreshAll,
      toggleExpanded,
      openPresetLibraryTab,
      onSelectPresetChange,
      toggleBlock,
      resetPresetBlocks,
    };
  },
  template: `
    <section
      class="ktrp-card-box ktrp-preset-controls"
      :class="{ 'is-compact': compact }"
      :aria-busy="mutating || listLoading"
      data-testid="kt-rp-preset-controls"
    >
      <div class="ktrp-row-between ktrp-preset-controls-head">
        <div class="ktrp-inline-actions ktrp-preset-summary">
          <strong class="ktrp-box-head">{{ t('presetControlsTitle') }}</strong>
          <span
            class="ktrp-chip"
            :class="{ 'ktrp-chip--accent': Boolean(normalizedPreset) }"
            data-testid="kt-rp-preset-active-name"
          >
            {{ normalizedPreset ? normalizedPreset.name : t('presetNoneBound') }}
          </span>
          <span
            v-if="normalizedPreset"
            class="ktrp-chip ktrp-mono-chip"
            data-testid="kt-rp-preset-active-counts"
          >
            {{
              t('presetActiveCountsShort', {
                tail: normalizedPreset.activeTailCount,
                head: normalizedPreset.activeHeadCount,
              })
            }}
          </span>
        </div>

        <div class="ktrp-inline-actions">
          <ActionButton
            v-if="expanded"
            size="sm"
            variant="ghost"
            icon="i-carbon-renew"
            :disabled="disabled || listLoading || mutating"
            data-testid="kt-rp-preset-refresh-btn"
            @click="refreshAll"
          >
            {{ t('refresh') }}
          </ActionButton>
          <ActionButton
            v-if="!compact"
            size="sm"
            variant="ghost"
            :aria-expanded="String(expanded)"
            data-testid="kt-rp-preset-toggle-btn"
            @click="toggleExpanded"
          >
            {{ expanded ? t('collapseFieldBtn') : t('expandFieldBtn') }}
          </ActionButton>
        </div>
      </div>

      <div v-if="expanded" class="ktrp-preset-controls-body" data-testid="kt-rp-preset-body">
        <div
          v-if="actionError"
          class="ktrp-banner ktrp-banner--error"
          role="alert"
          data-testid="kt-rp-preset-error"
        >
          <span>{{ actionError }}</span>
          <ActionButton size="sm" @click="actionError = ''">{{ t('dismissBtn') }}</ActionButton>
        </div>

        <div class="ktrp-preset-toolbar">
          <select
            class="ktrp-select ktrp-preset-select"
            :value="selectedPresetIdValue"
            :aria-label="t('presetSelectLabel')"
            :disabled="disabled || mutating"
            data-testid="kt-rp-preset-select"
            @change="onSelectPresetChange"
          >
            <option value="">{{ t('presetSelectNoneOption') }}</option>
            <option
              v-if="missingActivePresetOption"
              :value="missingActivePresetOption.id"
            >
              {{ missingActivePresetOption.name }}
            </option>
            <optgroup v-if="builtInPresets.length" :label="t('presetGroupBuiltIn')">
              <option
                v-for="item in builtInPresets"
                :key="item.id"
                :value="item.id"
              >
                {{ item.name }}
              </option>
            </optgroup>
            <optgroup v-if="importedPresets.length" :label="t('presetGroupImported')">
              <option
                v-for="item in importedPresets"
                :key="item.id"
                :value="item.id"
              >
                {{ item.name }}
              </option>
            </optgroup>
          </select>

          <div class="ktrp-inline-actions">
            <ActionButton
              v-if="normalizedPreset"
              size="sm"
              variant="ghost"
              :disabled="disabled || mutating"
              data-testid="kt-rp-preset-reset-btn"
              @click="resetPresetBlocks"
            >
              {{ t('presetResetBtn') }}
            </ActionButton>
            <ActionButton
              size="sm"
              variant="ghost"
              icon="i-carbon-sliders"
              data-testid="kt-rp-open-preset-library"
              @click="openPresetLibraryTab"
            >
              {{ t('openPresetLibraryBtn') }}
            </ActionButton>
          </div>
        </div>

        <p v-if="!normalizedPreset" class="ktrp-muted" data-testid="kt-rp-preset-unbound-hint">
          {{ t('presetNoBoundHint') }}
        </p>

        <template v-else>
          <!-- Live Directives (tail) Section FIRST (open by default when expanded) -->
          <div class="ktrp-preset-slot-section" data-testid="kt-rp-preset-tail-section">
            <div class="ktrp-row-between">
              <span class="ktrp-label">{{ t('presetTailSectionTitle') }}</span>
              <span class="ktrp-chip ktrp-kv-pill is-ok">
                {{ t('presetTailNoCacheImpactBadge') }}
              </span>
            </div>
            <p v-if="!tailGroups.length" class="ktrp-muted">
              {{ t('presetNoTailBlocks') }}
            </p>
            <PresetGroupList
              v-else
              :groups="tailGroups"
              :busy="disabled || mutating"
              :on-toggle="toggleBlock"
            />
          </div>

          <!-- Static Base (head) Section BELOW (collapsed by default inside details) -->
          <details
            v-if="headGroups.length"
            class="ktrp-preset-head-details"
            data-testid="kt-rp-preset-head-section"
          >
            <summary class="ktrp-preset-head-summary" data-testid="kt-rp-preset-head-toggle">
              <span class="ktrp-inline-actions">
                <span class="ktrp-label">{{ t('presetHeadSectionTitle') }}</span>
                <span class="ktrp-chip ktrp-kv-pill is-warn">
                  {{ t('presetHeadCacheNoticeBadge') }}
                </span>
              </span>
              <span class="ktrp-muted ktrp-mono-text">
                {{
                  t('presetHeadCountBadge', {
                    active: normalizedPreset.activeHeadCount,
                    total: headTotalCount,
                  })
                }}
              </span>
            </summary>
            <div class="ktrp-preset-head-body">
              <p class="ktrp-muted ktrp-director-hint">
                {{ t('presetHeadHelperNote') }}
              </p>
              <PresetGroupList
                :groups="headGroups"
                :busy="disabled || mutating"
                :on-toggle="toggleBlock"
              />
            </div>
          </details>
        </template>
      </div>
    </section>
  `,
};
