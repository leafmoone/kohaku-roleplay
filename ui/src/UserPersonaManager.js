import { ref, watch } from "vue";
import { ActionButton, confirm, notify, useOwner } from "@kohakuterrarium/ui-sdk";

import { useRoleplayText } from "./strings.js";

/**
 * Collapsible User Personas library section for CardCatalog (list, create, edit, delete, default toggle).
 */
export const UserPersonaManager = {
  name: "RoleplayUserPersonaManager",
  components: { ActionButton },
  props: {
    personas: { type: Array, default: () => [] },
    defaultPersona: { type: Object, default: null },
    busy: { type: Boolean, default: false },
  },
  emits: ["catalog-state", "action-error"],
  setup(props, { emit }) {
    const owner = useOwner();
    const t = useRoleplayText();

    const personasExpanded = ref(false);
    const editingPersonaId = ref("");
    const personaDraftName = ref("");
    const personaDraftDescription = ref("");
    const personaDraftIsDefault = ref(false);
    const savingPersona = ref(false);
    const personaFormError = ref("");

    function resetPersonaDraft() {
      editingPersonaId.value = "";
      personaDraftName.value = "";
      personaDraftDescription.value = "";
      personaDraftIsDefault.value = false;
      personaFormError.value = "";
    }

    watch(
      () => props.personas,
      (list) => {
        const items = Array.isArray(list) ? list : [];
        if (editingPersonaId.value && !items.some((p) => p.id === editingPersonaId.value)) {
          resetPersonaDraft();
        }
      },
    );

    async function applyCatalogMutationState(nextState) {
      if (nextState && typeof nextState === "object") {
        owner.state.value = nextState;
        owner.status.value = "ready";
        owner.error.value = "";
        emit("catalog-state", nextState);
        return true;
      }
      const refreshed = await owner.refresh();
      return Boolean(refreshed && owner.status.value === "ready");
    }

    function startEditPersona(persona) {
      if (!persona) return;
      personasExpanded.value = true;
      editingPersonaId.value = persona.id;
      personaDraftName.value = persona.name || "";
      personaDraftDescription.value = persona.description || "";
      personaDraftIsDefault.value = Boolean(persona.isDefault);
      personaFormError.value = "";
    }

    async function savePersona() {
      if (props.busy || savingPersona.value) return;
      const cleanName = personaDraftName.value.trim();
      if (!cleanName) {
        personaFormError.value = t("personaNameRequiredError");
        return;
      }
      const cleanDesc = personaDraftDescription.value.trim();
      const targetId = editingPersonaId.value;
      savingPersona.value = true;
      personaFormError.value = "";
      emit("action-error", "");
      try {
        const nextState = targetId
          ? await owner.call("update_persona", {
              id: targetId,
              name: cleanName,
              description: cleanDesc,
              isDefault: Boolean(personaDraftIsDefault.value),
            })
          : await owner.call("create_persona", {
              name: cleanName,
              description: cleanDesc,
              isDefault: Boolean(personaDraftIsDefault.value),
            });
        const ok = await applyCatalogMutationState(nextState);
        if (!ok) return;
        resetPersonaDraft();
        notify(t(targetId ? "personaUpdatedToast" : "personaCreatedToast"), "success");
      } catch (err) {
        emit("action-error", err?.message || String(err));
      } finally {
        savingPersona.value = false;
      }
    }

    async function removePersona(persona) {
      if (!persona || props.busy || savingPersona.value) return;
      const accepted = await confirm(
        t("personaDeleteConfirm", { name: persona.name }),
        t("personaDeleteTitle"),
      );
      if (!accepted) return;
      savingPersona.value = true;
      emit("action-error", "");
      try {
        const nextState = await owner.call("delete_persona", { id: persona.id });
        const ok = await applyCatalogMutationState(nextState);
        if (!ok) return;
        if (editingPersonaId.value === persona.id) {
          resetPersonaDraft();
        }
        notify(t("personaDeletedToast"), "success");
      } catch (err) {
        emit("action-error", err?.message || String(err));
      } finally {
        savingPersona.value = false;
      }
    }

    async function toggleDefaultPersona(persona) {
      if (!persona || props.busy || savingPersona.value) return;
      savingPersona.value = true;
      emit("action-error", "");
      try {
        const nextState = await owner.call("set_default_persona", {
          personaId: persona.isDefault ? null : persona.id,
        });
        const ok = await applyCatalogMutationState(nextState);
        if (!ok) return;
        notify(t("personaDefaultSavedToast"), "success");
      } catch (err) {
        emit("action-error", err?.message || String(err));
      } finally {
        savingPersona.value = false;
      }
    }

    return {
      t,
      personasExpanded,
      editingPersonaId,
      personaDraftName,
      personaDraftDescription,
      personaDraftIsDefault,
      savingPersona,
      personaFormError,
      resetPersonaDraft,
      startEditPersona,
      savePersona,
      removePersona,
      toggleDefaultPersona,
    };
  },
  template: `
    <div
      class="ktrp-card-box ktrp-personas-section"
      data-testid="kt-rp-personas-section"
    >
      <div class="ktrp-row-between">
        <div class="ktrp-inline-actions">
          <h4>{{ t('userPersonasTitle') }}</h4>
          <span class="ktrp-chip" data-testid="kt-rp-personas-count-badge">
            {{ t('userPersonasCountBadge', { count: personas.length }) }}
          </span>
          <span
            v-if="defaultPersona"
            class="ktrp-chip ktrp-chip--accent"
            data-testid="kt-rp-personas-default-badge"
          >
            {{ t('userPersonasDefaultBadge', { name: defaultPersona.name }) }}
          </span>
        </div>
        <ActionButton
          size="sm"
          variant="ghost"
          :aria-expanded="String(personasExpanded)"
          data-testid="kt-rp-personas-toggle-btn"
          @click="personasExpanded = !personasExpanded"
        >
          {{ personasExpanded ? t('collapseFieldBtn') : t('userPersonasManageBtn') }}
        </ActionButton>
      </div>
      <p class="ktrp-muted">{{ t('userPersonasHint') }}</p>

      <div v-if="personasExpanded" class="ktrp-stack" data-testid="kt-rp-personas-body">
        <div v-if="!personas.length" class="ktrp-muted" data-testid="kt-rp-personas-empty">
          {{ t('userPersonasEmpty') }}
        </div>
        <div v-else class="ktrp-persona-list" data-testid="kt-rp-persona-list">
          <div
            v-for="persona in personas"
            :key="persona.id"
            class="ktrp-sub-card ktrp-persona-row"
            :data-testid="'kt-rp-persona-item-' + persona.id"
          >
            <div class="ktrp-row-between">
              <div class="ktrp-inline-actions">
                <strong>{{ persona.name }}</strong>
                <span
                  v-if="persona.isDefault"
                  class="ktrp-chip ktrp-chip--accent"
                  :data-testid="'kt-rp-persona-default-tag-' + persona.id"
                >
                  {{ t('userPersonaDefaultTag') }}
                </span>
              </div>
              <div class="ktrp-inline-actions">
                <ActionButton
                  size="sm"
                  variant="ghost"
                  :disabled="busy || savingPersona"
                  :data-testid="'kt-rp-persona-set-default-' + persona.id"
                  @click="toggleDefaultPersona(persona)"
                >
                  {{ persona.isDefault ? t('userPersonaClearDefaultBtn') : t('userPersonaSetDefaultBtn') }}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  :disabled="busy || savingPersona"
                  :data-testid="'kt-rp-persona-edit-' + persona.id"
                  @click="startEditPersona(persona)"
                >
                  {{ t('userPersonaEditBtn') }}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="danger"
                  :disabled="busy || savingPersona"
                  :data-testid="'kt-rp-persona-delete-' + persona.id"
                  @click="removePersona(persona)"
                >
                  {{ t('userPersonaDeleteBtn') }}
                </ActionButton>
              </div>
            </div>
            <p v-if="persona.description" class="ktrp-muted ktrp-pre">{{ persona.description }}</p>
          </div>
        </div>

        <div class="ktrp-sub-card ktrp-persona-editor" data-testid="kt-rp-persona-form">
          <div class="ktrp-row-between">
            <strong>{{ editingPersonaId ? t('userPersonaEditHeading') : t('userPersonaCreateHeading') }}</strong>
            <ActionButton
              v-if="editingPersonaId"
              size="sm"
              variant="ghost"
              :disabled="savingPersona"
              data-testid="kt-rp-persona-cancel-edit-btn"
              @click="resetPersonaDraft"
            >
              {{ t('editorCancelBtn') }}
            </ActionButton>
          </div>
          <div v-if="personaFormError" class="ktrp-banner ktrp-banner--error" role="alert">
            <span>{{ personaFormError }}</span>
          </div>
          <div class="ktrp-field-block">
            <label class="ktrp-label" for="ktrp-persona-name-input">{{ t('playerName') }}</label>
            <input
              id="ktrp-persona-name-input"
              v-model="personaDraftName"
              type="text"
              class="ktrp-input"
              maxlength="80"
              :placeholder="t('userPersonaNamePlaceholder')"
              data-testid="kt-rp-persona-name-input"
            />
          </div>
          <div class="ktrp-field-block">
            <label class="ktrp-label" for="ktrp-persona-desc-input">{{ t('playerDescription') }}</label>
            <textarea
              id="ktrp-persona-desc-input"
              v-model="personaDraftDescription"
              rows="2"
              class="ktrp-textarea"
              maxlength="4000"
              :placeholder="t('userPersonaDescPlaceholder')"
              data-testid="kt-rp-persona-desc-input"
            />
          </div>
          <div class="ktrp-row-between">
            <label class="ktrp-mvu-option">
              <input
                v-model="personaDraftIsDefault"
                type="checkbox"
                :disabled="busy || savingPersona"
                data-testid="kt-rp-persona-default-checkbox"
              />
              <span>{{ t('userPersonaSetAsDefaultLabel') }}</span>
            </label>
            <ActionButton
              size="sm"
              variant="primary"
              :disabled="busy || savingPersona || !personaDraftName.trim()"
              data-testid="kt-rp-persona-save-btn"
              @click="savePersona"
            >
              {{ editingPersonaId ? t('userPersonaUpdateBtn') : t('userPersonaCreateBtn') }}
            </ActionButton>
          </div>
        </div>
      </div>
    </div>
  `,
};
