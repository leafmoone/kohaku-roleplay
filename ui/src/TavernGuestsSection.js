import { computed } from "vue";
import { ActionButton } from "@kohakuterrarium/ui-sdk";
import { useRoleplayText } from "./strings.js";

export const TavernGuestsSection = {
  name: "TavernGuestsSection",
  components: { ActionButton },
  props: {
    primaryId: String,
    primaryName: String,
    guests: { type: Array, required: true },
    cards: { type: Array, required: true },
    busy: Boolean,
    runtimeActive: Boolean,
    turnBusy: Boolean,
    cardsLoading: Boolean,
    cardId: { type: String, required: true },
    context: { type: String, required: true },
    error: String,
  },
  emits: ["add", "remove", "speak", "update:cardId", "update:context"],
  setup(props, { emit }) {
    const contextDraft = computed({
      get: () => props.context,
      set: (value) => emit("update:context", value),
    });
    return { t: useRoleplayText(), contextDraft };
  },
  template: `
    <div class="ktrp-card-box" data-testid="kt-rp-tavern-guests-card">
      <div class="ktrp-row-between">
        <strong class="ktrp-box-head">{{ t('tavernGuestsTitle') }}</strong>
        <span class="ktrp-chip">{{ 1 + guests.length }}</span>
      </div>
      <div class="ktrp-chip-row">
        <span class="ktrp-quick-reply-item ktrp-chip ktrp-chip--accent">
          <span>{{ primaryName }}</span>
          <span class="ktrp-muted">{{ t('tavernPrimarySpeakerBadge') }}</span>
          <ActionButton
            size="sm"
            variant="ghost"
            :disabled="busy || turnBusy || !runtimeActive"
            :title="!runtimeActive ? t('dormantActionBlocked') : t('tavernSpeakBtn')"
            data-testid="kt-rp-tavern-speaker-btn"
            :data-card-id="primaryId || ''"
            @click="$emit('speak', null)"
          >
            {{ t('tavernSpeakBtn') }}
          </ActionButton>
        </span>
        <div
          v-for="guest in guests"
          :key="guest.cardId"
          class="ktrp-tavern-guest-item"
        >
          <span class="ktrp-quick-reply-item ktrp-chip">
            <span>{{ guest.name }}</span>
            <span
              v-if="!guest.introduced"
              class="ktrp-muted ktrp-tavern-guest-arriving"
              data-testid="kt-rp-tavern-guest-arriving-badge"
            >
              {{ t('tavernGuestArrivingBadge') }}
            </span>
            <ActionButton
              size="sm"
              variant="ghost"
              :disabled="busy || turnBusy || !runtimeActive"
              :title="!runtimeActive ? t('dormantActionBlocked') : t('tavernSpeakBtn')"
              data-testid="kt-rp-tavern-speaker-btn"
              :data-card-id="guest.cardId"
              @click="$emit('speak', guest.cardId)"
            >
              {{ t('tavernSpeakBtn') }}
            </ActionButton>
            <button
              type="button"
              class="ktrp-chip-x"
              :disabled="busy"
              :aria-label="t('tavernGuestRemoveBtn')"
              :title="t('tavernGuestRemoveBtn')"
              data-testid="kt-rp-tavern-guest-remove-btn"
              :data-card-id="guest.cardId"
              @click="$emit('remove', guest.cardId)"
            >
              ×
            </button>
          </span>
          <p
            v-if="guest.entryContext"
            class="ktrp-muted ktrp-director-hint ktrp-tavern-guest-context"
            data-testid="kt-rp-tavern-guest-context-note"
          >
            {{ guest.entryContext }}
          </p>
        </div>
      </div>
      <div class="ktrp-tavern-guest-add">
        <div class="ktrp-row-between">
          <select
            :value="cardId"
            @change="$emit('update:cardId', $event.target.value)"
            class="ktrp-select"
            :disabled="busy || cardsLoading"
            data-testid="kt-rp-tavern-guest-select"
          >
            <option value="">{{ t('tavernGuestSelectPlaceholder') }}</option>
            <option
              v-for="card in cards"
              :key="card.id"
              :value="card.id"
            >
              {{ card.name }}
            </option>
          </select>
          <ActionButton
            size="sm"
            variant="secondary"
            :disabled="busy || !cardId"
            data-testid="kt-rp-tavern-guest-add-btn"
            @click="$emit('add')"
          >
            {{ t('tavernGuestAddBtn') }}
          </ActionButton>
        </div>
        <input
          v-model="contextDraft"
          type="text"
          class="ktrp-input"
          :placeholder="t('tavernGuestContextPlaceholder')"
          :disabled="busy"
          data-testid="kt-rp-tavern-guest-context-input"
          @keyup.enter="$emit('add')"
        />
      </div>
      <p
        v-if="error"
        class="ktrp-error-inline"
        role="alert"
        data-testid="kt-rp-tavern-guest-error"
      >
        {{ error }}
      </p>
    </div>
  `,
};
