import { computed, ref, watch } from "vue";
import { ActionButton } from "@kohakuterrarium/ui-sdk";

import { useRoleplayText } from "./strings.js";

const OBJECTIVE_STATUSES = ["active", "completed", "failed"];

export function nextObjectiveStatus(current) {
  const idx = OBJECTIVE_STATUSES.indexOf(current);
  return OBJECTIVE_STATUSES[(idx + 1) % OBJECTIVE_STATUSES.length];
}

export function normalizeObjectivesList(rawObjectives) {
  if (!Array.isArray(rawObjectives)) return [];
  return rawObjectives
    .filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id)
    .map((item) => ({
      id: item.id,
      title: typeof item.title === "string" ? item.title : "",
      status: OBJECTIVE_STATUSES.includes(item.status) ? item.status : "active",
      note: typeof item.note === "string" ? item.note : "",
    }));
}

/**
 * Reusable Author's Note (tail-injected transient director instruction) and
 * Session Objectives tracker for Tavern and Novel director dock panels.
 */
export const DirectorControls = {
  name: "RoleplayDirectorControls",
  components: { ActionButton },
  props: {
    runtimeActive: { type: Boolean, required: true },
    directorSlip: { type: Object, default: null },
    updateDirectorSlip: { type: Function, required: true },
    authorNote: { type: Object, default: null },
    objectives: { type: Array, default: () => [] },
    saveAuthorNote: { type: Function, required: true },
    upsertObjective: { type: Function, required: true },
    deleteObjective: { type: Function, required: true },
    disabled: { type: Boolean, default: false },
  },
  setup(props) {
    const t = useRoleplayText();

    const slipDraft = ref("");
    const slipBusy = ref(false);
    const slipError = ref("");
    const slipDisabled = computed(() => props.disabled || !props.runtimeActive || slipBusy.value);

    async function commitSlip(withdraw) {
      if (slipDisabled.value) return;
      const text = slipDraft.value.trim();
      if (withdraw ? !props.directorSlip : !text) return;
      slipBusy.value = true;
      slipError.value = "";
      try {
        await props.updateDirectorSlip(withdraw ? "" : text);
        if (!withdraw) slipDraft.value = "";
      } catch (err) {
        slipError.value = err?.message || String(err);
      } finally {
        slipBusy.value = false;
      }
    }

    const noteTextDraft = ref("");
    const noteOnceDraft = ref(false);
    const noteDirty = ref(false);
    const noteBusy = ref(false);
    const noteError = ref("");
    const noteSavedNotice = ref(false);

    const objBusy = ref(false);
    const objError = ref("");
    const newObjTitle = ref("");
    const newObjNote = ref("");
    const editingObjId = ref("");
    const editObjTitle = ref("");
    const editObjNote = ref("");
    const editObjStatus = ref("active");

    const normalizedNote = computed(() => ({
      text: typeof props.authorNote?.text === "string" ? props.authorNote.text : "",
      once: Boolean(props.authorNote?.once),
    }));

    const hasPendingOnceNote = computed(
      () => Boolean(normalizedNote.value.text.trim() && normalizedNote.value.once),
    );

    const hasActivePersistentNote = computed(
      () => Boolean(normalizedNote.value.text.trim() && !normalizedNote.value.once),
    );

    const objectiveList = computed(() => normalizeObjectivesList(props.objectives));

    watch(
      normalizedNote,
      (next) => {
        if (!noteDirty.value) {
          noteTextDraft.value = next.text;
          noteOnceDraft.value = next.once;
        }
      },
      { immediate: true },
    );

    function onNoteTextInput(ev) {
      noteTextDraft.value = ev.target.value;
      noteDirty.value = true;
      noteSavedNotice.value = false;
      noteError.value = "";
    }

    function onNoteOnceChange(ev) {
      noteOnceDraft.value = Boolean(ev.target.checked);
      noteDirty.value = true;
      noteSavedNotice.value = false;
      noteError.value = "";
    }

    async function commitAuthorNote() {
      if (props.disabled || noteBusy.value) return;
      noteBusy.value = true;
      noteError.value = "";
      noteSavedNotice.value = false;
      try {
        await props.saveAuthorNote({
          text: String(noteTextDraft.value || "").trim(),
          once: Boolean(noteOnceDraft.value),
        });
        noteDirty.value = false;
        noteSavedNotice.value = true;
      } catch (err) {
        noteError.value = err?.message || String(err);
      } finally {
        noteBusy.value = false;
      }
    }

    async function clearAuthorNote() {
      if (props.disabled || noteBusy.value) return;
      noteBusy.value = true;
      noteError.value = "";
      noteSavedNotice.value = false;
      try {
        await props.saveAuthorNote({ text: "", once: false });
        noteTextDraft.value = "";
        noteOnceDraft.value = false;
        noteDirty.value = false;
        noteSavedNotice.value = true;
      } catch (err) {
        noteError.value = err?.message || String(err);
      } finally {
        noteBusy.value = false;
      }
    }

    async function addObjective() {
      const title = String(newObjTitle.value || "").trim();
      if (!title || props.disabled || objBusy.value) return;
      objBusy.value = true;
      objError.value = "";
      try {
        await props.upsertObjective({
          title,
          status: "active",
          note: String(newObjNote.value || "").trim(),
        });
        newObjTitle.value = "";
        newObjNote.value = "";
      } catch (err) {
        objError.value = err?.message || String(err);
      } finally {
        objBusy.value = false;
      }
    }

    async function cycleObjectiveStatus(obj) {
      if (props.disabled || objBusy.value || !obj) return;
      objBusy.value = true;
      objError.value = "";
      try {
        await props.upsertObjective({
          id: obj.id,
          title: obj.title,
          status: nextObjectiveStatus(obj.status),
          note: obj.note,
        });
      } catch (err) {
        objError.value = err?.message || String(err);
      } finally {
        objBusy.value = false;
      }
    }

    function startEditObjective(obj) {
      if (props.disabled || objBusy.value || !obj) return;
      editingObjId.value = obj.id;
      editObjTitle.value = obj.title;
      editObjNote.value = obj.note;
      editObjStatus.value = obj.status;
      objError.value = "";
    }

    function cancelEditObjective() {
      editingObjId.value = "";
      objError.value = "";
    }

    async function saveEditedObjective() {
      const title = String(editObjTitle.value || "").trim();
      if (!editingObjId.value || !title || props.disabled || objBusy.value) return;
      objBusy.value = true;
      objError.value = "";
      try {
        await props.upsertObjective({
          id: editingObjId.value,
          title,
          status: editObjStatus.value,
          note: String(editObjNote.value || "").trim(),
        });
        editingObjId.value = "";
      } catch (err) {
        objError.value = err?.message || String(err);
      } finally {
        objBusy.value = false;
      }
    }

    async function removeObjective(id) {
      if (!id || props.disabled || objBusy.value) return;
      objBusy.value = true;
      objError.value = "";
      try {
        await props.deleteObjective({ id });
        if (editingObjId.value === id) editingObjId.value = "";
      } catch (err) {
        objError.value = err?.message || String(err);
      } finally {
        objBusy.value = false;
      }
    }

    function statusLabel(status) {
      if (status === "completed") return t("objectiveStatusCompleted");
      if (status === "failed") return t("objectiveStatusFailed");
      return t("objectiveStatusActive");
    }

    return {
      t,
      slipDraft,
      slipDisabled,
      slipError,
      commitSlip,
      noteTextDraft,
      noteOnceDraft,
      noteDirty,
      noteBusy,
      noteError,
      noteSavedNotice,
      hasPendingOnceNote,
      hasActivePersistentNote,
      objectiveList,
      objBusy,
      objError,
      newObjTitle,
      newObjNote,
      editingObjId,
      editObjTitle,
      editObjNote,
      editObjStatus,
      onNoteTextInput,
      onNoteOnceChange,
      commitAuthorNote,
      clearAuthorNote,
      addObjective,
      cycleObjectiveStatus,
      startEditObjective,
      cancelEditObjective,
      saveEditedObjective,
      removeObjective,
      statusLabel,
    };
  },
  template: `
    <section class="ktrp-card-box ktrp-director-panel" data-testid="kt-rp-director-controls">
      <div class="ktrp-director-block" data-testid="kt-rp-director-slip">
        <details>
          <summary class="ktrp-box-head">{{ t('directorSlipTitle') }}</summary>
          <div class="ktrp-director-block">
            <p class="ktrp-muted ktrp-director-hint">{{ t('directorSlipHint') }}</p>
            <textarea
              v-model="slipDraft"
              rows="2"
              class="ktrp-textarea ktrp-director-textarea"
              :aria-label="t('directorSlipTitle')"
              :disabled="slipDisabled"
              data-testid="kt-rp-director-slip-input"
              @input="slipError = ''"
            />
            <ActionButton
              size="sm"
              variant="primary"
              :disabled="slipDisabled || !slipDraft.trim()"
              data-testid="kt-rp-director-slip-save"
              @click="commitSlip(false)"
            >{{ directorSlip ? t('directorSlipReplace') : t('directorSlipSave') }}</ActionButton>
          </div>
        </details>
        <div v-if="directorSlip" class="ktrp-row-between" data-testid="kt-rp-director-slip-pending">
          <span class="ktrp-slip-summary" role="status" :title="directorSlip.text">
            {{ t('directorSlipPending', { text: directorSlip.text }) }}
          </span>
          <ActionButton
            size="sm"
            variant="ghost"
            :disabled="slipDisabled"
            data-testid="kt-rp-director-slip-withdraw"
            @click="commitSlip(true)"
          >{{ t('directorSlipWithdraw') }}</ActionButton>
        </div>
        <p v-if="!runtimeActive" class="ktrp-muted ktrp-director-hint">{{ t('dormantActionBlocked') }}</p>
        <p v-else-if="slipError" class="ktrp-error-inline" role="alert">{{ slipError }}</p>
      </div>

      <!-- Author's Note (tail-injected transient director note) -->
      <div class="ktrp-director-block" data-testid="kt-rp-author-note-section">
        <div class="ktrp-row-between">
          <strong class="ktrp-box-head">{{ t('authorNoteTitle') }}</strong>
          <span
            v-if="hasPendingOnceNote"
            class="ktrp-chip ktrp-chip--accent"
            data-testid="kt-rp-author-note-pending-once"
          >
            {{ t('authorNotePendingOnceBadge') }}
          </span>
          <span
            v-else-if="hasActivePersistentNote"
            class="ktrp-chip"
            data-testid="kt-rp-author-note-active"
          >
            {{ t('authorNoteActiveBadge') }}
          </span>
        </div>

        <p class="ktrp-muted ktrp-director-hint">{{ t('authorNoteTailHint') }}</p>

        <textarea
          :value="noteTextDraft"
          class="ktrp-textarea ktrp-director-textarea"
          rows="2"
          :placeholder="t('authorNotePlaceholder')"
          :disabled="disabled || noteBusy"
          data-testid="kt-rp-author-note-input"
          @input="onNoteTextInput"
        />

        <div class="ktrp-row-between ktrp-director-actions">
          <label class="ktrp-mvu-option ktrp-director-once-label">
            <input
              type="checkbox"
              :checked="noteOnceDraft"
              :disabled="disabled || noteBusy"
              data-testid="kt-rp-author-note-once-checkbox"
              @change="onNoteOnceChange"
            />
            <span>{{ t('authorNoteOnceLabel') }}</span>
          </label>
          <div class="ktrp-inline-actions">
            <ActionButton
              v-if="noteTextDraft || hasPendingOnceNote || hasActivePersistentNote"
              size="sm"
              variant="ghost"
              :disabled="disabled || noteBusy"
              data-testid="kt-rp-author-note-clear-btn"
              @click="clearAuthorNote"
            >
              {{ t('authorNoteClearBtn') }}
            </ActionButton>
            <ActionButton
              size="sm"
              variant="primary"
              :disabled="disabled || noteBusy || !noteDirty"
              data-testid="kt-rp-author-note-save-btn"
              @click="commitAuthorNote"
            >
              {{ t('authorNoteSaveBtn') }}
            </ActionButton>
          </div>
        </div>

        <p v-if="noteError" class="ktrp-error-inline" role="alert" data-testid="kt-rp-author-note-error">
          {{ noteError }}
        </p>
        <p v-else-if="noteSavedNotice" class="ktrp-muted" role="status" data-testid="kt-rp-author-note-saved">
          {{ t('authorNoteSavedToast') }}
        </p>
      </div>

      <!-- Session Objectives -->
      <div class="ktrp-director-block ktrp-objectives-block" data-testid="kt-rp-objectives-section">
        <div class="ktrp-row-between">
          <strong class="ktrp-box-head">{{ t('objectivesTitle') }}</strong>
          <span class="ktrp-chip">{{ objectiveList.length }}</span>
        </div>

        <p v-if="objError" class="ktrp-error-inline" role="alert" data-testid="kt-rp-objectives-error">
          {{ objError }}
        </p>

        <div v-if="objectiveList.length" class="ktrp-objectives-list" data-testid="kt-rp-objectives-list">
          <div
            v-for="obj in objectiveList"
            :key="obj.id"
            class="ktrp-objective-row"
            :class="'is-' + obj.status"
            :data-objective-status="obj.status"
            :data-testid="'kt-rp-objective-' + obj.id"
          >
            <template v-if="editingObjId === obj.id">
              <div class="ktrp-objective-edit-form">
                <input
                  v-model="editObjTitle"
                  type="text"
                  class="ktrp-input"
                  :placeholder="t('objectiveTitlePlaceholder')"
                  :disabled="disabled || objBusy"
                  @keyup.enter="saveEditedObjective"
                />
                <input
                  v-model="editObjNote"
                  type="text"
                  class="ktrp-input"
                  :placeholder="t('objectiveNotePlaceholder')"
                  :disabled="disabled || objBusy"
                  @keyup.enter="saveEditedObjective"
                />
                <div class="ktrp-row-between">
                  <select
                    v-model="editObjStatus"
                    class="ktrp-select ktrp-objective-status-select"
                    :disabled="disabled || objBusy"
                  >
                    <option value="active">{{ t('objectiveStatusActive') }}</option>
                    <option value="completed">{{ t('objectiveStatusCompleted') }}</option>
                    <option value="failed">{{ t('objectiveStatusFailed') }}</option>
                  </select>
                  <div class="ktrp-inline-actions">
                    <ActionButton size="sm" variant="primary" :disabled="disabled || objBusy" @click="saveEditedObjective">
                      {{ t('mvuEditApplyBtn') }}
                    </ActionButton>
                    <ActionButton size="sm" variant="ghost" :disabled="disabled || objBusy" @click="cancelEditObjective">
                      {{ t('editorCancelBtn') }}
                    </ActionButton>
                  </div>
                </div>
              </div>
            </template>

            <template v-else>
              <div class="ktrp-objective-main">
                <button
                  type="button"
                  class="ktrp-objective-status-pill"
                  :class="'is-' + obj.status"
                  :disabled="disabled || objBusy"
                  :title="t('objectiveCycleStatusHint')"
                  :data-testid="'kt-rp-objective-status-' + obj.id"
                  @click="cycleObjectiveStatus(obj)"
                >
                  {{ statusLabel(obj.status) }}
                </button>
                <div class="ktrp-objective-text">
                  <span class="ktrp-objective-title">{{ obj.title }}</span>
                  <span v-if="obj.note" class="ktrp-objective-note">{{ obj.note }}</span>
                </div>
              </div>
              <div class="ktrp-inline-actions">
                <button
                  type="button"
                  class="ktrp-mvu-icon-btn"
                  :disabled="disabled || objBusy"
                  :data-testid="'kt-rp-objective-edit-' + obj.id"
                  @click="startEditObjective(obj)"
                >
                  {{ t('mvuEditBtn') }}
                </button>
                <button
                  type="button"
                  class="ktrp-mvu-icon-btn is-danger"
                  :disabled="disabled || objBusy"
                  :data-testid="'kt-rp-objective-delete-' + obj.id"
                  @click="removeObjective(obj.id)"
                >
                  {{ t('editorRemoveItem') }}
                </button>
              </div>
            </template>
          </div>
        </div>
        <p v-else class="ktrp-muted" data-testid="kt-rp-objectives-empty">
          {{ t('objectivesEmpty') }}
        </p>

        <div class="ktrp-objective-add-row" data-testid="kt-rp-objective-add-form">
          <input
            v-model="newObjTitle"
            type="text"
            class="ktrp-input ktrp-mvu-input-grow"
            :placeholder="t('objectiveTitlePlaceholder')"
            :disabled="disabled || objBusy"
            data-testid="kt-rp-objective-new-title"
            @keyup.enter="addObjective"
          />
          <input
            v-model="newObjNote"
            type="text"
            class="ktrp-input ktrp-mvu-input-sm"
            :placeholder="t('objectiveNotePlaceholder')"
            :disabled="disabled || objBusy"
            data-testid="kt-rp-objective-new-note"
            @keyup.enter="addObjective"
          />
          <ActionButton
            size="sm"
            variant="primary"
            :disabled="disabled || objBusy || !newObjTitle.trim()"
            data-testid="kt-rp-objective-add-btn"
            @click="addObjective"
          >
            + {{ t('editorAddBtn') }}
          </ActionButton>
        </div>
      </div>
    </section>
  `,
};
