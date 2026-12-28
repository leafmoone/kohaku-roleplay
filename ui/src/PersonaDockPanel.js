import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { ActionButton, notify } from "@kohakuterrarium/ui-sdk";

import { extractSafePersonaDraft } from "./helpers.js";
import { PortraitFrame } from "./PortraitFrame.js";
import { useRoleplayText } from "./strings.js";

// Keep portrait requests bounded when the library is large. Search always covers all cards.
const CARD_BATCH = 16;
const TEXT_FIELDS = [
  { key: "appearance", label: "personaAppearance", rows: 3 },
  { key: "personality", label: "personaPersonality", rows: 2 },
  { key: "voice", label: "personaVoice", rows: 2 },
];

function personaFields(persona) {
  return {
    name: String(persona?.name ?? "").trim(),
    appearance: String(persona?.appearance ?? "").trim(),
    personality: String(persona?.personality ?? "").trim(),
    voice: String(persona?.voice ?? "").trim(),
  };
}

export const PersonaDockPanel = {
  name: "PersonaDockPanel",
  components: { ActionButton, PortraitFrame },
  props: {
    owner: { type: Object, required: true },
    state: { type: Object, required: true },
    readStateRevision: { type: Function, required: true },
    libraryNavUnavailable: { type: Boolean, required: true },
  },
  emits: ["commit", "open-library"],
  setup(props, { emit }) {
    const t = useRoleplayText();
    const cards = shallowRef([]);
    const cardsLoading = ref(false);
    const cardsError = ref("");
    const search = ref("");
    const visibleCount = ref(CARD_BATCH);
    const selectedCardId = ref("");
    const personaForm = ref(personaFields(null));
    const personaDirty = ref(false);
    const busy = ref(false);
    const actionError = ref("");
    const activeId = computed(() => props.state.active ? props.state.cardId : "");
    const activeCard = computed(() => cards.value.find((card) => card.id === activeId.value));
    const filteredCards = computed(() => {
      const query = search.value.trim().toLowerCase();
      const matches = query
        ? cards.value.filter((card) => card.name.toLowerCase().includes(query))
        : cards.value;
      const index = matches.indexOf(activeCard.value);
      if (index < CARD_BATCH) return matches;
      return [matches[index], ...matches.slice(0, index), ...matches.slice(index + 1)];
    });
    let pendingApply = null;
    let disposed = false;
    onBeforeUnmount(() => { disposed = true; });
    watch(search, () => { visibleCount.value = CARD_BATCH; });

    watch(
      () => props.state,
      (next, previous) => {
        const changed = next.active !== previous?.active || next.cardId !== previous?.cardId;
        // A matching broadcast can acknowledge a same-card edit before the RPC resolves.
        if (!changed && personaDirty.value) {
          if (!pendingApply || pendingApply.cardId !== next.cardId) return;
          const fields = Object.entries(pendingApply.persona);
          if (!fields.every(([key, value]) => next.persona?.[key] === value)) return;
        }
        if (changed) actionError.value = "";
        selectedCardId.value = activeId.value || cards.value[0]?.id || "";
        personaForm.value = personaFields(next.active ? next.persona : null);
        personaDirty.value = false;
      },
      { immediate: true },
    );

    async function loadCards() {
      if (cardsLoading.value || busy.value) return;
      cardsLoading.value = true;
      cardsError.value = "";
      try {
        const result = await props.owner.call("cards", {});
        if (disposed) return;
        const list = Array.isArray(result) ? result : result?.cards;
        if (!Array.isArray(list)) throw new Error(t("personaCardLoadFailed"));
        cards.value = list.filter((card) => card?.id && typeof card.name === "string");
        if (!cards.value.some((card) => card.id === selectedCardId.value)) {
          selectedCardId.value = personaDirty.value || activeId.value ? "" : cards.value[0]?.id || "";
        }
      } catch (err) {
        if (!disposed) cardsError.value = err?.message || String(err);
      } finally {
        cardsLoading.value = false;
      }
    }
    onMounted(loadCards);

    // The parent advances its revision synchronously on pushes and session/creature changes.
    async function runAction(action) {
      if (busy.value || disposed || props.owner.status.value !== "ready") return;
      const revision = props.readStateRevision();
      const current = () => !disposed && props.owner.status.value === "ready" &&
        props.readStateRevision() === revision;
      busy.value = true;
      actionError.value = "";
      try {
        await action(current);
      } catch (err) {
        if (current()) actionError.value = err?.message || String(err);
      } finally {
        pendingApply = null;
        busy.value = false;
      }
    }

    async function loadDraft(cardId) {
      const detail = await props.owner.call("detail", { id: cardId });
      if (!detail?.fields || (detail.id && detail.id !== cardId)) {
        throw new Error(t("personaCardLoadFailed"));
      }
      return extractSafePersonaDraft(detail);
    }

    function prefillPersonaFromCard() {
      const cardId = selectedCardId.value;
      if (!cardId) return;
      return runAction(async (current) => {
        const draft = await loadDraft(cardId);
        if (!current()) return;
        personaForm.value = draft;
        personaDirty.value = true;
      });
    }

    async function applyPersona(cardId, persona, current) {
      if (!persona.name) throw new Error(t("personaNameRequired"));
      pendingApply = { cardId, persona };
      const next = await props.owner.call("apply_persona", pendingApply);
      if (!current()) return;
      if (!next?.active || next.cardId !== cardId || !next.persona) throw new Error(t("loadFailed"));
      personaDirty.value = false;
      emit("commit", next);
      notify(t("personaApplied"), "success");
    }

    function switchPersona(cardId) {
      return runAction(async (current) => {
        const draft = await loadDraft(cardId);
        if (current()) await applyPersona(cardId, draft, current);
      });
    }

    function submitPersona() {
      if (!selectedCardId.value) return;
      return runAction((current) =>
        applyPersona(selectedCardId.value, personaFields(personaForm.value), current),
      );
    }

    function removePersona() {
      return runAction(async (current) => {
        const next = await props.owner.call("remove_persona", {});
        if (!current()) return;
        if (next?.active !== false) throw new Error(t("loadFailed"));
        emit("commit", next);
        notify(t("personaRemoved"), "info");
      });
    }

    return {
      t, cards, cardsLoading, cardsError, search, visibleCount, filteredCards, textFields: TEXT_FIELDS,
      showMore: () => { visibleCount.value += CARD_BATCH; },
      activeId, activeCard, selectedCardId, personaForm, personaDirty, busy, actionError,
      loadCards, switchPersona, prefillPersonaFromCard, submitPersona, removePersona,
    };
  },
  template: `
    <section class="ktrp-stack" data-testid="kt-rp-persona-panel" :aria-busy="busy || cardsLoading">
      <div v-if="state.active" class="ktrp-active-card ktrp-persona-current" data-testid="kt-rp-persona-active">
        <PortraitFrame :card-id="activeId" :name="state.persona?.name || activeCard?.name || ''"
          :has-portrait="Boolean(state.hasPortrait ?? activeCard?.hasPortrait ?? true)" size="md" />
        <div class="ktrp-active-meta">
          <span class="ktrp-chip ktrp-chip--accent">{{ t('personaActiveBanner') }}</span>
          <h4>{{ state.persona?.name || activeCard?.name }}</h4>
          <span v-if="activeCard && activeCard.name !== state.persona?.name" class="ktrp-muted">{{ activeCard.name }}</span>
        </div>
        <ActionButton variant="danger" size="sm" :disabled="busy"
          data-testid="kt-rp-persona-remove-btn" @click="removePersona">{{ t('removePersona') }}</ActionButton>
      </div>
      <p v-else class="ktrp-muted" data-testid="kt-rp-persona-inactive">{{ t('personaInactive') }}</p>

      <div class="ktrp-field-block">
        <div class="ktrp-row-between">
          <h4>{{ t('personaSwitchTitle') }}</h4>
          <ActionButton size="sm" variant="ghost" :disabled="cardsLoading || busy"
            data-testid="kt-rp-refresh-cards-btn" @click="loadCards">{{ t('refreshCards') }}</ActionButton>
        </div>
        <div v-if="cardsError" class="ktrp-banner ktrp-banner--error" role="alert">{{ cardsError }}</div>
        <div v-else-if="cardsLoading && !cards.length" class="ktrp-muted" role="status">{{ t('loading') }}</div>
        <div v-else-if="!cards.length" class="ktrp-empty" data-testid="kt-rp-panel-no-cards">
          <p>{{ t('noCardsInPanel') }}</p>
          <ActionButton size="sm" :disabled="libraryNavUnavailable"
            :title="libraryNavUnavailable ? t('openLibraryUnavailable') : undefined"
            @click="$emit('open-library')">{{ t('openLibrary') }}</ActionButton>
        </div>
        <template v-else>
          <input v-model="search" type="search" class="ktrp-input" data-testid="kt-rp-persona-search"
            :aria-label="t('searchPlaceholder')" :placeholder="t('searchPlaceholder')" />
          <div v-if="filteredCards.length" class="ktrp-card-grid ktrp-persona-cards">
            <button v-for="card in filteredCards.slice(0, visibleCount)" :key="card.id" type="button"
              class="ktrp-card-tile" :data-testid="'kt-rp-persona-card-' + card.id"
              :aria-current="card.id === activeId ? 'true' : undefined" :disabled="busy || cardsLoading"
              @click="switchPersona(card.id)">
              <PortraitFrame :card-id="card.id" :name="card.name" :has-portrait="card.hasPortrait" size="sm" />
              <span class="ktrp-card-tile-name" :title="card.name">{{ card.name }}</span>
              <span v-if="card.id === activeId" class="ktrp-chip ktrp-chip--accent">{{ t('personaActiveBanner') }}</span>
            </button>
            <ActionButton v-if="visibleCount < filteredCards.length" size="sm" variant="ghost"
              data-testid="kt-rp-persona-more" @click="showMore">{{ t('personaMoreCards') }}</ActionButton>
          </div>
          <p v-else class="ktrp-muted" role="status">{{ t('noMatches') }}</p>
        </template>
      </div>

      <div v-if="actionError" class="ktrp-banner ktrp-banner--error" role="alert"
        data-testid="kt-rp-panel-action-error">{{ actionError }}</div>
      <details class="ktrp-diag-details ktrp-card-box" data-testid="kt-rp-persona-editor">
        <summary class="ktrp-diag-summary">{{ t('personaSectionTitle') }}</summary>
        <div class="ktrp-stack ktrp-diag-body" data-testid="kt-rp-persona-form">
          <p class="ktrp-muted">{{ t('personaSectionHint') }}</p>
          <div class="ktrp-field-block">
            <label class="ktrp-label" for="ktrp-card-select">{{ t('chooseCard') }}</label>
            <select id="ktrp-card-select" v-model="selectedCardId" class="ktrp-select"
              :disabled="busy || cardsLoading" data-testid="kt-rp-card-select" @change="personaDirty = true">
              <option v-for="card in cards" :key="card.id" :value="card.id">{{ card.name }} (V{{ card.version }})</option>
            </select>
            <ActionButton size="sm" :disabled="!selectedCardId || cardsLoading || busy"
              data-testid="kt-rp-persona-extract-btn" @click="prefillPersonaFromCard">{{ t('extractFromCard') }}</ActionButton>
          </div>
          <label class="ktrp-field-block">
            <span class="ktrp-label">{{ t('personaName') }}</span>
            <input id="ktrp-persona-name" v-model="personaForm.name" type="text" class="ktrp-input"
              data-testid="kt-rp-persona-name" :disabled="busy" @input="personaDirty = true" />
          </label>
          <label v-for="field in textFields" :key="field.key" class="ktrp-field-block">
            <span class="ktrp-label">{{ t(field.label) }}</span>
            <textarea :id="'ktrp-persona-' + field.key" v-model="personaForm[field.key]" :rows="field.rows"
              class="ktrp-textarea" :data-testid="'kt-rp-persona-' + field.key" :disabled="busy" @input="personaDirty = true" />
          </label>
          <div class="ktrp-row-end">
            <ActionButton variant="primary" :disabled="busy || cardsLoading || !selectedCardId"
              data-testid="kt-rp-persona-apply-btn" @click="submitPersona">
              {{ state.active ? t('updatePersona') : t('applyPersona') }}
            </ActionButton>
          </div>
        </div>
      </details>
    </section>
  `,
};
