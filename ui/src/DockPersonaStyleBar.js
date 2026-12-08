import { computed, ref, watch } from "vue";
import { ActionButton } from "@kohakuterrarium/ui-sdk";

import { PRESENTATION_STYLES, formatPresentationStyleLabel } from "./helpers.js";
import { useRoleplayText } from "./strings.js";

/**
 * Shared Presentation Style & Player Persona quick-switcher card rendered in both
 * Novel and Tavern dock views without duplicating template or draft sync logic.
 */
export const DockPersonaStyleBar = {
  name: "RoleplayDockPersonaStyleBar",
  components: { ActionButton },
  props: {
    idPrefix: { type: String, required: true },
    scopeKey: { type: String, default: "" },
    active: { type: Boolean, default: false },
    presentationStyle: { type: String, default: "interactive" },
    enableStoryChoices: { type: Boolean, default: true },
    canSwitchPersona: { type: Boolean, default: false },
    playerPersonaId: { type: String, default: null },
    playerName: { type: String, default: "Player" },
    playerDescription: { type: String, default: "" },
    catalogPersonas: { type: Array, default: () => [] },
    busy: { type: Boolean, default: false },
    styleBusy: { type: Boolean, default: false },
    personaBusy: { type: Boolean, default: false },
    personaCommitSeq: { type: Number, default: 0 },
  },
  emits: ["select-style", "load-personas", "apply-persona"],
  setup(props, { emit }) {
    const t = useRoleplayText();

    const sessionPersonaOpen = ref(false);
    const sessionPersonaMode = ref("__custom__");
    const sessionPersonaNameDraft = ref("");
    const sessionPersonaDescDraft = ref("");
    const sessionPersonaDirty = ref(false);

    const matchedSessionPersona = computed(() =>
      props.playerPersonaId
        ? props.catalogPersonas.find((persona) => persona.id === props.playerPersonaId) || null
        : null,
    );

    function syncDraftsFromState() {
      sessionPersonaMode.value = props.playerPersonaId || "__custom__";
      sessionPersonaNameDraft.value = props.playerName || "Player";
      sessionPersonaDescDraft.value = props.playerDescription || "";
    }

    watch(
      () => props.scopeKey,
      () => {
        sessionPersonaOpen.value = false;
        sessionPersonaDirty.value = false;
      },
    );

    watch(
      () => props.personaCommitSeq,
      () => {
        sessionPersonaDirty.value = false;
        syncDraftsFromState();
      },
      { flush: "sync" },
    );

    watch(
      [
        () => props.scopeKey,
        () => props.active,
        () => props.playerPersonaId,
        () => props.playerName,
        () => props.playerDescription,
      ],
      ([, isActive]) => {
        if (!isActive || sessionPersonaDirty.value) return;
        syncDraftsFromState();
      },
      { immediate: true },
    );

    function presentationStyleLabel(styleKey) {
      return formatPresentationStyleLabel(t, styleKey);
    }

    function toggleSessionPersonaSwitcher() {
      sessionPersonaOpen.value = !sessionPersonaOpen.value;
      if (sessionPersonaOpen.value) {
        emit("load-personas");
      }
    }

    function onSessionPersonaSelectChange() {
      const selected = sessionPersonaMode.value;
      if (selected === "__custom__") {
        sessionPersonaDirty.value = true;
        return;
      }
      sessionPersonaDirty.value = false;
      emit("apply-persona", { personaId: selected });
    }

    function onSessionPersonaTextInput() {
      sessionPersonaDirty.value = true;
      if (sessionPersonaMode.value !== "__custom__") {
        sessionPersonaMode.value = "__custom__";
      }
    }

    function saveCustomSessionPersona() {
      emit("apply-persona", {
        personaId: null,
        name: sessionPersonaNameDraft.value.trim() || "Player",
        description: sessionPersonaDescDraft.value.trim(),
      });
    }

    return {
      t,
      presentationStyleOptions: PRESENTATION_STYLES,
      presentationStyleLabel,
      matchedSessionPersona,
      sessionPersonaOpen,
      sessionPersonaMode,
      sessionPersonaNameDraft,
      sessionPersonaDescDraft,
      toggleSessionPersonaSwitcher,
      onSessionPersonaSelectChange,
      onSessionPersonaTextInput,
      saveCustomSessionPersona,
    };
  },
  template: `
    <div class="ktrp-card-box ktrp-session-controls-card" data-testid="kt-rp-dock-presentation-card">
      <div class="ktrp-row-between">
        <span class="ktrp-label">{{ t('presentationStyleLabel') }}</span>
        <div
          class="ktrp-style-switch"
          role="group"
          :aria-label="t('presentationStyleLabel')"
          data-testid="kt-rp-dock-presentation-style"
        >
          <button
            v-for="styleKey in presentationStyleOptions"
            :key="styleKey"
            type="button"
            class="ktrp-style-btn"
            :class="{ 'is-active': presentationStyle === styleKey }"
            :aria-pressed="String(presentationStyle === styleKey)"
            :disabled="busy || styleBusy"
            :data-testid="'kt-rp-dock-style-' + styleKey"
            @click="$emit('select-style', styleKey)"
          >
            {{ presentationStyleLabel(styleKey) }}
          </button>
        </div>
      </div>
      <p
        v-if="presentationStyle === 'prose' && enableStoryChoices"
        class="ktrp-muted"
        data-testid="kt-rp-dock-prose-choices-paused-hint"
      >
        {{ t('presentationStyleProseChoicesPaused') }}
      </p>
      <template v-if="canSwitchPersona">
        <div class="ktrp-row-between">
          <div class="ktrp-inline-actions">
            <span class="ktrp-label">{{ t('sessionPersonaCurrentLabel') }}</span>
            <span class="ktrp-chip ktrp-chip--accent" data-testid="kt-rp-dock-session-persona-name">
              {{ playerName }}
            </span>
            <span v-if="matchedSessionPersona" class="ktrp-chip" data-testid="kt-rp-dock-session-persona-tag">
              {{ matchedSessionPersona.name }}
            </span>
            <span v-else class="ktrp-chip" data-testid="kt-rp-dock-session-persona-custom-tag">
              {{ t('sessionPersonaCustomTag') }}
            </span>
          </div>
          <ActionButton
            size="sm"
            variant="ghost"
            :aria-expanded="String(sessionPersonaOpen)"
            data-testid="kt-rp-dock-persona-switcher-toggle"
            @click="toggleSessionPersonaSwitcher"
          >
            {{ sessionPersonaOpen ? t('collapseFieldBtn') : t('sessionPersonaSwitchBtn') }}
          </ActionButton>
        </div>
        <div v-if="sessionPersonaOpen" class="ktrp-sub-card ktrp-session-persona-box" data-testid="kt-rp-dock-persona-switcher">
          <div class="ktrp-field-block">
            <label class="ktrp-label" :for="'ktrp-dock-' + idPrefix + '-persona-select'">{{ t('userPersonaSelectLabel') }}</label>
            <select
              :id="'ktrp-dock-' + idPrefix + '-persona-select'"
              v-model="sessionPersonaMode"
              class="ktrp-select"
              :disabled="busy || personaBusy"
              data-testid="kt-rp-dock-session-persona-select"
              @change="onSessionPersonaSelectChange"
            >
              <option value="__custom__">{{ t('sessionPersonaCustomOption') }}</option>
              <option
                v-for="persona in catalogPersonas"
                :key="persona.id"
                :value="persona.id"
              >
                {{ persona.isDefault ? t('personaDefaultOptionLabel', { name: persona.name }) : persona.name }}
              </option>
            </select>
          </div>
          <div class="ktrp-field-block">
            <label class="ktrp-label" :for="'ktrp-dock-' + idPrefix + '-persona-name'">{{ t('playerName') }}</label>
            <input
              :id="'ktrp-dock-' + idPrefix + '-persona-name'"
              v-model="sessionPersonaNameDraft"
              type="text"
              class="ktrp-input"
              maxlength="80"
              :disabled="busy || personaBusy"
              data-testid="kt-rp-dock-session-persona-name-input"
              @input="onSessionPersonaTextInput"
            />
          </div>
          <div class="ktrp-field-block">
            <label class="ktrp-label" :for="'ktrp-dock-' + idPrefix + '-persona-desc'">{{ t('playerDescription') }}</label>
            <textarea
              :id="'ktrp-dock-' + idPrefix + '-persona-desc'"
              v-model="sessionPersonaDescDraft"
              rows="2"
              class="ktrp-textarea"
              maxlength="4000"
              :disabled="busy || personaBusy"
              data-testid="kt-rp-dock-session-persona-desc-input"
              @input="onSessionPersonaTextInput"
            />
          </div>
          <div class="ktrp-row-end">
            <ActionButton
              size="sm"
              variant="primary"
              :disabled="busy || personaBusy || !sessionPersonaNameDraft.trim()"
              data-testid="kt-rp-dock-session-persona-apply-btn"
              @click="saveCustomSessionPersona"
            >
              {{ t('sessionPersonaApplyCustomBtn') }}
            </ActionButton>
          </div>
        </div>
      </template>
    </div>
  `,
};
