import { computed, ref, watch } from "vue";
import { ActionButton, useOwner } from "@kohakuterrarium/ui-sdk";

import {
  PRESENTATION_STYLES,
  formatPresentationStyleLabel,
  normalizePresentationStyle,
} from "./helpers.js";
import { useRoleplayText } from "./strings.js";

const NOVEL_CAST_LIMIT = 32;
const NOVEL_WORLDBOOK_LIMIT = 8;

function hasAnyCardTag(card, targetTags) {
  const tagsList = Array.isArray(card?.tags) ? card.tags : [];
  const lower = new Set(tagsList.map((tag) => String(tag || "").trim().toLowerCase()));
  return targetTags.some((target) => lower.has(target));
}

/**
 * Multi-card Novel Studio session builder extracted from CardLibraryView.
 */
export const StudioNovelBuilder = {
  name: "RoleplayStudioNovelBuilder",
  components: { ActionButton },
  props: {
    cards: { type: Array, default: () => [] },
    worldbooks: { type: Array, default: () => [] },
    presets: { type: Array, default: () => [] },
    personas: { type: Array, default: () => [] },
    defaultPersona: { type: Object, default: null },
    defaultNarrator: { type: Object, required: true },
    castIds: { type: Array, default: () => [] },
    busy: { type: Boolean, default: false },
  },
  emits: ["update:castIds", "launch-novel", "copied-narrator", "action-error"],
  setup(props, { emit, expose }) {
    const owner = useOwner();
    const t = useRoleplayText();

    const novelTitle = ref("");
    const novelPlayerMode = ref("protagonist");
    const novelPersonaMode = ref("__default__");
    const novelPresentationStyle = ref("interactive");
    const novelPlayerName = ref(t("novelDefaultPlayerName"));
    const novelPlayerNameDirty = ref(false);
    const novelPlayerPersona = ref("");
    const novelNarratorCardId = ref("__default__");
    const novelStyleCardId = ref("");
    const novelLaunchPresetId = ref("__none__");
    const defaultNarratorRulesExpanded = ref(false);
    const copyingDefaultNarrator = ref(false);
    const novelWorldbookIds = ref([]);
    const novelIncludeCardLore = ref(false);
    const novelEnableStoryChoices = ref(true);
    const novelPremise = ref("");
    const novelSheetHint = ref("");
    const novelPrologueMode = ref("none");
    const novelPrologueTitle = ref("");
    const novelPrologueText = ref("");
    const novelProloguePrompt = ref("");

    const novelCastAtLimit = computed(() => props.castIds.length >= NOVEL_CAST_LIMIT);
    const novelWorldbooksAtLimit = computed(
      () => novelWorldbookIds.value.length >= NOVEL_WORLDBOOK_LIMIT,
    );

    const narratorCardOptions = computed(() => {
      const tagged = [];
      const others = [];
      for (const card of props.cards) {
        if (hasAnyCardTag(card, ["narrator"])) {
          tagged.push({
            id: card.id,
            label: t("novelNarratorTaggedBadge", { name: card.name }),
          });
        } else {
          others.push({ id: card.id, label: card.name });
        }
      }
      return [...tagged, ...others];
    });

    const styleCardOptions = computed(() => {
      const tagged = [];
      const others = [];
      for (const card of props.cards) {
        if (hasAnyCardTag(card, ["style", "prose"])) {
          tagged.push({
            id: card.id,
            label: t("novelStyleTaggedBadge", { name: card.name }),
          });
        } else {
          others.push({ id: card.id, label: card.name });
        }
      }
      return [...tagged, ...others];
    });

    watch(
      () => props.cards,
      (list) => {
        if (!list.length) {
          if (novelNarratorCardId.value !== "__default__" && novelNarratorCardId.value !== "__none__") {
            novelNarratorCardId.value = "__default__";
          }
          novelStyleCardId.value = "";
          return;
        }
        const validIds = new Set(list.map((c) => c.id));
        if (
          novelNarratorCardId.value !== "__default__" &&
          novelNarratorCardId.value !== "__none__" &&
          !validIds.has(novelNarratorCardId.value)
        ) {
          novelNarratorCardId.value = "__default__";
        }
        if (novelStyleCardId.value && !validIds.has(novelStyleCardId.value)) {
          novelStyleCardId.value = "";
        }
      },
      { immediate: true },
    );

    watch(
      () => props.worldbooks,
      (list) => {
        const validIds = new Set(list.map((wb) => wb.id));
        novelWorldbookIds.value = novelWorldbookIds.value.filter((id) => validIds.has(id));
      },
      { immediate: true },
    );

    watch(
      () => props.presets,
      (list) => {
        const validIds = new Set(list.map((preset) => preset.id));
        if (
          novelLaunchPresetId.value &&
          novelLaunchPresetId.value !== "__none__" &&
          !validIds.has(novelLaunchPresetId.value)
        ) {
          novelLaunchPresetId.value = "__none__";
        }
      },
      { immediate: true },
    );

    watch(
      () => props.personas,
      (list) => {
        if (
          novelPersonaMode.value !== "__default__" &&
          novelPersonaMode.value !== "__custom__" &&
          !list.some((p) => p.id === novelPersonaMode.value)
        ) {
          novelPersonaMode.value = "__default__";
        }
      },
    );

    watch(
      [
        novelPersonaMode,
        () => props.personas,
        () => props.defaultPersona,
        () => t("novelDefaultPlayerName"),
      ],
      ([modeVal, list, effectiveDefault, defaultName]) => {
        if (modeVal === "__custom__") return;
        const chosen =
          modeVal === "__default__"
            ? effectiveDefault
            : list.find((p) => p.id === modeVal) || null;
        if (chosen) {
          novelPlayerName.value = chosen.name;
          novelPlayerPersona.value = chosen.description;
          novelPlayerNameDirty.value = false;
        } else {
          novelPlayerName.value = defaultName;
          novelPlayerPersona.value = "";
          novelPlayerNameDirty.value = false;
        }
      },
      { immediate: true },
    );

    watch(
      () => t("novelDefaultPlayerName"),
      (nextDefault) => {
        if (
          novelPersonaMode.value === "__default__" &&
          !props.defaultPersona &&
          !novelPlayerNameDirty.value
        ) {
          novelPlayerName.value = nextDefault;
        }
      },
    );

    function presentationStyleLabel(styleKey) {
      return formatPresentationStyleLabel(t, styleKey);
    }

    function onNovelPlayerTextInput() {
      novelPlayerNameDirty.value = true;
      if (novelPersonaMode.value !== "__custom__") {
        novelPersonaMode.value = "__custom__";
      }
    }

    function toggleNovelCast(cardId) {
      const next = [...props.castIds];
      const idx = next.indexOf(cardId);
      if (idx >= 0) {
        next.splice(idx, 1);
        emit("update:castIds", next);
      } else if (next.length < NOVEL_CAST_LIMIT) {
        next.push(cardId);
        emit("update:castIds", next);
      }
    }

    function toggleNovelWorldbook(bookId) {
      const idx = novelWorldbookIds.value.indexOf(bookId);
      if (idx >= 0) {
        novelWorldbookIds.value.splice(idx, 1);
      } else if (novelWorldbookIds.value.length < NOVEL_WORLDBOOK_LIMIT) {
        novelWorldbookIds.value.push(bookId);
      }
    }

    function buildNovelLaunchPayload(cardIds) {
      const resolvedName = novelTitle.value.trim() || t("novelDefaultTitle");
      const modeValue = novelPlayerMode.value === "director" ? "director" : "protagonist";
      const payload = {
        cardIds: [...cardIds],
        name: resolvedName,
        narratorCardId: novelNarratorCardId.value || "__default__",
        worldbookIds: [...novelWorldbookIds.value],
        includeCardLore: Boolean(novelIncludeCardLore.value),
        enableStoryChoices: Boolean(novelEnableStoryChoices.value),
        presentationStyle: normalizePresentationStyle(novelPresentationStyle.value),
        playerMode: modeValue,
        premise: novelPremise.value.trim(),
        sheetHint: novelSheetHint.value.trim(),
        prologueTitle: novelPrologueMode.value === "static" ? novelPrologueTitle.value.trim() : "",
        prologueText: novelPrologueMode.value === "static" ? novelPrologueText.value.trim() : "",
        prologuePrompt:
          novelPrologueMode.value === "prompt" ? novelProloguePrompt.value.trim() : "",
      };
      if (modeValue === "director") {
        payload.playerName = "Player";
        payload.playerPersona = "";
      } else if (novelPersonaMode.value === "__custom__") {
        payload.personaId = null;
        payload.playerName = novelPlayerName.value.trim() || "Player";
        payload.playerPersona = novelPlayerPersona.value.trim();
      } else if (novelPersonaMode.value && novelPersonaMode.value !== "__default__") {
        payload.personaId = novelPersonaMode.value;
      }
      if (novelStyleCardId.value) {
        payload.styleCardId = novelStyleCardId.value;
      }
      if (novelLaunchPresetId.value && novelLaunchPresetId.value !== "__none__") {
        payload.presetId = novelLaunchPresetId.value;
      }
      return payload;
    }

    async function copyDefaultNarrator() {
      if (props.busy || copyingDefaultNarrator.value) return;
      copyingDefaultNarrator.value = true;
      emit("action-error", "");
      try {
        const res = await owner.call("copy_default_narrator", {});
        emit("copied-narrator", res);
      } catch (err) {
        emit("action-error", err?.message || String(err));
      } finally {
        copyingDefaultNarrator.value = false;
      }
    }

    function launchWithCardIds(cardIds) {
      if (!Array.isArray(cardIds) || !cardIds.length || props.busy) return;
      emit("launch-novel", buildNovelLaunchPayload(cardIds));
    }

    function launchNovelFromCast() {
      launchWithCardIds(props.castIds);
    }

    expose({ launchWithCardIds });

    return {
      t,
      novelCastLimit: NOVEL_CAST_LIMIT,
      novelWorldbookLimit: NOVEL_WORLDBOOK_LIMIT,
      novelCastAtLimit,
      novelWorldbooksAtLimit,
      novelTitle,
      novelPlayerMode,
      novelPersonaMode,
      novelPresentationStyle,
      novelPlayerName,
      novelPlayerPersona,
      novelNarratorCardId,
      novelStyleCardId,
      novelLaunchPresetId,
      defaultNarratorRulesExpanded,
      copyingDefaultNarrator,
      narratorCardOptions,
      styleCardOptions,
      novelWorldbookIds,
      novelIncludeCardLore,
      novelEnableStoryChoices,
      novelPremise,
      novelSheetHint,
      novelPrologueMode,
      novelPrologueTitle,
      novelPrologueText,
      novelProloguePrompt,
      presentationStyleOptions: PRESENTATION_STYLES,
      presentationStyleLabel,
      onNovelPlayerTextInput,
      toggleNovelCast,
      toggleNovelWorldbook,
      copyDefaultNarrator,
      launchNovelFromCast,
    };
  },
  template: `
    <div class="ktrp-card-box" data-testid="kt-rp-studio-novel-builder">
      <div class="ktrp-row-between">
        <div>
          <h4>{{ t('studioLaunchNovelTitle') }}</h4>
          <p class="ktrp-muted">{{ t('studioLaunchNovelHint', { max: novelCastLimit }) }}</p>
        </div>
        <span class="ktrp-chip" :class="{ 'ktrp-chip--accent': novelCastAtLimit }" data-testid="kt-rp-novel-cast-count">
          {{ t('studioNovelSelectedCount', { count: castIds.length, max: novelCastLimit }) }}
        </span>
      </div>
      <p v-if="novelCastAtLimit" class="ktrp-muted" data-testid="kt-rp-novel-cast-limit-hint">
        {{ t('studioNovelLimitReached', { max: novelCastLimit }) }}
      </p>

      <div class="ktrp-form-grid">
        <div class="ktrp-field-block">
          <label class="ktrp-label" for="ktrp-studio-novel-name">{{ t('studioNovelNameLabel') }}</label>
          <input
            id="ktrp-studio-novel-name"
            v-model="novelTitle"
            type="text"
            class="ktrp-input"
            :placeholder="t('novelDefaultTitle')"
            data-testid="kt-rp-studio-novel-name"
          />
        </div>

        <div class="ktrp-field-block">
          <label class="ktrp-label" for="ktrp-novel-player-mode">{{ t('novelPlayerModeLabel') }}</label>
          <select
            id="ktrp-novel-player-mode"
            v-model="novelPlayerMode"
            class="ktrp-select"
            data-testid="kt-rp-novel-player-mode"
          >
            <option value="protagonist">{{ t('novelPlayerModeProtagonist') }}</option>
            <option value="director">{{ t('novelPlayerModeDirector') }}</option>
          </select>
        </div>
      </div>

      <div v-if="novelPlayerMode === 'protagonist'" class="ktrp-sub-card" data-testid="kt-rp-novel-protagonist-fields">
        <div class="ktrp-field-block">
          <label class="ktrp-label" for="ktrp-novel-persona-select">{{ t('userPersonaSelectLabel') }}</label>
          <select
            id="ktrp-novel-persona-select"
            v-model="novelPersonaMode"
            class="ktrp-select"
            data-testid="kt-rp-novel-persona-select"
          >
            <option value="__default__">
              {{
                defaultPersona
                  ? t('sessionPersonaFollowDefault', { name: defaultPersona.name })
                  : t('sessionPersonaFollowDefaultNone')
              }}
            </option>
            <option value="__custom__">{{ t('sessionPersonaCustomOption') }}</option>
            <option
              v-for="persona in personas"
              :key="'novel-persona-' + persona.id"
              :value="persona.id"
            >
              {{ persona.isDefault ? t('personaDefaultOptionLabel', { name: persona.name }) : persona.name }}
            </option>
          </select>
        </div>
        <div class="ktrp-field-block">
          <label class="ktrp-label" for="ktrp-novel-player-name">{{ t('novelPlayerNameLabel') }}</label>
          <input
            id="ktrp-novel-player-name"
            v-model="novelPlayerName"
            type="text"
            class="ktrp-input"
            maxlength="80"
            :placeholder="t('novelDefaultPlayerName')"
            data-testid="kt-rp-novel-player-name"
            @input="onNovelPlayerTextInput"
          />
        </div>
        <div class="ktrp-field-block">
          <label class="ktrp-label" for="ktrp-novel-player-persona">{{ t('novelPlayerPersonaLabel') }}</label>
          <textarea
            id="ktrp-novel-player-persona"
            v-model="novelPlayerPersona"
            rows="2"
            class="ktrp-textarea"
            maxlength="4000"
            :placeholder="t('novelPlayerPersonaPlaceholder')"
            data-testid="kt-rp-novel-player-persona"
            @input="onNovelPlayerTextInput"
          />
        </div>
      </div>

      <div class="ktrp-field-block">
        <span class="ktrp-label">{{ t('presentationStyleLabel') }}</span>
        <div
          class="ktrp-style-switch"
          role="group"
          :aria-label="t('presentationStyleLabel')"
          data-testid="kt-rp-novel-presentation-style"
        >
          <button
            v-for="styleKey in presentationStyleOptions"
            :key="styleKey"
            type="button"
            class="ktrp-style-btn"
            :class="{ 'is-active': novelPresentationStyle === styleKey }"
            :aria-pressed="String(novelPresentationStyle === styleKey)"
            :data-testid="'kt-rp-novel-style-' + styleKey"
            @click="novelPresentationStyle = styleKey"
          >
            {{ presentationStyleLabel(styleKey) }}
          </button>
        </div>
        <p v-if="novelPresentationStyle === 'prose'" class="ktrp-muted">
          {{ t('presentationStyleProseHint') }}
        </p>
      </div>

      <div class="ktrp-field-block">
        <span class="ktrp-label">{{ t('novelCastTitle') }}</span>
        <div class="ktrp-cast-picker">
          <label
            v-for="card in cards"
            :key="card.id"
            class="ktrp-cast-check"
            :class="{ 'is-disabled': novelCastAtLimit && !castIds.includes(card.id) }"
            :data-testid="'kt-rp-novel-pick-' + card.id"
          >
            <input
              type="checkbox"
              :checked="castIds.includes(card.id)"
              :disabled="novelCastAtLimit && !castIds.includes(card.id)"
              @change="toggleNovelCast(card.id)"
            />
            <span>{{ card.name }}</span>
          </label>
        </div>
        <p class="ktrp-muted" data-testid="kt-rp-novel-first-mes-note">
          {{ t('novelFirstMesIgnoredNote') }}
        </p>
      </div>

      <div class="ktrp-form-grid">
        <div class="ktrp-field-block">
          <label class="ktrp-label" for="ktrp-novel-narrator-card">{{ t('novelNarratorLabel') }}</label>
          <select
            id="ktrp-novel-narrator-card"
            v-model="novelNarratorCardId"
            class="ktrp-select"
            data-testid="kt-rp-novel-narrator-card"
          >
            <option value="__default__">{{ t('novelNarratorDefaultOption') }}</option>
            <option value="__none__">{{ t('novelNarratorNoneOption') }}</option>
            <option v-for="item in narratorCardOptions" :key="'narr-' + item.id" :value="item.id">
              {{ item.label }}
            </option>
          </select>
        </div>

        <div class="ktrp-field-block">
          <label class="ktrp-label" for="ktrp-novel-style-card">{{ t('novelStyleCardLabel') }}</label>
          <select
            id="ktrp-novel-style-card"
            v-model="novelStyleCardId"
            class="ktrp-select"
            data-testid="kt-rp-novel-style-card"
          >
            <option value="">{{ t('novelStyleCardNoneOption') }}</option>
            <option v-for="item in styleCardOptions" :key="'style-' + item.id" :value="item.id">
              {{ item.label }}
            </option>
          </select>
        </div>
      </div>

      <div class="ktrp-field-block">
        <label class="ktrp-label" for="ktrp-novel-preset-select">{{ t('novelPresetLaunchLabel') }}</label>
        <select
          id="ktrp-novel-preset-select"
          v-model="novelLaunchPresetId"
          class="ktrp-select"
          data-testid="kt-rp-novel-preset-select"
        >
          <option value="__none__">{{ t('novelPresetNoneOption') }}</option>
          <option
            v-for="preset in presets"
            :key="'novel-preset-' + preset.id"
            :value="preset.id"
          >
            {{ preset.builtIn ? t('presetBuiltInOptionLabel', { name: preset.name }) : preset.name }}
          </option>
        </select>
      </div>

      <div
        v-if="novelNarratorCardId === '__default__'"
        class="ktrp-sub-card ktrp-default-narrator-card"
        data-testid="kt-rp-default-narrator-preview"
      >
        <div class="ktrp-default-narrator-head">
          <img
            :src="defaultNarrator.portraitUrl"
            :alt="defaultNarrator.name"
            class="ktrp-narrator-thumb"
            data-testid="kt-rp-default-narrator-thumb"
          />
          <div class="ktrp-default-narrator-meta">
            <div class="ktrp-row-between">
              <strong>{{ defaultNarrator.name }}</strong>
              <div class="ktrp-inline-actions">
                <ActionButton
                  v-if="defaultNarrator.description || defaultNarrator.personality || defaultNarrator.examples"
                  size="sm"
                  variant="ghost"
                  :aria-expanded="String(defaultNarratorRulesExpanded)"
                  data-testid="kt-rp-default-narrator-rules-toggle"
                  @click="defaultNarratorRulesExpanded = !defaultNarratorRulesExpanded"
                >
                  {{ defaultNarratorRulesExpanded ? t('novelDefaultNarratorCollapseBtn') : t('novelDefaultNarratorExpandBtn') }}
                </ActionButton>
                <ActionButton
                  size="sm"
                  :disabled="busy || copyingDefaultNarrator"
                  data-testid="kt-rp-copy-default-narrator"
                  @click="copyDefaultNarrator"
                >
                  {{ copyingDefaultNarrator ? t('novelCopyingDefaultNarratorBtn') : t('novelCopyDefaultNarratorBtn') }}
                </ActionButton>
              </div>
            </div>
            <p v-if="defaultNarrator.description && !defaultNarratorRulesExpanded" class="ktrp-muted ktrp-narrator-summary">
              {{ defaultNarrator.description }}
            </p>
          </div>
        </div>
        <div
          v-if="defaultNarratorRulesExpanded"
          class="ktrp-stack"
          data-testid="kt-rp-default-narrator-rules"
        >
          <p v-if="defaultNarrator.description" class="ktrp-muted ktrp-pre">{{ defaultNarrator.description }}</p>
          <p v-if="defaultNarrator.personality" class="ktrp-muted ktrp-pre">{{ defaultNarrator.personality }}</p>
          <pre v-if="defaultNarrator.examples" class="ktrp-quote-box ktrp-pre">{{ defaultNarrator.examples }}</pre>
        </div>
      </div>

      <div class="ktrp-field-block">
        <span class="ktrp-label">{{ t('novelWorldbooksLabel', { max: novelWorldbookLimit }) }}</span>
        <div
          v-if="worldbooks.length"
          class="ktrp-cast-picker"
          data-testid="kt-rp-novel-worldbooks"
        >
          <label
            v-for="wb in worldbooks"
            :key="wb.id"
            class="ktrp-cast-check"
            :class="{ 'is-disabled': novelWorldbooksAtLimit && !novelWorldbookIds.includes(wb.id) }"
          >
            <input
              type="checkbox"
              :checked="novelWorldbookIds.includes(wb.id)"
              :disabled="novelWorldbooksAtLimit && !novelWorldbookIds.includes(wb.id)"
              :data-testid="'kt-rp-novel-worldbook-' + wb.id"
              @change="toggleNovelWorldbook(wb.id)"
            />
            <span>{{ wb.name }} ({{ wb.supportedEntries }}/{{ wb.totalEntries }})</span>
          </label>
        </div>
        <p v-else class="ktrp-muted" data-testid="kt-rp-novel-worldbooks">
          {{ t('novelWorldbooksEmpty') }}
        </p>
        <label class="ktrp-mvu-option">
          <input
            v-model="novelIncludeCardLore"
            type="checkbox"
            data-testid="kt-rp-novel-include-card-lore"
          />
          <span>{{ t('novelIncludeCardLoreLabel') }}</span>
        </label>
        <label class="ktrp-mvu-option">
          <input
            v-model="novelEnableStoryChoices"
            type="checkbox"
            data-testid="kt-rp-novel-story-choices-toggle"
          />
          <span>{{ t('storyChoicesEnableLabel') }}</span>
        </label>
      </div>

      <div class="ktrp-field-block">
        <label class="ktrp-label" for="ktrp-novel-premise">{{ t('novelPremiseLabel') }}</label>
        <textarea
          id="ktrp-novel-premise"
          v-model="novelPremise"
          rows="2"
          class="ktrp-textarea"
          maxlength="8000"
          :placeholder="t('novelPremisePlaceholder')"
          data-testid="kt-rp-novel-premise"
        />
      </div>

      <div class="ktrp-field-block">
        <label class="ktrp-label" for="ktrp-novel-sheet-hint">{{ t('novelSheetHintLabel') }}</label>
        <input
          id="ktrp-novel-sheet-hint"
          v-model="novelSheetHint"
          type="text"
          class="ktrp-input"
          maxlength="1000"
          :placeholder="t('novelSheetHintPlaceholder')"
          data-testid="kt-rp-novel-sheet-hint"
        />
      </div>

      <div class="ktrp-field-block">
        <label class="ktrp-label" for="ktrp-novel-prologue-mode">{{ t('novelPrologueModeLabel') }}</label>
        <select
          id="ktrp-novel-prologue-mode"
          v-model="novelPrologueMode"
          class="ktrp-select"
          data-testid="kt-rp-novel-prologue-mode"
        >
          <option value="none">{{ t('novelPrologueNone') }}</option>
          <option value="static">{{ t('novelPrologueStatic') }}</option>
          <option value="prompt">{{ t('novelProloguePrompt') }}</option>
        </select>
      </div>

      <div v-if="novelPrologueMode === 'static'" class="ktrp-sub-card" data-testid="kt-rp-novel-prologue-static">
        <div class="ktrp-field-block">
          <label class="ktrp-label" for="ktrp-novel-prologue-title">{{ t('novelPrologueTitleLabel') }}</label>
          <input
            id="ktrp-novel-prologue-title"
            v-model="novelPrologueTitle"
            type="text"
            class="ktrp-input"
            maxlength="200"
            :placeholder="t('novelPrologueTitleDefault')"
            data-testid="kt-rp-novel-prologue-title"
          />
        </div>
        <div class="ktrp-field-block">
          <label class="ktrp-label" for="ktrp-novel-prologue-text">{{ t('novelPrologueTextLabel') }}</label>
          <textarea
            id="ktrp-novel-prologue-text"
            v-model="novelPrologueText"
            rows="4"
            class="ktrp-textarea"
            maxlength="20000"
            :placeholder="t('novelPrologueTextPlaceholder')"
            data-testid="kt-rp-novel-prologue-text"
          />
        </div>
      </div>

      <div v-else-if="novelPrologueMode === 'prompt'" class="ktrp-sub-card" data-testid="kt-rp-novel-prologue-prompt-box">
        <div class="ktrp-field-block">
          <label class="ktrp-label" for="ktrp-novel-prologue-prompt">{{ t('novelProloguePromptLabel') }}</label>
          <textarea
            id="ktrp-novel-prologue-prompt"
            v-model="novelProloguePrompt"
            rows="3"
            class="ktrp-textarea"
            maxlength="4000"
            :placeholder="t('novelProloguePromptPlaceholder')"
            data-testid="kt-rp-novel-prologue-prompt"
          />
        </div>
      </div>

      <div class="ktrp-row-end">
        <ActionButton
          variant="primary"
          size="sm"
          :disabled="busy || !castIds.length"
          data-testid="kt-rp-studio-launch-novel-btn"
          @click="launchNovelFromCast"
        >
          {{ t('studioLaunchNovelBtn') }}
        </ActionButton>
      </div>
    </div>
  `,
};
