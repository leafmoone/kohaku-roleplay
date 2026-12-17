import { computed, onUnmounted, ref, watch } from "vue";
import { ActionButton, openTab } from "@kohakuterrarium/ui-sdk";

import {
  buildProviderCapabilityChips,
  formatIsolationBadgeLabel,
  formatPresetIssueLabel,
  formatSamplingEntries,
  groupPresetBlocksBySlot,
  normalizeIsolationState,
  normalizePresetRuntimeOptions,
  normalizeProviderCapabilities,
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
    showSlotMeta: { type: Boolean, default: true },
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
              v-if="showSlotMeta && blk.slot === 'at_depth'"
              class="ktrp-chip ktrp-depth-pill ktrp-preset-flag-badge"
              data-test="preset-block-depth"
            >
              @Depth {{ blk.depth }}
            </span>
            <span
              v-if="showSlotMeta && blk.sourceRole"
              class="ktrp-chip ktrp-role-badge ktrp-preset-flag-badge"
              :class="'is-' + blk.sourceRole"
              data-test="preset-block-role"
            >
              {{ blk.sourceRole }}
            </span>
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
    isolation: { type: Object, default: null },
    providerCapabilities: { type: Object, default: null },
    callAction: { type: Function, required: true },
    refreshSession: { type: Function, default: null },
    disabled: { type: Boolean, default: false },
    compact: { type: Boolean, default: false },
  },
  setup(props) {
    const t = useRoleplayText();

    const expanded = ref(Boolean(props.compact));
    const activeSlot = ref("head");
    const showIsolationPlugins = ref(false);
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

    const normalizedIsolation = computed(() => normalizeIsolationState(props.isolation));
    const normalizedProviderCaps = computed(() =>
      normalizeProviderCapabilities(props.providerCapabilities),
    );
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

    const allGroups = computed(() => {
      if (!normalizedPreset.value) return [];
      return groupPresetBlocksBySlot(
        normalizedPreset.value.groups,
        normalizedPreset.value.blocks,
        null,
      );
    });
    const tailGroups = computed(() => {
      if (!normalizedPreset.value) return [];
      return groupPresetBlocksBySlot(
        normalizedPreset.value.groups,
        normalizedPreset.value.blocks,
        "tail",
      );
    });
    const depthGroups = computed(() => {
      if (!normalizedPreset.value) return [];
      return groupPresetBlocksBySlot(
        normalizedPreset.value.groups,
        normalizedPreset.value.blocks,
        "at_depth",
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
    const depthTotalCount = computed(() => {
      if (!normalizedPreset.value) return 0;
      return normalizedPreset.value.blocks.filter((blk) => blk.slot === "at_depth").length;
    });
    const tailTotalCount = computed(() => {
      if (!normalizedPreset.value) return 0;
      return normalizedPreset.value.blocks.filter((blk) => blk.slot === "tail").length;
    });

    const samplingEntries = computed(() =>
      formatSamplingEntries(normalizedPreset.value?.sampling),
    );
    const runtimeOptions = computed(() =>
      normalizedPreset.value
        ? normalizedPreset.value.runtimeOptions
        : normalizePresetRuntimeOptions(null),
    );
    const hasTrailingAssistantBlock = computed(() => {
      if (!normalizedPreset.value) return false;
      const tailBlocks = normalizedPreset.value.blocks.filter((blk) => blk.slot === "tail");
      const lastTail = tailBlocks.length ? tailBlocks[tailBlocks.length - 1] : null;
      return Boolean(lastTail && lastTail.sourceRole === "assistant");
    });
    const hasPrefillContent = computed(() => {
      if (!normalizedPreset.value) return false;
      return (
        normalizedPreset.value.prefill.trim().length > 0 ||
        hasTrailingAssistantBlock.value
      );
    });
    const promptRegexCount = computed(() => normalizedPreset.value?.promptRegexCount || 0);
    const displayRegexCount = computed(() => normalizedPreset.value?.displayRegexCount || 0);
    const regexRuleCount = computed(() => promptRegexCount.value);
    const samplingCapabilityState = computed(() =>
      normalizedProviderCaps.value
        ? normalizedProviderCaps.value.samplingState
        : "forwardable",
    );
    const prefillCapabilityState = computed(() =>
      normalizedProviderCaps.value
        ? normalizedProviderCaps.value.prefillState
        : "forwardable",
    );
    const canToggleSampling = computed(
      () => runtimeOptions.value.applySampling || samplingEntries.value.length > 0,
    );
    const canToggleRegex = computed(
      () => runtimeOptions.value.applyPromptRegex || promptRegexCount.value > 0,
    );
    const canToggleDisplayRegex = computed(
      () => !runtimeOptions.value.applyDisplayRegex || displayRegexCount.value > 0,
    );
    const canTogglePrefill = computed(
      () => runtimeOptions.value.allowPrefill || hasPrefillContent.value,
    );
    const canToggleSquash = computed(() => Boolean(normalizedPreset.value));
    const isBuiltInPreset = computed(() => {
      const current = normalizedPreset.value;
      if (!current) return false;
      if (current.builtinVersion !== null) return true;
      const match = libraryPresets.value.find((item) => item && item.id === current.presetId);
      return Boolean(match && match.builtIn);
    });
    const canUpgradeBuiltIn = computed(() => normalizedPreset.value?.updateAvailable === true);
    const hasSystemBlocks = computed(() =>
      Boolean(
        normalizedPreset.value?.blocks.some((blk) => blk.sourceRole === "system"),
      ),
    );
    const isPureTavernZeroTool = computed(() => {
      const iso = normalizedIsolation.value;
      return Boolean(
        iso &&
          iso.isolated &&
          (iso.mode === "tavern" || iso.mode === "novel") &&
          iso.hostToolsCount === 0,
      );
    });
    const canToggleSystemRole = computed(
      () =>
        runtimeOptions.value.allowSystemRole ||
        (!isBuiltInPreset.value && isPureTavernZeroTool.value && hasSystemBlocks.value),
    );
    const providerTierLabel = computed(() => {
      const tier = normalizedProviderCaps.value?.tier || "";
      if (tier === "full") return t("presetTierFull");
      if (tier === "anthropic") return t("presetTierAnthropic");
      if (tier === "antigravity") return t("presetTierAntigravity");
      if (tier === "codex") return t("presetTierCodex");
      return tier;
    });
    const capabilityChips = computed(() =>
      buildProviderCapabilityChips(t, normalizedProviderCaps.value),
    );
    const isolationTooltip = computed(() => {
      const iso = normalizedIsolation.value;
      if (!iso) return "";
      if (!iso.disabledPlugins.length) {
        return t("presetIsolationNoDisabledHint");
      }
      return t("presetIsolationDisabledHint", {
        count: iso.disabledPlugins.length,
        plugins: iso.disabledPlugins.join(", "),
      });
    });

    watch(
      () => [
        normalizedPreset.value?.presetId || "",
        normalizedPreset.value?.builtinVersion ?? null,
      ],
      ([nextId, nextVersion], prev = []) => {
        if (nextId === prev[0] && nextVersion === prev[1]) return;
        if (nextVersion !== null && nextVersion >= 2 && headTotalCount.value > 0) {
          activeSlot.value = "head";
        } else if (tailTotalCount.value > 0) {
          activeSlot.value = "tail";
        } else if (depthTotalCount.value > 0) {
          activeSlot.value = "at_depth";
        } else {
          activeSlot.value = "head";
        }
      },
      { immediate: true },
    );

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

    async function bindPreset(presetId, keepSelections, target) {
      if (unmounted || props.disabled || mutating.value) return;
      mutating.value = true;
      actionError.value = "";
      try {
        const payload = {
          presetId,
          expectedRevision: effectiveRevision.value,
        };
        if (keepSelections) payload.keepSelections = true;
        await props.callAction("bind_session_preset", payload);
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
      await bindPreset(nextPresetId, false, target);
    }

    async function upgradeBuiltInPreset() {
      const current = normalizedPreset.value;
      if (!current?.presetId || current.updateAvailable !== true) return;
      await bindPreset(current.presetId, true, null);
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

    async function toggleRuntimeOption(optionKey) {
      if (unmounted || props.disabled || mutating.value || !normalizedPreset.value) {
        return;
      }
      const cur = runtimeOptions.value;
      const nextPayload = {
        expectedRevision: effectiveRevision.value,
        [optionKey]: !cur[optionKey],
      };
      mutating.value = true;
      actionError.value = "";
      try {
        await props.callAction("update_preset_options", nextPayload);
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

    function setActiveSlot(slotKey) {
      activeSlot.value = slotKey;
    }

    return {
      t,
      expanded,
      activeSlot,
      showIsolationPlugins,
      libraryPresets,
      listLoading,
      mutating,
      actionError,
      normalizedIsolation,
      normalizedProviderCaps,
      normalizedPreset,
      effectiveRevision,
      selectedPresetIdValue,
      builtInPresets,
      importedPresets,
      missingActivePresetOption,
      allGroups,
      tailGroups,
      depthGroups,
      headGroups,
      headTotalCount,
      depthTotalCount,
      tailTotalCount,
      samplingEntries,
      runtimeOptions,
      hasPrefillContent,
      regexRuleCount,
      promptRegexCount,
      displayRegexCount,
      samplingCapabilityState,
      prefillCapabilityState,
      canToggleSampling,
      canToggleRegex,
      canToggleDisplayRegex,
      canTogglePrefill,
      canToggleSquash,
      isBuiltInPreset,
      canUpgradeBuiltIn,
      hasSystemBlocks,
      isPureTavernZeroTool,
      canToggleSystemRole,
      providerTierLabel,
      capabilityChips,
      isolationTooltip,
      isolationBadgeLabel: computed(() =>
        formatIsolationBadgeLabel(t, normalizedIsolation.value),
      ),
      loadLibraryPresets,
      refreshAll,
      toggleExpanded,
      openPresetLibraryTab,
      onSelectPresetChange,
      upgradeBuiltInPreset,
      toggleBlock,
      resetPresetBlocks,
      toggleRuntimeOption,
      setActiveSlot,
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
              isBuiltInPreset
                ? t('presetActiveTotalShort', {
                    active: normalizedPreset.activeCount,
                    total: normalizedPreset.blocks.length,
                  })
                : t('presetActiveCountsShort', {
                    tail: normalizedPreset.activeTailCount,
                    depth: normalizedPreset.activeDepthCount,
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

      <div
        v-if="normalizedIsolation || normalizedProviderCaps"
        class="ktrp-rp-status-bar"
        data-testid="kt-rp-preset-status-bar"
        data-test="preset-status-bar"
      >
        <div class="ktrp-chip-row">
          <span
            v-if="normalizedIsolation"
            class="ktrp-chip ktrp-kv-pill"
            :class="
              normalizedIsolation.isolated && normalizedIsolation.hostToolsCount === 0
                ? 'is-ok'
                : 'is-warn'
            "
            :title="isolationTooltip"
            data-testid="kt-rp-preset-isolation-badge"
            data-test="preset-isolation-badge"
          >
            {{ isolationBadgeLabel }}
          </span>
          <button
            v-if="normalizedIsolation && normalizedIsolation.disabledPlugins.length"
            type="button"
            class="ktrp-chip ktrp-rp-status-btn"
            :aria-expanded="String(showIsolationPlugins)"
            :title="isolationTooltip"
            data-testid="kt-rp-preset-isolation-plugins-btn"
            data-test="preset-isolation-disabled-count"
            @click="showIsolationPlugins = !showIsolationPlugins"
          >
            {{ t('presetIsolationDisabledCount', { count: normalizedIsolation.disabledPlugins.length }) }}
          </button>
          <span
            v-if="normalizedProviderCaps"
            class="ktrp-chip ktrp-chip--accent"
            data-testid="kt-rp-preset-provider-tier"
            data-test="preset-provider-tier"
          >
            {{ providerTierLabel }}
          </span>
          <span
            v-for="cap in capabilityChips"
            :key="cap.key"
            class="ktrp-chip ktrp-kv-pill ktrp-rp-cap-chip"
            :class="cap.toneClass"
            :title="cap.title"
            :data-test="'preset-cap-' + cap.key"
          >
            {{ cap.label }}
          </span>
        </div>

        <div
          v-if="showIsolationPlugins && normalizedIsolation && normalizedIsolation.disabledPlugins.length"
          class="ktrp-rp-status-notes"
          data-testid="kt-rp-preset-isolation-plugins-list"
        >
          <span class="ktrp-muted">{{ t('presetIsolationDisabledPluginsLabel') }}</span>
          <span class="ktrp-mono-text">{{ normalizedIsolation.disabledPlugins.join(', ') }}</span>
        </div>

        <ul
          v-if="normalizedProviderCaps && normalizedProviderCaps.notes.length"
          class="ktrp-rp-degradation-list"
          data-testid="kt-rp-preset-provider-notes"
          data-test="preset-provider-notes"
        >
          <li v-for="(note, idx) in normalizedProviderCaps.notes" :key="idx">
            {{ note }}
          </li>
        </ul>
      </div>

      <div
        v-if="canUpgradeBuiltIn"
        class="ktrp-rp-status-bar"
        data-testid="kt-rp-preset-update-bar"
        data-test="preset-update-bar"
      >
        <div class="ktrp-row-between">
          <span
            v-if="normalizedPreset.builtinVersion && normalizedPreset.latestVersion"
            class="ktrp-chip ktrp-kv-pill is-warn"
            data-testid="kt-rp-preset-version-badge"
          >
            {{
              t('presetUpdateAvailableHint', {
                current: normalizedPreset.builtinVersion,
                latest: normalizedPreset.latestVersion,
              })
            }}
          </span>
          <ActionButton
            size="sm"
            variant="primary"
            :disabled="disabled || mutating"
            data-testid="kt-rp-preset-upgrade-btn"
            data-test="preset-upgrade-btn"
            @click="upgradeBuiltInPreset"
          >
            {{ t('presetUpgradeKeepSelectionsBtn') }}
          </ActionButton>
        </div>
      </div>

      <div
        v-if="actionError"
        class="ktrp-banner ktrp-banner--error"
        role="alert"
        data-testid="kt-rp-preset-error"
      >
        <span>{{ actionError }}</span>
        <ActionButton size="sm" @click="actionError = ''">{{ t('dismissBtn') }}</ActionButton>
      </div>

      <div v-if="expanded" class="ktrp-preset-controls-body" data-testid="kt-rp-preset-body">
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
          <!-- Runtime Engine Options Bar (CAS RPC update_preset_options) -->
          <div
            class="ktrp-preset-runtime-bar"
            data-testid="kt-rp-preset-runtime-options"
            data-test="preset-runtime-options"
          >
            <div class="ktrp-preset-runtime-row">
              <button
                type="button"
                role="switch"
                :aria-checked="String(runtimeOptions.applySampling)"
                class="ktrp-preset-chip-switch"
                :class="{ 'is-active': runtimeOptions.applySampling }"
                :disabled="disabled || mutating || !canToggleSampling"
                data-testid="kt-rp-preset-opt-sampling"
                data-test="preset-opt-sampling"
                @click="toggleRuntimeOption('applySampling')"
              >
                <span class="ktrp-preset-btn-dot" aria-hidden="true" />
                <span>{{ t('presetOptApplySampling') }}</span>
              </button>

              <button
                type="button"
                role="switch"
                :aria-checked="String(runtimeOptions.applyPromptRegex)"
                class="ktrp-preset-chip-switch"
                :class="{ 'is-active': runtimeOptions.applyPromptRegex }"
                :disabled="disabled || mutating || !canToggleRegex"
                data-testid="kt-rp-preset-opt-regex"
                data-test="preset-opt-regex"
                @click="toggleRuntimeOption('applyPromptRegex')"
              >
                <span class="ktrp-preset-btn-dot" aria-hidden="true" />
                <span>{{ t('presetOptPromptRegex') }}</span>
                <span v-if="promptRegexCount > 0" class="ktrp-chip ktrp-preset-flag-badge">
                  {{ promptRegexCount }}
                </span>
              </button>

              <button
                type="button"
                role="switch"
                :aria-checked="String(runtimeOptions.applyDisplayRegex)"
                class="ktrp-preset-chip-switch"
                :class="{ 'is-active': runtimeOptions.applyDisplayRegex }"
                :disabled="disabled || mutating || !canToggleDisplayRegex"
                data-testid="kt-rp-preset-opt-display-regex"
                data-test="preset-opt-display-regex"
                @click="toggleRuntimeOption('applyDisplayRegex')"
              >
                <span class="ktrp-preset-btn-dot" aria-hidden="true" />
                <span>{{ t('presetOptDisplayRegex') }}</span>
                <span v-if="displayRegexCount > 0" class="ktrp-chip ktrp-preset-flag-badge">
                  {{ displayRegexCount }}
                </span>
              </button>

              <button
                type="button"
                role="switch"
                :aria-checked="String(runtimeOptions.allowPrefill)"
                class="ktrp-preset-chip-switch"
                :class="{ 'is-active': runtimeOptions.allowPrefill }"
                :disabled="disabled || mutating || !canTogglePrefill"
                data-testid="kt-rp-preset-opt-prefill"
                data-test="preset-opt-prefill"
                @click="toggleRuntimeOption('allowPrefill')"
              >
                <span class="ktrp-preset-btn-dot" aria-hidden="true" />
                <span>{{ t('presetOptAllowPrefill') }}</span>
              </button>

              <button
                type="button"
                role="switch"
                :aria-checked="String(runtimeOptions.allowSystemRole)"
                class="ktrp-preset-chip-switch"
                :class="{ 'is-active': runtimeOptions.allowSystemRole }"
                :disabled="disabled || mutating || !canToggleSystemRole"
                data-testid="kt-rp-preset-opt-system-role"
                data-test="preset-opt-system-role"
                @click="toggleRuntimeOption('allowSystemRole')"
              >
                <span class="ktrp-preset-btn-dot" aria-hidden="true" />
                <span>{{ t('presetOptAllowSystemRole') }}</span>
              </button>

              <button
                type="button"
                role="switch"
                :aria-checked="String(runtimeOptions.squashMessages)"
                class="ktrp-preset-chip-switch"
                :class="{ 'is-active': runtimeOptions.squashMessages }"
                :disabled="disabled || mutating || !canToggleSquash"
                data-testid="kt-rp-preset-opt-squash"
                data-test="preset-opt-squash"
                @click="toggleRuntimeOption('squashMessages')"
              >
                <span class="ktrp-preset-btn-dot" aria-hidden="true" />
                <span>{{ t('presetOptSquashMessages') }}</span>
              </button>
            </div>

            <div
              v-if="samplingEntries.length"
              class="ktrp-chip-row"
              data-testid="kt-rp-preset-runtime-sampling-pills"
            >
              <span
                v-for="entry in samplingEntries"
                :key="entry.key"
                class="ktrp-chip ktrp-mono-chip"
                :class="{ 'ktrp-chip--accent': runtimeOptions.applySampling }"
              >
                {{ entry.text }}
              </span>
            </div>

            <details class="ktrp-diag-details" data-testid="kt-rp-preset-runtime-hints-details">
              <summary class="ktrp-diag-summary">{{ t('presetRuntimeHintsTitle') }}</summary>
              <div class="ktrp-diag-body ktrp-preset-runtime-hints">
              <p v-if="!samplingEntries.length" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptSamplingEmptyHint') }}
              </p>
              <p v-else-if="samplingCapabilityState === 'forwardable'" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptSamplingForwardableHint') }}
              </p>
              <p v-else-if="samplingCapabilityState === 'endpoint_dependent'" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptSamplingEndpointHint') }}
              </p>
              <p v-else-if="samplingCapabilityState === 'unmapped'" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptSamplingUnmappedHint') }}
              </p>
              <p v-else class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptSamplingUnsupportedHint') }}
              </p>
              <p v-if="!promptRegexCount" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptRegexEmptyHint') }}
              </p>
              <p v-else class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptRegexKvHint') }}
              </p>
              <p v-if="!displayRegexCount" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptDisplayRegexEmptyHint') }}
              </p>
              <p v-else class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptDisplayRegexHint') }}
              </p>
              <p v-if="!hasPrefillContent" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptPrefillEmptyHint') }}
              </p>
              <p v-else-if="prefillCapabilityState === 'forwardable'" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptPrefillForwardableHint') }}
              </p>
              <p v-else-if="prefillCapabilityState === 'endpoint_dependent'" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptPrefillEndpointHint') }}
              </p>
              <p v-else-if="prefillCapabilityState === 'unmapped'" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptPrefillUnmappedHint') }}
              </p>
              <p v-else class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptPrefillUnsupportedHint') }}
              </p>
              <p v-if="isBuiltInPreset" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptSystemRoleBuiltInHint') }}
              </p>
              <p v-else-if="!hasSystemBlocks" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptSystemRoleEmptyHint') }}
              </p>
              <p v-else-if="!isPureTavernZeroTool" class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptSystemRoleRequiresTavernHint') }}
              </p>
              <p v-else class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptSystemRoleResetHint') }}
              </p>
              <p class="ktrp-muted ktrp-director-hint">
                {{ t('presetOptSquashHint') }}
              </p>
              </div>
            </details>
          </div>

          <!-- Built-in Preset: flat full group list (no 3-slot tabs) -->
          <div
            v-if="isBuiltInPreset"
            class="ktrp-preset-slot-section"
            data-testid="kt-rp-preset-builtin-section"
            data-test="preset-builtin-section"
          >
            <p v-if="!allGroups.length" class="ktrp-muted">
              {{ t('presetNoBlocks') }}
            </p>
            <PresetGroupList
              v-else
              :groups="allGroups"
              :busy="disabled || mutating"
              :show-slot-meta="false"
              :on-toggle="toggleBlock"
            />
          </div>

          <!-- Third-Party Preset: 3-Slot Tabs (Head / @Depth / Tail) -->
          <template v-else>
          <div
            class="ktrp-preset-slot-tabs"
            role="tablist"
            :aria-label="t('presetControlsTitle')"
            data-testid="kt-rp-preset-slot-tabs"
            data-test="preset-slot-tabs"
          >
            <button
              type="button"
              role="tab"
              :aria-selected="String(activeSlot === 'head')"
              class="ktrp-preset-slot-tab"
              :class="{ 'is-active': activeSlot === 'head' }"
              data-testid="kt-rp-preset-slot-tab-head"
              data-test="preset-slot-tab-head"
              @click="setActiveSlot('head')"
            >
              {{ t('presetTabHead', { active: normalizedPreset.activeHeadCount, total: headTotalCount }) }}
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="String(activeSlot === 'at_depth')"
              class="ktrp-preset-slot-tab"
              :class="{ 'is-active': activeSlot === 'at_depth' }"
              data-testid="kt-rp-preset-slot-tab-at_depth"
              data-test="preset-slot-tab-depth"
              @click="setActiveSlot('at_depth')"
            >
              {{ t('presetTabDepth', { active: normalizedPreset.activeDepthCount, total: depthTotalCount }) }}
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="String(activeSlot === 'tail')"
              class="ktrp-preset-slot-tab"
              :class="{ 'is-active': activeSlot === 'tail' }"
              data-testid="kt-rp-preset-slot-tab-tail"
              data-test="preset-slot-tab-tail"
              @click="setActiveSlot('tail')"
            >
              {{ t('presetTabTail', { active: normalizedPreset.activeTailCount, total: tailTotalCount }) }}
            </button>
          </div>

          <!-- Head Slot Panel -->
          <div
            v-if="activeSlot === 'head'"
            role="tabpanel"
            class="ktrp-preset-slot-section"
            data-testid="kt-rp-preset-head-section"
          >
            <div class="ktrp-row-between">
              <span class="ktrp-label">{{ t('presetHeadSectionTitle') }}</span>
              <span class="ktrp-chip ktrp-kv-pill is-warn">
                {{ t('presetHeadCacheNoticeBadge') }}
              </span>
            </div>
            <p class="ktrp-muted ktrp-director-hint">
              {{ t('presetHeadHelperNote') }}
            </p>
            <p v-if="!headGroups.length" class="ktrp-muted">
              {{ t('presetNoHeadBlocks') }}
            </p>
            <PresetGroupList
              v-else
              :groups="headGroups"
              :busy="disabled || mutating"
              :on-toggle="toggleBlock"
            />
          </div>

          <!-- @Depth Slot Panel -->
          <div
            v-else-if="activeSlot === 'at_depth'"
            role="tabpanel"
            class="ktrp-preset-slot-section"
            data-testid="kt-rp-preset-depth-section"
          >
            <div class="ktrp-row-between">
              <span class="ktrp-label">{{ t('presetDepthSectionTitle') }}</span>
              <span class="ktrp-chip ktrp-kv-pill is-info">
                {{ t('presetDepthBadge') }}
              </span>
            </div>
            <p class="ktrp-muted ktrp-director-hint">
              {{ t('presetDepthHelperNote') }}
            </p>
            <p v-if="!depthGroups.length" class="ktrp-muted">
              {{ t('presetNoDepthBlocks') }}
            </p>
            <PresetGroupList
              v-else
              :groups="depthGroups"
              :busy="disabled || mutating"
              :on-toggle="toggleBlock"
            />
          </div>

          <!-- Tail Slot Panel -->
          <div
            v-else
            role="tabpanel"
            class="ktrp-preset-slot-section"
            data-testid="kt-rp-preset-tail-section"
          >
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
          </template>
        </template>
      </div>
    </section>
  `,
};
