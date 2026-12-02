import { computed, ref, watch } from "vue";
import { ActionButton } from "@kohakuterrarium/ui-sdk";

import { useRoleplayText } from "./strings.js";

const BREAKDOWN_KEYS = Object.freeze([
  { key: "staticHead", colorClass: "is-head", labelKey: "telemetrySegStaticHead" },
  { key: "history", colorClass: "is-history", labelKey: "telemetrySegHistory" },
  { key: "dynamicLore", colorClass: "is-lore", labelKey: "telemetrySegDynamicLore" },
  { key: "presetTail", colorClass: "is-preset", labelKey: "telemetrySegPresetTail" },
  { key: "stateAndMvu", colorClass: "is-state", labelKey: "telemetrySegStateMvu" },
  { key: "memoryTables", colorClass: "is-memory", labelKey: "telemetrySegMemoryTables" },
  {
    key: "objectivesAndDirector",
    colorClass: "is-director",
    labelKey: "telemetrySegDirector",
  },
  { key: "chaptersOrOther", colorClass: "is-other", labelKey: "telemetrySegOther" },
]);

/**
 * Pure helper computing normalized segment shares for the CSS stacked breakdown bar.
 */
export function buildTelemetrySegments(breakdown, totalTokens) {
  const src = breakdown && typeof breakdown === "object" ? breakdown : {};
  const rawList = BREAKDOWN_KEYS.map((spec) => {
    const val = Number(src[spec.key]);
    const tokens = Number.isFinite(val) && val > 0 ? Math.round(val) : 0;
    return {
      ...spec,
      tokens,
    };
  });
  const sum = rawList.reduce((acc, item) => acc + item.tokens, 0);
  const denom =
    Number.isFinite(Number(totalTokens)) && Number(totalTokens) > sum
      ? Math.round(Number(totalTokens))
      : sum;
  return rawList.map((item) => ({
    ...item,
    percent: denom > 0 ? Math.round((item.tokens / denom) * 1000) / 10 : 0,
  }));
}

/**
 * Normalize KV prefix stability status into ("stable" | "changed" | "first").
 */
export function resolveKvStatusMeta(rawStatus) {
  const s = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
  if (s === "stable") {
    return { status: "stable", tone: "ok", labelKey: "telemetryKvStable" };
  }
  if (s === "changed") {
    return { status: "changed", tone: "warn", labelKey: "telemetryKvChanged" };
  }
  return { status: "first", tone: "neutral", labelKey: "telemetryKvFirst" };
}

/**
 * Collapsible Prompt, Worldbook & MVU diagnostics panel for Tavern and Novel director dock views.
 * Collapsed by default; loads full telemetry on demand via `get_prompt_telemetry` when expanded
 * or whenever `summary.at` updates while expanded.
 */
