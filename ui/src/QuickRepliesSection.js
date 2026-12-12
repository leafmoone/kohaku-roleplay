import { computed } from "vue";
import { ActionButton } from "@kohakuterrarium/ui-sdk";
import { useRoleplayText } from "./strings.js";

export const QuickRepliesSection = {
  name: "QuickRepliesSection",
  components: { ActionButton },
  props: {
    replies: { type: Array, required: true },
    busy: Boolean,
    runtimeActive: Boolean,
    turnBusy: Boolean,
    formOpen: Boolean,
    label: { type: String, required: true },
    message: { type: String, required: true },
    error: String,
  },
  emits: ["toggle", "send", "save", "delete", "update:label", "update:message"],
  setup(props, { emit }) {
    const labelDraft = computed({
      get: () => props.label,
      set: (value) => emit("update:label", value),
    });
    const messageDraft = computed({
      get: () => props.message,
      set: (value) => emit("update:message", value),
    });
    return { t: useRoleplayText(), labelDraft, messageDraft };
  },
  template: `
    <div class="ktrp-card-box" data-testid="kt-rp-quick-replies-card">
      <div class="ktrp-row-between">
        <strong class="ktrp-box-head">{{ t('quickRepliesTitle') }}</strong>
        <ActionButton
          size="sm"
          variant="ghost"
          :aria-expanded="String(formOpen)"
          :disabled="busy"
          data-testid="kt-rp-quick-reply-add-toggle"
          @click="$emit('toggle')"
        >
          {{ formOpen ? t('quickReplyAddCloseBtn') : t('quickReplyAddBtn') }}
        </ActionButton>
      </div>
      <div v-if="replies.length" class="ktrp-inline-actions">
        <span
          v-for="qr in replies"
          :key="qr.id"
          class="ktrp-quick-reply-item"
        >
          <ActionButton
            size="sm"
            variant="secondary"
            :disabled="busy || turnBusy || !runtimeActive"
            :title="!runtimeActive ? t('dormantActionBlocked') : qr.text"
            data-testid="kt-rp-quick-reply-send-btn"
            :data-quick-reply-id="qr.id"
            @click="$emit('send', qr)"
          >
            {{ qr.label }}
          </ActionButton>
          <button
            type="button"
            class="ktrp-chip-x"
            :disabled="busy"
            :aria-label="t('quickReplyDeleteBtn')"
            :title="t('quickReplyDeleteBtn')"
            data-testid="kt-rp-quick-reply-delete-btn"
            :data-quick-reply-id="qr.id"
            @click="$emit('delete', qr.id)"
          >
            ×
          </button>
        </span>
      </div>
      <p v-else class="ktrp-muted">{{ t('quickRepliesEmpty') }}</p>
      <div v-if="formOpen" class="ktrp-stack" data-testid="kt-rp-quick-reply-form">
        <div class="ktrp-row-between">
          <input
            v-model="labelDraft"
            type="text"
            class="ktrp-input"
            maxlength="40"
            :disabled="busy"
            :placeholder="t('quickReplyLabelPlaceholder')"
            data-testid="kt-rp-quick-reply-label-input"
          />
          <ActionButton
            size="sm"
            variant="primary"
            :disabled="busy || !label.trim() || !message.trim()"
            data-testid="kt-rp-quick-reply-save-btn"
            @click="$emit('save')"
          >
            {{ t('quickReplySaveBtn') }}
          </ActionButton>
        </div>
        <textarea
          v-model="messageDraft"
          rows="2"
          class="ktrp-textarea"
          maxlength="2000"
          :disabled="busy"
          :placeholder="t('quickReplyTextPlaceholder')"
          data-testid="kt-rp-quick-reply-text-input"
        />
      </div>
      <p
        v-if="error"
        class="ktrp-error-inline"
        role="alert"
        data-testid="kt-rp-quick-reply-error"
      >
        {{ error }}
      </p>
    </div>
  `,
};
