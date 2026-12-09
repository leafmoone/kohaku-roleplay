import { computed, ref, watch } from "vue";
import {
  ActionButton,
  confirm,
  notify,
  openTab,
  useOwner,
} from "@kohakuterrarium/ui-sdk";

import {
  DEFAULT_MAX_PRESET_BYTES,
  base64ToUint8Array,
  formatPresetIssueLabel,
  formatSamplingEntries,
  groupPresetBlocksBySlot,
  normalizePresetBlocks,
  normalizePresetDiagnostics,
  normalizePresetGroups,
  normalizePresetRegexRules,
  normalizePresetSampling,
  normalizePresetSummary,
  readFileAsBase64,
  resolvePresetRegexCounts,
  sanitizeDownloadFilename,
  stripPresetExtension,
  validatePresetFile,
} from "./helpers.js";
import { useRoleplayText } from "./strings.js";

/**
 * Package-scoped Preset Library tab (owner: CardCatalog).
 * Lists built-in and user-imported SillyTavern/native presets, supports read-only
 * preview with clean-only macro stripping diagnostics, ST JSON export, and deletion.
 */
export const PresetLibraryView = {
  name: "RoleplayPresetLibraryView",
  components: {
    ActionButton,
  },
  setup() {
    const owner = useOwner();
    const t = useRoleplayText();

    const fileInput = ref(null);
    const query = ref("");
    const selectedId = ref("");
    const detail = ref(null);
    const detailLoading = ref(false);
    const detailError = ref("");
    const detailReloadTick = ref(0);
    const busy = ref(false);
    const exporting = ref(false);
    const actionError = ref("");
    const pendingImportedPreset = ref(null);

    const previewDraft = ref(null);
    const previewName = ref("");
    const previewCleanOnly = ref(true);
    const previewNameEdited = ref(false);
    const expandedBlocks = ref({});

    let detailSeq = 0;
    let previewSeq = 0;

    const state = computed(() => owner.state.value || {});
    const maxPresetBytes = computed(
      () => Number(state.value.maxPresetBytes) || DEFAULT_MAX_PRESET_BYTES,
    );
    const maxPresetMiB = computed(
      () => Math.round((maxPresetBytes.value / (1024 * 1024)) * 10) / 10,
    );
    const presets = computed(() =>
      Array.isArray(state.value.presets)
        ? state.value.presets.map(normalizePresetSummary).filter(Boolean)
        : [],
    );
    const defaultPresetId = computed(() =>
      typeof state.value.defaultPresetId === "string" ? state.value.defaultPresetId : "",
    );
    const filteredPresets = computed(() => {
      const q = query.value.trim().toLowerCase();
      if (!q) return presets.value;
      return presets.value.filter((preset) => {
        const name = String(preset.name || "").toLowerCase();
        const desc = String(preset.description || "").toLowerCase();
        return name.includes(q) || desc.includes(q);
      });
    });
    const selectedPreset = computed(
      () => presets.value.find((preset) => preset.id === selectedId.value) || null,
    );

    const isPreviewMode = computed(() => Boolean(previewDraft.value));
    const activePreset = computed(() => {
      if (previewDraft.value) {
        return previewDraft.value;
      }
      return detail.value;
    });
    const activeDiagnostics = computed(() =>
      normalizePresetDiagnostics(activePreset.value?.diagnostics),
    );
    const activeGroups = computed(() =>
      normalizePresetGroups(activePreset.value?.groups),
    );
    const activeBlocks = computed(() =>
      normalizePresetBlocks(activePreset.value?.blocks),
    );
    const tailGroups = computed(() =>
      groupPresetBlocksBySlot(activeGroups.value, activeBlocks.value, "tail"),
    );
    const depthGroups = computed(() =>
      groupPresetBlocksBySlot(activeGroups.value, activeBlocks.value, "at_depth"),
    );
    const headGroups = computed(() =>
      groupPresetBlocksBySlot(activeGroups.value, activeBlocks.value, "head"),
    );
    const activeSamplingEntries = computed(() =>
      formatSamplingEntries(activePreset.value?.sampling),
    );
    const activeStopStringCount = computed(() => {
      const preset = activePreset.value;
      if (!preset) return 0;
      const samplingStops = Array.isArray(preset.sampling?.stopStrings)
        ? preset.sampling.stopStrings.length
        : 0;
      if (samplingStops > 0) return samplingStops;
      if (Number.isInteger(preset.stopStringCount)) {
        return Math.max(0, preset.stopStringCount);
      }
      if (!isPreviewMode.value && selectedPreset.value) {
        return selectedPreset.value.stopStringCount || 0;
      }
      return 0;
    });
    const activeRegexRules = computed(() =>
      normalizePresetRegexRules(activePreset.value?.regexRules),
    );
    const activePromptRegexCount = computed(() => {
      const preset = activePreset.value;
      if (!preset) return 0;
      if (Number.isInteger(preset.promptRegexCount)) {
        return Math.max(0, preset.promptRegexCount);
      }
      if (activeRegexRules.value.length) {
        return activeRegexRules.value.filter((rule) => rule.enabled && rule.promptOnly).length;
      }
      if (activeDiagnostics.value && Number.isInteger(activeDiagnostics.value.promptRegexCount)) {
        return activeDiagnostics.value.promptRegexCount;
      }
      if (!isPreviewMode.value && selectedPreset.value) {
        return selectedPreset.value.promptRegexCount;
      }
      return 0;
    });
    const activeDisplayRegexCount = computed(() => {
      const preset = activePreset.value;
      if (!preset) return 0;
      if (Number.isInteger(preset.displayRegexCount)) {
        return Math.max(0, preset.displayRegexCount);
      }
      if (activeRegexRules.value.length) {
        return activeRegexRules.value.filter((rule) => rule.enabled && rule.markdownOnly).length;
      }
      if (activeDiagnostics.value && Number.isInteger(activeDiagnostics.value.displayRegexCount)) {
        return activeDiagnostics.value.displayRegexCount;
      }
      if (!isPreviewMode.value && selectedPreset.value) {
        return selectedPreset.value.displayRegexCount;
      }
      return 0;
    });
    const activePrefill = computed(() =>
      typeof activePreset.value?.prefill === "string" ? activePreset.value.prefill : "",
    );
    const slotSections = computed(() => [
      {
        key: "head",
        titleKey: "presetHeadSectionTitle",
        badgeKey: "presetHeadCacheNoticeBadge",
        badgeClass: "is-warn",
        emptyKey: "presetNoHeadBlocks",
        testId: "kt-rp-preset-detail-head",
        groups: headGroups.value,
      },
      {
        key: "at_depth",
        titleKey: "presetDepthSectionTitle",
        badgeKey: "presetDepthBadge",
        badgeClass: "is-info",
        emptyKey: "presetNoDepthBlocks",
        testId: "kt-rp-preset-detail-depth",
        groups: depthGroups.value,
      },
      {
        key: "tail",
        titleKey: "presetTailSectionTitle",
        badgeKey: "presetTailNoCacheImpactBadge",
        badgeClass: "is-ok",
        emptyKey: "presetNoTailBlocks",
        testId: "kt-rp-preset-detail-tail",
        groups: tailGroups.value,
      },
    ]);
    const diagnosticIssueEntries = computed(() => {
      const counts = activeDiagnostics.value?.issueCounts || {};
      return Object.entries(counts)
        .filter(([, count]) => Number(count) > 0)
        .map(([code, count]) => ({ code, count }));
    });

    watch(
      presets,
      (list) => {
        if (!list.length) {
          selectedId.value = "";
          detail.value = null;
          return;
        }
        if (!list.some((preset) => preset.id === selectedId.value)) {
          selectedId.value = list[0].id;
        }
      },
      { immediate: true },
    );

    watch(
      () => [selectedId.value, owner.status.value, detailReloadTick.value],
      async ([id, status], _, onCleanup) => {
        let stale = false;
        onCleanup(() => {
          stale = true;
        });
        const seq = ++detailSeq;
        detailError.value = "";
        if (!id || status !== "ready") {
          detail.value = null;
          detailLoading.value = false;
          return;
        }
        detailLoading.value = true;
        try {
          const result = await owner.call("preset_detail", { id });
          if (!stale && seq === detailSeq) {
            if (result) {
              const sampling = normalizePresetSampling(result.sampling);
              const regexRules = normalizePresetRegexRules(result.regexRules);
              const { promptRegexCount, displayRegexCount } = resolvePresetRegexCounts(
                result,
                regexRules,
              );
              const stopStringCount = Number.isInteger(result.stopStringCount)
                ? Math.max(0, result.stopStringCount)
                : sampling.stopStrings.length;
              detail.value = {
                ...result,
                sampling,
                stopStringCount,
                regexRules,
                promptRegexCount,
                displayRegexCount,
                prefill: typeof result.prefill === "string" ? result.prefill : "",
                diagnostics: normalizePresetDiagnostics(result.diagnostics),
                groups: normalizePresetGroups(result.groups),
                blocks: normalizePresetBlocks(result.blocks),
              };
            } else {
              detail.value = null;
            }
          }
        } catch (err) {
          if (!stale && seq === detailSeq) {
            detail.value = null;
            detailError.value = err?.message || String(err);
          }
        } finally {
          if (!stale && seq === detailSeq) {
            detailLoading.value = false;
          }
        }
      },
      { immediate: true },
    );

    function resetExpandedBlocks() {
      expandedBlocks.value = {};
    }

    function isBlockExpanded(blockId) {
      return Boolean(expandedBlocks.value[blockId]);
    }

    function toggleBlockExpanded(blockId) {
      expandedBlocks.value = {
        ...expandedBlocks.value,
        [blockId]: !expandedBlocks.value[blockId],
      };
    }

    function retryDetailLoad() {
      if (!selectedId.value) return;
      detailReloadTick.value += 1;
    }

    function selectPreset(id) {
      if (busy.value) return;
      previewSeq += 1;
      previewDraft.value = null;
      previewName.value = "";
      previewCleanOnly.value = true;
      previewNameEdited.value = false;
      actionError.value = "";
      pendingImportedPreset.value = null;
      resetExpandedBlocks();
      if (selectedId.value === id) {
        if (!detail.value || detailError.value) {
          detailReloadTick.value += 1;
        }
      } else {
        selectedId.value = id;
      }
    }

    function openCardLibraryTab() {
      try {
        openTab("kohaku-roleplay/studio");
      } catch (err) {
        actionError.value = err?.message || String(err);
      }
    }

    function openWorldbookLibraryTab() {
      try {
        openTab("kohaku-roleplay/worldbooks");
      } catch (err) {
        actionError.value = err?.message || String(err);
      }
    }

    function triggerChooseFile() {
      if (busy.value) return;
      fileInput.value?.click();
    }

    async function runPreviewRequest(base64, fallbackName, cleanOnly, preserveEditedName) {
      const seq = ++previewSeq;
      busy.value = true;
      actionError.value = "";
      try {
        const result = await owner.call("preview_preset", {
          data: base64,
          name: fallbackName,
          cleanOnly: Boolean(cleanOnly),
        });
        if (seq !== previewSeq) return false;
        const serverName =
          typeof result?.name === "string" && result.name.trim()
            ? result.name.trim()
            : fallbackName;
        const resolvedName =
          preserveEditedName && previewNameEdited.value && previewName.value.trim()
            ? previewName.value.trim()
            : serverName;
        resetExpandedBlocks();
        previewName.value = resolvedName;
        previewCleanOnly.value = Boolean(cleanOnly);
        const previewSampling = normalizePresetSampling(result?.sampling);
        const previewRegexRules = normalizePresetRegexRules(result?.regexRules);
        const { promptRegexCount, displayRegexCount } = resolvePresetRegexCounts(
          result,
          previewRegexRules,
        );
        const stopStringCount = Number.isInteger(result?.stopStringCount)
          ? Math.max(0, result.stopStringCount)
          : previewSampling.stopStrings.length;
        previewDraft.value = {
          data: base64,
          name: serverName,
          description: typeof result?.description === "string" ? result.description.trim() : "",
          sampling: previewSampling,
          stopStringCount,
          regexRules: previewRegexRules,
          promptRegexCount,
          displayRegexCount,
          prefill: typeof result?.prefill === "string" ? result.prefill : "",
          diagnostics: normalizePresetDiagnostics(result?.diagnostics),
          groups: normalizePresetGroups(result?.groups),
          blocks: normalizePresetBlocks(result?.blocks),
        };
        return true;
      } catch (err) {
        if (seq === previewSeq) {
          if (!preserveEditedName) {
            previewDraft.value = null;
            previewName.value = "";
            previewNameEdited.value = false;
          }
          actionError.value = err?.message || String(err);
        }
        return false;
      } finally {
        if (seq === previewSeq) {
          busy.value = false;
        }
      }
    }

    async function handleFileChange(event) {
      const file = event.target?.files?.[0];
      if (event.target) event.target.value = "";
      if (!file || busy.value) return;

      previewSeq += 1;
      previewDraft.value = null;
      previewName.value = "";
      previewCleanOnly.value = true;
      previewNameEdited.value = false;
      actionError.value = "";
      pendingImportedPreset.value = null;
      resetExpandedBlocks();

      const check = validatePresetFile(file, maxPresetBytes.value);
      if (!check.ok) {
        actionError.value =
          check.code === "type"
            ? t("presetInvalidType")
            : t("presetSizeLimitError", { mb: maxPresetMiB.value });
        return;
      }

      const defaultName = stripPresetExtension(file.name);
      try {
        const base64 = await readFileAsBase64(file);
        await runPreviewRequest(base64, defaultName, true, false);
      } catch (err) {
        actionError.value = err?.message || String(err);
      }
    }

    async function togglePreviewCleanOnly(event) {
      const draft = previewDraft.value;
      if (!draft || busy.value) return;
      const nextCleanOnly = Boolean(event?.target?.checked);
      const previousCleanOnly = previewCleanOnly.value;
      previewCleanOnly.value = nextCleanOnly;
      const ok = await runPreviewRequest(
        draft.data,
        previewName.value.trim() || draft.name,
        nextCleanOnly,
        true,
      );
      if (!ok) {
        previewCleanOnly.value = previousCleanOnly;
      }
    }

    function onPreviewNameInput() {
      previewNameEdited.value = true;
    }

    function discardPreview() {
      if (busy.value) return;
      previewSeq += 1;
      previewDraft.value = null;
      previewName.value = "";
      previewCleanOnly.value = true;
      previewNameEdited.value = false;
      actionError.value = "";
      resetExpandedBlocks();
    }

    async function confirmImport() {
      const draft = previewDraft.value;
      if (!draft || busy.value) return;
      const finalName = previewName.value.trim() || draft.name;
      const seq = ++previewSeq;
      busy.value = true;
      actionError.value = "";
      pendingImportedPreset.value = null;
      try {
        const imported = await owner.call("import_preset", {
          data: draft.data,
          name: finalName,
          cleanOnly: Boolean(previewCleanOnly.value),
        });
        const importedId = typeof imported?.id === "string" ? imported.id : "";
        const importedName =
          typeof imported?.name === "string" && imported.name.trim()
            ? imported.name.trim()
            : finalName;
        previewDraft.value = null;
        previewName.value = "";
        previewCleanOnly.value = true;
        previewNameEdited.value = false;
        resetExpandedBlocks();
        const refreshed = await owner.refresh();
        if (!refreshed || owner.status.value !== "ready") {
          pendingImportedPreset.value = { id: importedId, name: importedName };
          return;
        }
        pendingImportedPreset.value = null;
        if (importedId) {
          if (selectedId.value === importedId) {
            detailReloadTick.value += 1;
          } else {
            selectedId.value = importedId;
          }
        }
        notify(t("presetImportedToast"), "success");
      } catch (err) {
        actionError.value = err?.message || String(err);
      } finally {
        if (seq === previewSeq) {
          busy.value = false;
        }
      }
    }

    async function exportSelectedPreset() {
      const preset = selectedPreset.value;
      if (!preset || isPreviewMode.value || busy.value || exporting.value) return;
      exporting.value = true;
      actionError.value = "";
      try {
        const result = await owner.call("export_preset", { id: preset.id });
        const bytes = base64ToUint8Array(result?.data);
        const blob = new Blob([bytes], { type: "application/json" });
        const filename = sanitizeDownloadFilename(result?.name || preset.name, "json");
        const url = URL.createObjectURL(blob);
        try {
          const link = document.createElement("a");
          link.href = url;
          link.download = filename;
          link.style.display = "none";
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        notify(t("exportCardSuccess", { filename }), "success");
      } catch (err) {
        actionError.value = err?.message || String(err);
      } finally {
        exporting.value = false;
      }
    }

    async function removeSelectedPreset() {
      const preset = selectedPreset.value;
      if (!preset || preset.builtIn || isPreviewMode.value || busy.value || exporting.value) return;
      const accepted = await confirm(
        t("presetRemoveConfirm", { name: preset.name }),
        t("presetRemoveTitle"),
      );
      if (!accepted) return;

      busy.value = true;
      actionError.value = "";
      pendingImportedPreset.value = null;
      try {
        const nextState = await owner.call("remove_preset", { id: preset.id });
        if (nextState && typeof nextState === "object") {
          owner.state.value = nextState;
          owner.status.value = "ready";
          owner.error.value = "";
        } else {
          const refreshed = await owner.refresh();
          if (!refreshed || owner.status.value !== "ready") {
            return;
          }
        }
        resetExpandedBlocks();
        notify(t("presetRemovedToast"), "success");
      } catch (err) {
        actionError.value = err?.message || String(err);
      } finally {
        busy.value = false;
      }
    }

    async function refreshLibrary() {
      if (busy.value) return;
      actionError.value = "";
      const pending = pendingImportedPreset.value;
      try {
        const refreshed = await owner.refresh();
        if (!refreshed || owner.status.value !== "ready") {
          return;
        }
        if (pending) {
          pendingImportedPreset.value = null;
          if (pending.id) {
            if (selectedId.value === pending.id) {
              detailReloadTick.value += 1;
            } else {
              selectedId.value = pending.id;
            }
          }
          notify(t("presetImportedToast"), "success");
          return;
        }
        if (selectedId.value && (!detail.value || detailError.value)) {
          detailReloadTick.value += 1;
        }
      } catch (err) {
        actionError.value = err?.message || String(err);
      }
    }

    function issueLabel(code, count) {
      return formatPresetIssueLabel(t, code, count);
    }

    function formatBadgeLabel(format) {
      if (format === "native") return t("presetFormatNative");
      if (format === "sillytavern") return t("presetFormatSillyTavern");
      return format || "";
    }

    function formatRegexDepthRange(rule) {
      if (!rule) return "";
      const hasMin = Number.isInteger(rule.minDepth);
      const hasMax = Number.isInteger(rule.maxDepth);
      if (hasMin && hasMax) return t("presetRegexDepthRange", { min: rule.minDepth, max: rule.maxDepth });
      if (hasMin) return t("presetRegexDepthMin", { min: rule.minDepth });
      if (hasMax) return t("presetRegexDepthMax", { max: rule.maxDepth });
      return "";
    }

    function truncateRegexPattern(pattern) {
      const raw = typeof pattern === "string" ? pattern : "";
      if (raw.length <= 140) return raw;
      return `${raw.slice(0, 137)}...`;
    }

    return {
      owner,
      t,
      fileInput,
      query,
      selectedId,
      selectedPreset,
      detail,
      detailLoading,
      detailError,
      busy,
      exporting,
      actionError,
      pendingImportedPreset,
      previewDraft,
      previewName,
      previewCleanOnly,
      isPreviewMode,
      activePreset,
      activeDiagnostics,
      activeSamplingEntries,
      activeStopStringCount,
      activeRegexRules,
      activePromptRegexCount,
      activeDisplayRegexCount,
      activePrefill,
      slotSections,
      diagnosticIssueEntries,
      maxPresetMiB,
      defaultPresetId,
      presets,
      filteredPresets,
      isBlockExpanded,
      toggleBlockExpanded,
      selectPreset,
      retryDetailLoad,
      openCardLibraryTab,
      openWorldbookLibraryTab,
      triggerChooseFile,
      handleFileChange,
      togglePreviewCleanOnly,
      onPreviewNameInput,
      discardPreview,
      confirmImport,
      exportSelectedPreset,
      removeSelectedPreset,
      refreshLibrary,
      issueLabel,
      formatBadgeLabel,
      formatRegexDepthRange,
      truncateRegexPattern,
    };
  },
  template: `
    <section
      class="ktrp-library ktrp-library--tab"
      :aria-label="t('presetLibraryTitle')"
      :aria-busy="busy"
      data-testid="kt-rp-preset-library"
    >
      <div class="ktrp-library-banner" data-testid="kt-rp-preset-discovery">
        <div class="ktrp-library-banner-copy">
          <details class="ktrp-details-inline" data-testid="kt-rp-preset-discovery-details">
            <summary class="ktrp-diag-summary">{{ t('studioDiscoverySummary') }}</summary>
            <div class="ktrp-diag-body">
              <p class="ktrp-muted">{{ t('presetLibraryScope') }}</p>
            </div>
          </details>
        </div>
        <div class="ktrp-library-banner-actions">
          <ActionButton
            size="sm"
            variant="ghost"
            icon="i-carbon-book"
            data-testid="kt-rp-open-cards-tab-btn"
            @click="openCardLibraryTab"
          >
            {{ t('openCardLibraryBtn') }}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="ghost"
            icon="i-carbon-notebook"
            data-testid="kt-rp-open-worldbooks-tab-btn"
            @click="openWorldbookLibraryTab"
          >
            {{ t('openWorldbookLibraryBtn') }}
          </ActionButton>
        </div>
      </div>

      <div
        v-if="pendingImportedPreset"
        class="ktrp-banner ktrp-banner--info"
        role="alert"
        data-testid="kt-rp-preset-imported-refresh-error"
      >
        <span>
          {{ t('presetImportedRefreshFailed', { name: pendingImportedPreset.name }) }}
          <small v-if="owner.error.value">{{ owner.error.value }}</small>
        </span>
        <div class="ktrp-inline-actions">
          <ActionButton
            size="sm"
            variant="primary"
            :disabled="busy"
            data-testid="kt-rp-preset-imported-refresh-retry-btn"
            @click="refreshLibrary"
          >
            {{ t('worldbookRetryRefreshBtn') }}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="ghost"
            :disabled="busy"
            @click="pendingImportedPreset = null"
          >
            {{ t('dismissBtn') }}
          </ActionButton>
        </div>
      </div>

      <div
        v-if="!pendingImportedPreset && (owner.status.value === 'error' || owner.status.value === 'absent')"
        class="ktrp-banner ktrp-banner--error"
        role="alert"
        data-testid="kt-rp-preset-load-error"
      >
        <span>{{ t('loadFailed') }} <small v-if="owner.error.value">{{ owner.error.value }}</small></span>
        <ActionButton size="sm" @click="refreshLibrary">{{ t('retry') }}</ActionButton>
      </div>

      <p
        v-else-if="owner.status.value !== 'ready'"
        class="ktrp-muted"
        role="status"
        data-testid="kt-rp-preset-loading"
      >
        {{ t('loading') }}
      </p>

      <template v-else>
        <div
          v-if="actionError"
          class="ktrp-banner ktrp-banner--error"
          role="alert"
          data-testid="kt-rp-preset-action-error"
        >
          <span>{{ t('actionFailed') }}: {{ actionError }}</span>
          <ActionButton size="sm" @click="actionError = ''">{{ t('dismissBtn') }}</ActionButton>
        </div>

        <div class="ktrp-row-between">
          <div>
            <h3>{{ t('presetLibraryTitle') }}</h3>
            <p class="ktrp-muted">{{ t('presetSupportedHint', { mb: maxPresetMiB }) }}</p>
          </div>
          <div class="ktrp-inline-actions">
            <ActionButton
              size="sm"
              variant="ghost"
              icon="i-carbon-renew"
              :disabled="busy"
              data-testid="kt-rp-preset-refresh-btn"
              @click="refreshLibrary"
            >
              {{ t('refresh') }}
            </ActionButton>
            <ActionButton
              variant="primary"
              size="sm"
              :disabled="busy"
              data-testid="kt-rp-preset-import-btn"
              @click="triggerChooseFile"
            >
              {{ busy && !isPreviewMode ? t('presetPreviewing') : t('presetImportBtn') }}
            </ActionButton>
            <input
              ref="fileInput"
              type="file"
              accept=".json,application/json"
              hidden
              tabindex="-1"
              :disabled="busy"
              data-testid="kt-rp-preset-file-input"
              @change="handleFileChange"
            />
          </div>
        </div>

        <div class="ktrp-library-split">
          <div class="ktrp-card-pane">
            <div class="ktrp-pane-head">
              <input
                v-model="query"
                type="search"
                class="ktrp-input"
                :placeholder="t('presetSearchPlaceholder')"
                data-testid="kt-rp-preset-search"
              />
              <span class="ktrp-count" data-testid="kt-rp-preset-count">
                {{ t('presetCount', { count: filteredPresets.length }) }}
              </span>
            </div>

            <div v-if="!presets.length" class="ktrp-empty" data-testid="kt-rp-preset-empty">
              {{ t('presetEmptyLibrary') }}
            </div>
            <div v-else-if="!filteredPresets.length" class="ktrp-empty" data-testid="kt-rp-preset-no-match">
              {{ t('presetNoMatches') }}
            </div>
            <div
              v-else
              class="ktrp-card-grid"
              role="listbox"
              :aria-label="t('presetLibraryTitle')"
              data-testid="kt-rp-preset-list"
            >
              <button
                v-for="preset in filteredPresets"
                :key="preset.id"
                type="button"
                class="ktrp-card-tile"
                role="option"
                :disabled="busy"
                :aria-selected="!isPreviewMode && preset.id === selectedId"
                :data-testid="'kt-rp-preset-item-' + preset.id"
                @click="selectPreset(preset.id)"
              >
                <div class="ktrp-card-tile-meta">
                  <span class="ktrp-card-tile-name">{{ preset.name }}</span>
                  <span class="ktrp-chip-row">
                    <span
                      class="ktrp-chip"
                      :class="{ 'ktrp-chip--accent': preset.builtIn }"
                    >
                      {{ preset.builtIn ? t('presetBuiltInBadge') : t('presetImportedBadge') }}
                    </span>
                    <span
                      v-if="defaultPresetId && preset.id === defaultPresetId"
                      class="ktrp-chip ktrp-chip--accent"
                      :data-testid="'kt-rp-preset-recommended-' + preset.id"
                    >
                      {{ t('presetRecommendedBadge') }}
                    </span>
                    <span class="ktrp-chip">
                      {{
                        t('presetCountsThreeSlots', {
                          head: preset.headBlocks,
                          depth: preset.depthBlocks,
                          tail: preset.tailBlocks,
                        })
                      }}
                    </span>
                    <span
                      v-if="preset.hasSampling"
                      class="ktrp-chip ktrp-chip--info"
                      :data-testid="'kt-rp-preset-item-sampling-' + preset.id"
                    >
                      {{ t('presetHasSamplingBadge') }}
                    </span>
                    <span
                      v-if="preset.stopStringCount > 0"
                      class="ktrp-chip ktrp-chip--info"
                      :data-testid="'kt-rp-preset-item-stops-' + preset.id"
                    >
                      {{ t('presetStopStringCountBadge', { count: preset.stopStringCount }) }}
                    </span>
                    <span
                      v-if="preset.promptRegexCount > 0"
                      class="ktrp-chip ktrp-chip--info"
                      :data-testid="'kt-rp-preset-item-regex-' + preset.id"
                    >
                      {{ t('presetPromptRegexCountBadge', { count: preset.promptRegexCount }) }}
                    </span>
                    <span
                      v-if="preset.displayRegexCount > 0"
                      class="ktrp-chip ktrp-chip--accent"
                      :data-testid="'kt-rp-preset-item-display-regex-' + preset.id"
                    >
                      {{ t('presetDisplayRegexCountBadge', { count: preset.displayRegexCount }) }}
                    </span>
                    <span
                      v-if="preset.hasPrefill"
                      class="ktrp-chip ktrp-chip--info"
                      :data-testid="'kt-rp-preset-item-prefill-' + preset.id"
                    >
                      {{ t('presetHasPrefillBadge') }}
                    </span>
                    <span
                      v-if="preset.flaggedBlocks > 0"
                      class="ktrp-chip ktrp-chip--warn"
                    >
                      {{ t('presetFlaggedCountBadge', { count: preset.flaggedBlocks }) }}
                    </span>
                  </span>
                </div>
              </button>
            </div>
          </div>

          <div class="ktrp-detail-pane" data-testid="kt-rp-preset-detail">
            <!-- Inline Import Preview Card -->
            <div
              v-if="isPreviewMode"
              class="ktrp-card-box ktrp-preset-preview-card"
              data-testid="kt-rp-preset-preview-card"
            >
              <div class="ktrp-row-between">
                <span class="ktrp-chip ktrp-chip--accent" data-testid="kt-rp-preset-preview-badge">
                  {{ t('presetPreviewBadge') }}
                </span>
                <div class="ktrp-inline-actions">
                  <ActionButton
                    variant="primary"
                    size="sm"
                    :disabled="busy"
                    data-testid="kt-rp-preset-confirm-import"
                    @click="confirmImport"
                  >
                    {{ busy ? t('importing') : t('presetConfirmImportBtn') }}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    :disabled="busy"
                    data-testid="kt-rp-preset-cancel-preview"
                    @click="discardPreview"
                  >
                    {{ t('presetCancelPreviewBtn') }}
                  </ActionButton>
                </div>
              </div>

              <div class="ktrp-field-block">
                <label class="ktrp-label" for="ktrp-preset-preview-name">
                  {{ t('presetNameInputLabel') }}
                </label>
                <input
                  id="ktrp-preset-preview-name"
                  v-model="previewName"
                  type="text"
                  class="ktrp-input"
                  :disabled="busy"
                  data-testid="kt-rp-preset-preview-name-input"
                  @input="onPreviewNameInput"
                />
              </div>

              <label class="ktrp-mvu-option ktrp-preset-clean-toggle">
                <input
                  type="checkbox"
                  :checked="previewCleanOnly"
                  :disabled="busy"
                  data-testid="kt-rp-preset-clean-toggle"
                  @change="togglePreviewCleanOnly"
                />
                <span>{{ t('presetCleanOnlyLabel') }}</span>
              </label>
            </div>

            <div
              v-if="!isPreviewMode && !selectedPreset"
              class="ktrp-empty"
              data-testid="kt-rp-preset-select-hint"
            >
              {{ t('presetSelectHint') }}
            </div>
            <div
              v-else-if="!isPreviewMode && detailLoading"
              class="ktrp-empty"
              role="status"
            >
              {{ t('loading') }}
            </div>
            <div
              v-else-if="!isPreviewMode && detailError"
              class="ktrp-banner ktrp-banner--error"
              role="alert"
              data-testid="kt-rp-preset-detail-error"
            >
              <span>{{ detailError }}</span>
              <ActionButton
                size="sm"
                data-testid="kt-rp-preset-detail-retry-btn"
                @click="retryDetailLoad"
              >
                {{ t('retry') }}
              </ActionButton>
            </div>

            <template v-else-if="activePreset">
              <div class="ktrp-detail-header" data-testid="kt-rp-preset-detail-header">
                <div class="ktrp-row-between">
                  <div class="ktrp-detail-title">
                    <div class="ktrp-inline-actions">
                      <h3 data-testid="kt-rp-preset-detail-title">
                        {{ isPreviewMode ? (previewName || activePreset.name) : activePreset.name }}
                      </h3>
                      <span
                        v-if="!isPreviewMode && selectedPreset"
                        class="ktrp-chip"
                        :class="{ 'ktrp-chip--accent': selectedPreset.builtIn }"
                      >
                        {{ selectedPreset.builtIn ? t('presetBuiltInBadge') : t('presetImportedBadge') }}
                      </span>
                      <span
                        v-if="!isPreviewMode && selectedPreset && defaultPresetId && selectedPreset.id === defaultPresetId"
                        class="ktrp-chip ktrp-chip--accent"
                        data-testid="kt-rp-preset-detail-recommended"
                      >
                        {{ t('presetRecommendedBadge') }}
                      </span>
                      <span
                        v-if="activeDiagnostics && activeDiagnostics.format"
                        class="ktrp-chip"
                      >
                        {{ formatBadgeLabel(activeDiagnostics.format) }}
                      </span>
                    </div>
                    <p v-if="activePreset.description" class="ktrp-muted">
                      {{ activePreset.description }}
                    </p>
                  </div>

                  <div v-if="!isPreviewMode && selectedPreset" class="ktrp-detail-actions">
                    <ActionButton
                      size="sm"
                      :disabled="busy || exporting"
                      data-testid="kt-rp-preset-export-btn"
                      @click="exportSelectedPreset"
                    >
                      {{ exporting ? t('exportingCard') : t('presetExportBtn') }}
                    </ActionButton>
                    <ActionButton
                      v-if="!selectedPreset.builtIn"
                      variant="danger"
                      size="sm"
                      :disabled="busy || exporting"
                      data-testid="kt-rp-preset-delete-btn"
                      @click="removeSelectedPreset"
                    >
                      {{ t('presetRemoveBtn') }}
                    </ActionButton>
                  </div>
                </div>

                <!-- Diagnostics Summary -->
                <details
                  v-if="activeDiagnostics"
                  class="ktrp-diag-details ktrp-preset-diagnostics"
                  data-testid="kt-rp-preset-diagnostics"
                >
                  <summary class="ktrp-diag-summary">
                    <span class="ktrp-muted" data-testid="kt-rp-preset-diag-summary">
                      {{
                        t('presetDiagSummary', {
                          total: activeDiagnostics.totalEntries,
                          imported: activeDiagnostics.importedBlocks,
                          markers: activeDiagnostics.skippedMarkers,
                          empty: activeDiagnostics.skippedEmpty,
                          flagged: activeDiagnostics.flaggedBlocks,
                          skippedFlagged: activeDiagnostics.skippedFlagged,
                          cleaned: activeDiagnostics.cleanedMacroBlocks,
                        })
                      }}
                    </span>
                  </summary>

                  <div class="ktrp-diag-body ktrp-stack">
                  <div
                    v-if="diagnosticIssueEntries.length"
                    class="ktrp-chip-row"
                    data-testid="kt-rp-preset-diag-issues"
                  >
                    <span
                      v-for="item in diagnosticIssueEntries"
                      :key="item.code"
                      class="ktrp-chip ktrp-chip--warn"
                      :data-testid="'kt-rp-preset-diag-issue-' + item.code"
                    >
                      {{ issueLabel(item.code, item.count) }}
                    </span>
                  </div>
                  <span v-else class="ktrp-muted">
                    {{ t('presetDiagAllClean') }}
                  </span>

                  <div
                    v-if="activeDiagnostics.ignoredExtensions.length"
                    class="ktrp-chip-row"
                    data-testid="kt-rp-preset-diag-ignored-ext"
                  >
                    <span class="ktrp-muted">{{ t('presetDiagIgnoredExtLabel') }}</span>
                    <span
                      v-for="ext in activeDiagnostics.ignoredExtensions"
                      :key="ext"
                      class="ktrp-chip"
                    >
                      {{ ext }}
                    </span>
                  </div>

                  <div
                    v-if="activeDiagnostics.parsedSamplingFields.length"
                    class="ktrp-chip-row"
                    data-testid="kt-rp-preset-diag-parsed-sampling"
                    data-test="preset-diag-parsed-sampling"
                  >
                    <span class="ktrp-muted">{{ t('presetDiagParsedSamplingLabel') }}</span>
                    <span
                      v-for="field in activeDiagnostics.parsedSamplingFields"
                      :key="field"
                      class="ktrp-chip ktrp-mono-chip"
                    >
                      {{ field }}
                    </span>
                  </div>

                  <span
                    v-if="activeDiagnostics.importedRegexRules > 0 || activeDiagnostics.skippedRegexRules > 0"
                    class="ktrp-muted"
                    data-testid="kt-rp-preset-diag-regex-summary"
                    data-test="preset-diag-regex-summary"
                  >
                    {{
                      t('presetDiagRegexSummary', {
                        imported: activeDiagnostics.importedRegexRules,
                        skipped: activeDiagnostics.skippedRegexRules,
                      })
                    }}
                  </span>

                  <p
                    v-if="activeDiagnostics.ignoredSamplingParams"
                    class="ktrp-muted"
                    data-testid="kt-rp-preset-diag-sampling-notice"
                  >
                    {{ t('presetDiagSamplingNotice') }}
                  </p>
                  <p
                    v-if="activeDiagnostics.flaggedBlocks > 0 || diagnosticIssueEntries.length"
                    class="ktrp-muted"
                    data-testid="kt-rp-preset-diag-flagged-hint"
                  >
                    {{ t('presetFlaggedManualHint') }}
                  </p>
                  </div>
                </details>
              </div>

              <!-- Parsed Sampling Parameters -->
              <div
                v-if="activeSamplingEntries.length"
                class="ktrp-card-box"
                data-testid="kt-rp-preset-detail-sampling"
                data-test="preset-detail-sampling"
              >
                <div class="ktrp-row-between">
                  <h4>{{ t('presetSamplingSectionTitle') }}</h4>
                  <div class="ktrp-chip-row">
                    <span
                      v-if="activeStopStringCount > 0"
                      class="ktrp-chip ktrp-chip--info"
                      data-testid="kt-rp-preset-detail-stops-count"
                    >
                      {{ t('presetStopStringCountBadge', { count: activeStopStringCount }) }}
                    </span>
                    <span class="ktrp-chip ktrp-chip--info">{{ t('presetHasSamplingBadge') }}</span>
                  </div>
                </div>
                <div class="ktrp-chip-row">
                  <span
                    v-for="entry in activeSamplingEntries"
                    :key="entry.key"
                    class="ktrp-chip ktrp-mono-chip"
                    :data-testid="'kt-rp-preset-sampling-pill-' + entry.key"
                  >
                    {{ entry.text }}
                  </span>
                </div>
              </div>

              <!-- Parsed Prompt & Display Regex Summary / Rules -->
              <div
                v-if="activeRegexRules.length || activePromptRegexCount > 0 || activeDisplayRegexCount > 0"
                class="ktrp-card-box"
                data-testid="kt-rp-preset-detail-regex"
                data-test="preset-detail-regex"
              >
                <div class="ktrp-row-between">
                  <h4>{{ t('presetRegexSectionTitle') }}</h4>
                  <div class="ktrp-chip-row">
                    <span
                      v-if="activePromptRegexCount > 0"
                      class="ktrp-chip ktrp-chip--info"
                      data-testid="kt-rp-preset-detail-prompt-regex-count"
                    >
                      {{ t('presetPromptRegexCountBadge', { count: activePromptRegexCount }) }}
                    </span>
                    <span
                      v-if="activeDisplayRegexCount > 0"
                      class="ktrp-chip ktrp-chip--accent"
                      data-testid="kt-rp-preset-detail-display-regex-count"
                    >
                      {{ t('presetDisplayRegexCountBadge', { count: activeDisplayRegexCount }) }}
                    </span>
                  </div>
                </div>
                <p v-if="activeDisplayRegexCount > 0" class="ktrp-muted ktrp-director-hint">
                  {{ t('presetDisplayRegexDetailNote') }}
                </p>
                <div v-if="activeRegexRules.length" class="ktrp-preset-regex-list">
                  <div
                    v-for="rule in activeRegexRules"
                    :key="rule.id"
                    class="ktrp-preset-regex-row"
                    :data-testid="'kt-rp-preset-regex-rule-' + rule.id"
                  >
                    <div class="ktrp-row-between">
                      <div class="ktrp-inline-actions">
                        <strong class="ktrp-preset-block-name">{{ rule.name }}</strong>
                        <span
                          v-if="!rule.enabled"
                          class="ktrp-chip"
                        >
                          {{ t('presetBlockDisabledBadge') }}
                        </span>
                      </div>
                      <div class="ktrp-chip-row">
                        <span
                          v-if="rule.promptOnly"
                          class="ktrp-chip ktrp-chip--info"
                        >
                          {{ t('presetRegexTypePrompt') }}
                        </span>
                        <span
                          v-if="rule.markdownOnly"
                          class="ktrp-chip ktrp-chip--accent"
                        >
                          {{ t('presetRegexTypeDisplay') }}
                        </span>
                        <span
                          v-for="place in rule.placement"
                          :key="place"
                          class="ktrp-chip ktrp-role-badge"
                          :class="'is-' + place"
                        >
                          {{ place }}
                        </span>
                        <span
                          v-if="formatRegexDepthRange(rule)"
                          class="ktrp-chip ktrp-mono-chip"
                        >
                          {{ formatRegexDepthRange(rule) }}
                        </span>
                      </div>
                    </div>
                    <code
                      class="ktrp-preset-regex-pattern"
                      :title="rule.pattern"
                    >{{ truncateRegexPattern(rule.pattern) }}</code>
                  </div>
                </div>
              </div>

              <!-- Assistant Prefill Snippet -->
              <div
                v-if="activePrefill.trim().length"
                class="ktrp-card-box"
                data-testid="kt-rp-preset-detail-prefill"
                data-test="preset-detail-prefill"
              >
                <div class="ktrp-row-between">
                  <h4>{{ t('presetPrefillSectionTitle') }}</h4>
                  <span class="ktrp-chip ktrp-role-badge is-assistant">assistant</span>
                </div>
                <pre class="ktrp-pre ktrp-preset-block-preview">{{ activePrefill }}</pre>
              </div>

              <!-- Static Head, @Depth Injections, and Dynamic Tail Sections -->
              <div
                v-for="sec in slotSections"
                :key="sec.key"
                class="ktrp-card-box"
                :data-testid="sec.testId"
              >
                <div class="ktrp-row-between">
                  <h4>{{ t(sec.titleKey) }}</h4>
                  <span class="ktrp-chip ktrp-kv-pill" :class="sec.badgeClass">
                    {{ t(sec.badgeKey) }}
                  </span>
                </div>
                <p v-if="!sec.groups.length" class="ktrp-muted">
                  {{ t(sec.emptyKey) }}
                </p>
                <div v-else class="ktrp-stack">
                  <div
                    v-for="group in sec.groups"
                    :key="group.id"
                    class="ktrp-sub-card ktrp-preset-group-card"
                  >
                    <div class="ktrp-row-between">
                      <strong>
                        {{ group.ungrouped ? t('presetUngroupedGroupName') : group.name }}
                      </strong>
                      <span class="ktrp-chip">
                        {{
                          group.selectionMode === 'single'
                            ? t('presetSelectionSingleBadge')
                            : t('presetSelectionMultiBadge')
                        }}
                      </span>
                    </div>
                    <div class="ktrp-preset-block-list">
                      <div
                        v-for="blk in group.blocks"
                        :key="blk.id"
                        class="ktrp-preset-block-row"
                        :data-testid="'kt-rp-preset-detail-block-' + blk.id"
                      >
                        <div class="ktrp-row-between">
                          <div class="ktrp-inline-actions">
                            <span class="ktrp-preset-block-name">{{ blk.name }}</span>
                            <span
                              class="ktrp-chip"
                              :class="{ 'ktrp-chip--accent': blk.enabled }"
                            >
                              {{ blk.enabled ? t('presetBlockEnabledBadge') : t('presetBlockDisabledBadge') }}
                            </span>
                            <span
                              v-if="blk.slot === 'at_depth'"
                              class="ktrp-chip ktrp-depth-pill"
                              data-test="preset-block-depth"
                            >
                              @Depth {{ blk.depth }}
                            </span>
                            <span
                              v-if="blk.sourceRole"
                              class="ktrp-chip ktrp-role-badge"
                              :class="'is-' + blk.sourceRole"
                              :title="t('presetBlockSourceRole', { role: blk.sourceRole })"
                              data-test="preset-block-role"
                            >
                              {{ blk.sourceRole }}
                            </span>
                            <span
                              v-for="code in blk.issues"
                              :key="code"
                              class="ktrp-chip ktrp-chip--warn"
                            >
                              {{ issueLabel(code, 1) }}
                            </span>
                          </div>
                          <button
                            type="button"
                            class="ktrp-mvu-icon-btn"
                            :aria-expanded="String(isBlockExpanded(blk.id))"
                            @click="toggleBlockExpanded(blk.id)"
                          >
                            {{ isBlockExpanded(blk.id) ? t('presetBlockHideContentBtn') : t('presetBlockShowContentBtn') }}
                          </button>
                        </div>
                        <p
                          v-if="blk.issues.length"
                          class="ktrp-muted ktrp-director-hint"
                          :data-testid="'kt-rp-preset-block-flagged-hint-' + blk.id"
                        >
                          {{ t('presetFlaggedManualHint') }}
                        </p>
                        <pre
                          v-if="isBlockExpanded(blk.id)"
                          class="ktrp-pre ktrp-preset-block-preview"
                        >{{ blk.content || t('presetBlockEmptyContent') }}</pre>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </div>
      </template>
    </section>
  `,
};