export const TelemetryPanel = {
  name: "RoleplayTelemetryPanel",
  components: { ActionButton },
  props: {
    summary: { type: Object, default: null },
    refreshKey: { type: String, default: "" },
    fetchTelemetry: { type: Function, required: true },
    disabled: { type: Boolean, default: false },
  },
  setup(props) {
    const t = useRoleplayText();
    const expanded = ref(false);
    const loading = ref(false);
    const error = ref("");
    const detail = ref(null);
    let loadSeq = 0;

    const effectiveKv = computed(() =>
      resolveKvStatusMeta(detail.value?.kvCache?.status || props.summary?.kvStatus),
    );

    const headerTotalTokens = computed(() => {
      const fromDetail = Number(detail.value?.totalTokens);
      if (Number.isFinite(fromDetail) && fromDetail >= 0) return Math.round(fromDetail);
      const fromSummary = Number(props.summary?.totalTokens);
      if (Number.isFinite(fromSummary) && fromSummary >= 0) return Math.round(fromSummary);
      return null;
    });

    const headerActiveLoreCount = computed(() => {
      const fromDetail = Number(detail.value?.lore?.activeCount);
      if (Number.isFinite(fromDetail) && fromDetail >= 0) return Math.round(fromDetail);
      const fromSummary = Number(props.summary?.activeLoreCount);
      if (Number.isFinite(fromSummary) && fromSummary >= 0) return Math.round(fromSummary);
      return 0;
    });

    const segments = computed(() =>
      buildTelemetrySegments(detail.value?.breakdown, detail.value?.totalTokens),
    );

    const loreEntries = computed(() =>
      Array.isArray(detail.value?.lore?.entries) ? detail.value.lore.entries : [],
    );

    const mvuSnapshot = computed(() =>
      detail.value && detail.value.mvu && typeof detail.value.mvu === "object"
        ? detail.value.mvu
        : null,
    );

    const presetSnapshot = computed(() =>
      detail.value && detail.value.preset && typeof detail.value.preset === "object"
        ? detail.value.preset
        : null,
    );

    async function loadTelemetry() {
      if (typeof props.fetchTelemetry !== "function") return;
      const seq = ++loadSeq;
      loading.value = true;
      error.value = "";
      try {
        const res = await props.fetchTelemetry();
        if (seq !== loadSeq) return;
        detail.value =
          res && typeof res === "object" && Object.prototype.hasOwnProperty.call(res, "telemetry")
            ? res.telemetry
            : res || null;
      } catch (err) {
        if (seq === loadSeq) {
          error.value = err?.message || String(err);
        }
      } finally {
        if (seq === loadSeq) {
          loading.value = false;
        }
      }
    }

    function toggleExpanded() {
      expanded.value = !expanded.value;
      if (expanded.value) {
        void loadTelemetry();
      }
    }

    watch(
      () => (props.summary?.at === undefined || props.summary?.at === null ? "" : String(props.summary.at)),
      (nextAt, prevAt) => {
        if (nextAt === prevAt) return;
        if (!nextAt) {
          detail.value = null;
          return;
        }
        if (expanded.value) {
          void loadTelemetry();
        }
      },
    );

    watch(
      () => (props.refreshKey === undefined || props.refreshKey === null ? "" : String(props.refreshKey)),
      (nextKey, prevKey) => {
        if (nextKey === prevKey) return;
        const hasSummaryAt =
          props.summary?.at !== undefined &&
          props.summary?.at !== null &&
          String(props.summary.at) !== "";
        if (expanded.value && hasSummaryAt) {
          void loadTelemetry();
        }
      },
    );

    function sourceLabel(raw) {
      const s = String(raw || "").toLowerCase();
      if (s === "lore" || s === "embedded" || s === "card") return t("telemetryLoreSourceCard");
      if (s === "attached" || s === "session" || s === "worldbook") {
        return t("telemetryLoreSourceAttached");
      }
      return raw || "--";
    }

    function triggerLabel(raw) {
      const s = String(raw || "").toLowerCase();
      const map = {
        constant: "telemetryTriggerConstant",
        sticky: "telemetryTriggerSticky",
        keyword: "telemetryTriggerKeyword",
        recursion: "telemetryTriggerRecursion",
        recursive: "telemetryTriggerRecursion",
      };
      return map[s] ? t(map[s]) : raw || "--";
    }

    function layerLabel(raw) {
      const s = String(raw || "").toLowerCase();
      if (s === "head" || s === "static") return t("telemetryLayerHead");
      if (s === "tail" || s === "dynamic") return t("telemetryLayerTail");
      return raw || "";
    }

    return {
      t,
      expanded,
      loading,
      error,
      detail,
      effectiveKv,
      headerTotalTokens,
      headerActiveLoreCount,
      segments,
      loreEntries,
      mvuSnapshot,
      presetSnapshot,
      loadTelemetry,
      toggleExpanded,
      sourceLabel,
      triggerLabel,
      layerLabel,
    };
  },
  template: `
    <section
      class="ktrp-card-box ktrp-telemetry-panel"
      :aria-busy="loading"
      data-testid="kt-rp-telemetry-panel"
    >
      <div class="ktrp-row-between ktrp-telemetry-head">
        <div class="ktrp-inline-actions ktrp-telemetry-summary">
          <strong class="ktrp-box-head">{{ t('telemetryTitle') }}</strong>
          <span
            v-if="headerTotalTokens !== null"
            class="ktrp-chip ktrp-mono-chip"
            data-testid="kt-rp-telemetry-tokens"
          >
            {{ t('telemetryEstTokensShort', { count: headerTotalTokens }) }}
          </span>
          <span
            v-if="summary || detail"
            class="ktrp-chip ktrp-kv-pill"
            :class="'is-' + effectiveKv.tone"
            :data-kv-status="effectiveKv.status"
            data-testid="kt-rp-telemetry-kv-pill"
          >
            {{ t(effectiveKv.labelKey) }}
          </span>
          <span
            v-if="summary || detail"
            class="ktrp-chip"
            data-testid="kt-rp-telemetry-lore-count"
          >
            {{ t('telemetryLoreCountShort', { count: headerActiveLoreCount }) }}
          </span>
        </div>

        <div class="ktrp-inline-actions">
          <ActionButton
            v-if="expanded"
            size="sm"
            variant="ghost"
            :disabled="loading"
            data-testid="kt-rp-telemetry-refresh-btn"
            @click="loadTelemetry"
          >
            {{ t('refresh') }}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="ghost"
            :aria-expanded="String(expanded)"
            data-testid="kt-rp-telemetry-toggle-btn"
            @click="toggleExpanded"
          >
            {{ expanded ? t('collapseFieldBtn') : t('expandFieldBtn') }}
          </ActionButton>
        </div>
      </div>

      <div v-if="expanded" class="ktrp-telemetry-body" data-testid="kt-rp-telemetry-body">
        <p class="ktrp-muted ktrp-telemetry-note" data-testid="kt-rp-telemetry-disclaimer">
          {{ t('telemetryDisclaimer') }}
        </p>

        <div
          v-if="error"
          class="ktrp-banner ktrp-banner--error"
          role="alert"
          data-testid="kt-rp-telemetry-error"
        >
          <span>{{ error }}</span>
        </div>

        <p v-if="loading && !detail" class="ktrp-muted" role="status">
          {{ t('loading') }}
        </p>

        <p v-else-if="!detail" class="ktrp-muted" data-testid="kt-rp-telemetry-empty">
          {{ t('telemetryEmpty') }}
        </p>

        <template v-else>
          <!-- Stacked token breakdown bar -->
          <div class="ktrp-telemetry-section" data-testid="kt-rp-telemetry-breakdown">
            <div class="ktrp-row-between">
              <span class="ktrp-label">{{ t('telemetryBreakdownTitle') }}</span>
              <span class="ktrp-muted ktrp-mono-text">
                {{
                  t('telemetryHeadLength', {
                    chars: detail.kvCache?.headLength ?? 0,
                  })
                }}
              </span>
            </div>
            <div
              class="ktrp-telemetry-bar"
              role="img"
              :aria-label="t('telemetryBreakdownTitle')"
              data-testid="kt-rp-telemetry-bar"
            >
              <span
                v-for="seg in segments"
                v-show="seg.tokens > 0"
                :key="seg.key"
                class="ktrp-telemetry-bar-seg"
                :class="seg.colorClass"
                :style="{ width: seg.percent + '%' }"
                :title="t(seg.labelKey) + ': ~' + seg.tokens + ' (' + seg.percent + '%)'"
                :data-testid="'kt-rp-telemetry-seg-' + seg.key"
              />
            </div>
            <div class="ktrp-telemetry-legend">
              <div
                v-for="seg in segments"
                :key="seg.key"
                class="ktrp-telemetry-legend-item"
                :class="{ 'is-zero': seg.tokens === 0 }"
              >
                <span class="ktrp-telemetry-swatch" :class="seg.colorClass" aria-hidden="true" />
                <span class="ktrp-telemetry-legend-label">{{ t(seg.labelKey) }}</span>
                <span class="ktrp-telemetry-legend-val">{{ seg.tokens }} ({{ seg.percent }}%)</span>
              </div>
            </div>
            <div
              v-if="presetSnapshot"
              class="ktrp-telemetry-preset-row"
              data-testid="kt-rp-telemetry-preset"
            >
              <div class="ktrp-row-between">
                <span class="ktrp-inline-actions">
                  <span class="ktrp-telemetry-swatch is-preset" aria-hidden="true" />
                  <span class="ktrp-label">{{ t('telemetryPresetTitle') }}</span>
                  <strong class="ktrp-telemetry-preset-name" data-testid="kt-rp-telemetry-preset-name">
                    {{ presetSnapshot.name }}
                  </strong>
                  <span v-if="Number.isInteger(presetSnapshot.revision)" class="ktrp-chip">
                    rev {{ presetSnapshot.revision }}
                  </span>
                </span>
                <span class="ktrp-chip-row">
                  <span class="ktrp-chip ktrp-mono-chip" data-testid="kt-rp-telemetry-preset-head">
                    {{
                      t('telemetryPresetHeadStat', {
                        tokens: presetSnapshot.headTokens ?? 0,
                        count: presetSnapshot.activeHeadCount ?? 0,
                      })
                    }}
                  </span>
                  <span class="ktrp-chip ktrp-mono-chip" data-testid="kt-rp-telemetry-preset-tail">
                    {{
                      t('telemetryPresetTailStat', {
                        tokens: presetSnapshot.tailTokens ?? 0,
                        count: presetSnapshot.activeTailCount ?? 0,
                      })
                    }}
                  </span>
                </span>
              </div>
            </div>
          </div>

          <!-- Active Worldbook / Lorebook hits -->
          <div class="ktrp-telemetry-section" data-testid="kt-rp-telemetry-lore">
            <div class="ktrp-row-between">
              <span class="ktrp-label">{{ t('telemetryLoreTitle') }}</span>
              <span class="ktrp-muted ktrp-mono-text">
                {{
                  t('telemetryLoreBudget', {
                    active: detail.lore?.activeCount ?? loreEntries.length,
                    total: detail.lore?.totalEntries ?? loreEntries.length,
                    used: detail.lore?.usedTokens ?? 0,
                    budget: detail.lore?.budgetTokens ?? 0,
                  })
                }}
              </span>
            </div>
            <p
              v-if="detail.lore && detail.lore.templateFailures > 0"
              class="ktrp-muted"
              data-testid="kt-rp-telemetry-template-failures"
            >
              {{ t('telemetryLoreTemplateFailures', { count: detail.lore.templateFailures }) }}
            </p>
            <div v-if="loreEntries.length" class="ktrp-telemetry-lore-list">
              <div
                v-for="(entry, idx) in loreEntries"
                :key="(entry.title || 'lore') + '-' + idx"
                class="ktrp-telemetry-lore-row"
                data-testid="kt-rp-telemetry-lore-item"
              >
                <div class="ktrp-row-between">
                  <strong class="ktrp-telemetry-lore-title">{{ entry.title || t('worldbookEntryUntitled', { index: idx + 1 }) }}</strong>
                  <span class="ktrp-mono-text ktrp-muted">~{{ entry.tokens ?? 0 }} tok</span>
                </div>
                <div class="ktrp-chip-row">
                  <span class="ktrp-chip">{{ sourceLabel(entry.source) }}</span>
                  <span v-if="entry.layer" class="ktrp-chip">{{ layerLabel(entry.layer) }}</span>
                  <span class="ktrp-chip ktrp-chip--accent">{{ triggerLabel(entry.trigger) }}</span>
                  <span
                    v-if="entry.stickyRemaining > 0"
                    class="ktrp-chip"
                  >
                    {{ t('telemetryStickyRemaining', { count: entry.stickyRemaining }) }}
                  </span>
                  <span
                    v-if="entry.cooldownRemaining > 0"
                    class="ktrp-chip"
                  >
                    {{ t('telemetryCooldownRemaining', { count: entry.cooldownRemaining }) }}
                  </span>
                </div>
                <p
                  v-if="Array.isArray(entry.matchedKeys) && entry.matchedKeys.length"
                  class="ktrp-muted ktrp-telemetry-matched-keys"
                >
                  {{ t('telemetryMatchedKeys', { keys: entry.matchedKeys.join(', ') }) }}
                </p>
              </div>
            </div>
            <p v-else class="ktrp-muted" data-testid="kt-rp-telemetry-lore-empty">
              {{ t('telemetryLoreEmpty') }}
            </p>
          </div>

          <!-- MVU latest settlement summary -->
          <div v-if="mvuSnapshot" class="ktrp-telemetry-section" data-testid="kt-rp-telemetry-mvu">
            <div class="ktrp-row-between">
              <span class="ktrp-label">{{ t('telemetryMvuTitle') }}</span>
              <div class="ktrp-chip-row">
                <span v-if="Number.isInteger(mvuSnapshot.revision)" class="ktrp-chip">
                  rev {{ mvuSnapshot.revision }}
                </span>
                <span v-if="mvuSnapshot.settleMode" class="ktrp-chip">
                  {{ mvuSnapshot.settleMode === 'fork' ? t('mvuSettleFork') : t('mvuSettleInline') }}
                </span>
              </div>
            </div>
            <p
              v-if="mvuSnapshot.lastDiff || mvuSnapshot.lastSource || Number.isInteger(mvuSnapshot.lastDiffCount)"
              class="ktrp-muted"
            >
              {{
                t('mvuLastDiffSummary', {
                  source: mvuSnapshot.lastDiff?.source || mvuSnapshot.lastSource || '--',
                  count: Array.isArray(mvuSnapshot.lastDiff?.changes)
                    ? mvuSnapshot.lastDiff.changes.length
                    : Number(mvuSnapshot.lastDiffCount ?? mvuSnapshot.lastDiff?.changeCount) || 0,
                })
              }}
            </p>
            <p
              v-if="mvuSnapshot.lastAttempt && mvuSnapshot.lastAttempt.ok === false"
              class="ktrp-error-inline"
            >
              {{
                t('mvuLastAttemptFailed', {
                  source: mvuSnapshot.lastAttempt.source || '--',
                })
              }}
              {{ mvuSnapshot.lastAttempt.error }}
            </p>
          </div>
        </template>
      </div>
    </section>
  `,
};
