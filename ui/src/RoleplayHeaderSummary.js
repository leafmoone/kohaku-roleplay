import { computed } from "vue";
import { useOwner } from "@kohakuterrarium/ui-sdk";

import { normalizeHeaderSummaryItems, projectSummaryRow } from "./helpers.js";
import { useRoleplayText } from "./strings.js";

/**
 * Read-only compact summary strip for the standalone `plugin:roleplay` dock panel.
 * Reuses the scoped `plugin:roleplay` owner without opening a new socket or exposing private state.
 */
export const RoleplayHeaderSummary = {
  name: "RoleplayHeaderSummary",
  setup() {
    const owner = useOwner();
    const t = useRoleplayText();

    const state = computed(() => owner.state.value || {});
    const isActiveTavern = computed(
      () =>
        owner.status.value === "ready" &&
        state.value.mode === "tavern" &&
        Boolean(state.value.active),
    );
    const items = computed(() => {
      if (!isActiveTavern.value) return [];
      return normalizeHeaderSummaryItems(state.value.headerSummary?.items).map((item) =>
        projectSummaryRow(item, t),
      );
    });

    function itemTestId(id) {
      return `kt-rp-header-summary-item-${encodeURIComponent(id)}`;
    }

    return {
      t,
      isActiveTavern,
      items,
      itemTestId,
    };
  },
  template: `
    <div
      v-if="isActiveTavern && items.length"
      class="ktrp-header-summary"
      role="region"
      :aria-label="t('headerSummaryTitle')"
      data-testid="kt-rp-header-summary"
    >
      <div
        v-for="item in items"
        :key="item.id"
        class="ktrp-header-summary-pill"
        :data-summary-type="item.type"
        :data-testid="itemTestId(item.id)"
      >
        <span class="ktrp-header-summary-label" :data-testid="itemTestId(item.id) + '-label'">
          {{ item.label }}
        </span>
        <span class="ktrp-header-summary-value" :data-testid="itemTestId(item.id) + '-value'">
          {{ item.displayValue }}
        </span>
        <span
          v-if="item.hasMeter"
          class="ktrp-header-summary-meter"
          aria-hidden="true"
        >
          <span
            class="ktrp-header-summary-meter-fill"
            :style="{ width: item.meterPercent + '%' }"
          />
        </span>
      </div>
    </div>
  `,
};
