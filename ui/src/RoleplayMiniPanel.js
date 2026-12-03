import { computed, onUnmounted, ref, shallowRef, watch } from "vue";
import {
  ActionButton,
  notify,
  useCreature,
  useOwner,
  useSession,
} from "@kohakuterrarium/ui-sdk";

import { CardWebPanel } from "./CardWebPanel.js";
import { CharacterSheetView } from "./CharacterSheetView.js";
import { normalizeObjectivesList } from "./DirectorControls.js";
import { MvuStatusBar, isPlainObject } from "./MvuStatusBar.js";
import { NovelReaderModalHost } from "./NovelReaderModalHost.js";
import { PresetControls } from "./PresetControls.js";
import {
  extractExplicitPresetRevision,
  findPrivilegedRootCreature,
  isRoleplayRuntimeActive,
  normalizeActorMemory,
  normalizeSheet,
  normalizeStateFields,
  preserveFresherPresetSlice,
  projectNovelView,
  resolveSessionPresetRevision,
  shouldApplyPresetStateReply,
} from "./helpers.js";
import { usePlayWindow } from "./playWindow.js";
import { allocateOverlayHostId, openNovelReaderModal } from "./readerState.js";
import { useRoleplayText } from "./strings.js";

const MAX_FALLBACK_SUMMARY_ITEMS = 8;

function clampMeter(item) {
  const min = Number.isFinite(Number(item?.min)) ? Number(item.min) : 0;
  const max = Number.isFinite(Number(item?.max)) ? Number(item.max) : 100;
  const val = Number.isFinite(Number(item?.value)) ? Number(item.value) : min;
  return {
    min,
    max,
    value: Math.min(max, Math.max(min, val)),
  };
}

function formatCompactValue(item, t) {
  if (!item || typeof item !== "object") return "";
  const type = item.type;
  if (type === "meter") {
    const { max, value } = clampMeter(item);
    return `${item.value ?? value}/${max}`;
  }
  if (type === "inventory") {
    const list = Array.isArray(item.items) ? item.items : [];
    if (!list.length) return t("nativeInventoryEmpty");
    const preview = list
      .slice(0, 2)
      .map((entry) =>
        t("nativeInventoryItem", {
          label: entry?.label || "",
          quantity: entry?.quantity ?? 1,
        }),
      )
      .join(", ");
    return list.length > 2 ? `${preview} +${list.length - 2}` : preview;
  }
  if (type === "quest") {
    const done = Boolean(item.completed);
    const status = typeof item.status === "string" ? item.status.trim() : "";
    const badge = t(done ? "nativeCompleted" : "nativeNotCompleted");
    return status ? `${status} (${badge})` : badge;
  }
  if (type === "list") {
    const arr = Array.isArray(item.value) ? item.value.map((v) => String(v ?? "")) : [];
    if (!arr.length) return t("stateFieldEmpty");
    const joined = arr.slice(0, 3).join(", ");
    return arr.length > 3 ? `${joined} +${arr.length - 3}` : joined;
  }
  if (type === "number") {
    const hasMin = typeof item.min === "number" && Number.isFinite(item.min);
    const hasMax = typeof item.max === "number" && Number.isFinite(item.max);
    if (hasMin && hasMax) return `${item.value}/${item.max}`;
    return String(item.value ?? "");
  }
  if (type === "mvu") {
    const val = item.value;
    if (val !== null && typeof val === "object") {
      try {
        const raw = JSON.stringify(val);
        return raw.length > 48 ? `${raw.slice(0, 45)}…` : raw;
      } catch {
        return String(val);
      }
    }
    return String(val ?? "");
  }
  const str = String(item.value ?? "").trim();
  if (!str) return t("stateFieldEmpty");
  return str.length > 48 ? `${str.slice(0, 45)}…` : str;
}

function formatFullValue(item, t) {
  if (!item || typeof item !== "object") return "";
  const type = item.type;
  if (type === "meter") {
    const { min, max, value } = clampMeter(item);
    return `${item.value ?? value}/${max} (${min}..${max})`;
  }
  if (type === "inventory") {
    const list = Array.isArray(item.items) ? item.items : [];
    if (!list.length) return t("nativeInventoryEmpty");
    return list
      .map((entry) =>
        t("nativeInventoryItem", {
          label: entry?.label || "",
          quantity: entry?.quantity ?? 1,
        }),
      )
      .join("\n");
  }
  if (type === "quest") {
    const done = Boolean(item.completed);
    const status = typeof item.status === "string" ? item.status.trim() : "";
    const badge = t(done ? "nativeCompleted" : "nativeNotCompleted");
    const head = status ? `${status} (${badge})` : badge;
    const objectives = Array.isArray(item.objectives)
      ? item.objectives.filter((obj) => obj && typeof obj === "object" && obj.label)
      : [];
    if (!objectives.length) return head;
    const objLines = objectives.map((obj) => {
      const objBadge = t(obj.done ? "nativeCompleted" : "nativeNotCompleted");
      return `${obj.label} (${objBadge})`;
    });
    return [head, ...objLines].join("\n");
  }
  if (type === "list") {
    const arr = Array.isArray(item.value) ? item.value.map((v) => String(v ?? "")) : [];
    if (!arr.length) return t("stateFieldEmpty");
    return arr.join("\n");
  }
  if (type === "number") {
    const hasMin = typeof item.min === "number" && Number.isFinite(item.min);
    const hasMax = typeof item.max === "number" && Number.isFinite(item.max);
    if (hasMin && hasMax) return `${item.value}/${item.max} (${item.min}..${item.max})`;
    if (hasMin) return `${item.value} (>= ${item.min})`;
    if (hasMax) return `${item.value} (<= ${item.max})`;
    return String(item.value ?? "");
  }
  if (type === "mvu") {
    const val = item.value;
    if (val !== null && typeof val === "object") {
      try {
        return JSON.stringify(val, null, 2);
      } catch {
        return String(val);
      }
    }
    return String(val ?? "");
  }
  const str = String(item.value ?? "");
  if (!str.trim()) return t("stateFieldEmpty");
  return str;
}

function projectSummaryRow(item, t) {
  const hasMeter =
    item.type === "meter" ||
    (item.type === "number" &&
      typeof item.min === "number" &&
      typeof item.max === "number" &&
      item.max > item.min);
  let meterPercent = 0;
  let meterMin = 0;
  let meterMax = 100;
  let meterValue = 0;
  if (hasMeter) {
    const clamped = clampMeter(item);
    meterMin = clamped.min;
    meterMax = clamped.max;
    meterValue = clamped.value;
    meterPercent =
      meterMax > meterMin
        ? Math.round(((meterValue - meterMin) / (meterMax - meterMin)) * 100)
        : 0;
  }
  return {
    id: item.id,
    label: item.label,
    type: String(item.type || "text"),
    displayValue: formatCompactValue(item, t),
    hasMeter,
    meterPercent,
    meterMin,
    meterMax,
    meterValue,
  };
}

function isFiniteNumericValue(val) {
  return typeof val === "number" && Number.isFinite(val);
}

function buildPublicFallbackItems(view, maxCount, includeMvu) {
  const rawPanels = Array.isArray(view?.nativePanels) ? view.nativePanels : [];
  const rawFields = normalizeStateFields(view?.stateFields);
  const rawMvuValues =
    includeMvu && Array.isArray(view?.mvu?.values) ? view.mvu.values : [];

  const buckets = [[], [], [], []];

  for (const panel of rawPanels) {
    if (
      panel &&
      typeof panel === "object" &&
      typeof panel.id === "string" &&
      panel.id &&
      typeof panel.label === "string" &&
      panel.label &&
      (panel.type === "meter" || panel.type === "inventory" || panel.type === "quest")
    ) {
      buckets[0].push({ ...panel, id: `panel:${panel.id}` });
    }
  }

  for (const field of rawFields) {
    if (field && typeof field.key === "string" && field.key && typeof field.label === "string" && field.label) {
      const bucketIdx = field.type === "number" ? 1 : 2;
      buckets[bucketIdx].push({ ...field, id: `field:${field.key}` });
    }
  }

  for (const entry of rawMvuValues) {
    if (
      entry &&
      typeof entry === "object" &&
      typeof entry.id === "string" &&
      entry.id &&
      typeof entry.label === "string" &&
      entry.label
    ) {
      const candidate = {
        id: `mvu:${entry.id}`,
        label: entry.label,
        type: "mvu",
        value: entry.value,
      };
      if (isFiniteNumericValue(entry.value) || typeof entry.value === "boolean") {
        buckets[1].push(candidate);
      } else if (typeof entry.value === "string") {
        const trimmed = entry.value.trim();
        if (trimmed.length <= 48 && !trimmed.includes("\n")) {
          buckets[2].push(candidate);
        } else {
          buckets[3].push(candidate);
        }
      } else {
        buckets[3].push(candidate);
      }
    }
  }

  const ordered = [...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3]];
  return ordered.slice(0, maxCount);
}

/**
 * Compact floating gameplay panel (`ext:kohaku-roleplay/gameplay`).
 * Shows public summary metrics (respecting user pins or safely falling back to public projections)
 * and quick gameplay actions without embedding settings, worldbooks, or large author web iframes.
 */
export const RoleplayMiniPanel = {
  name: "RoleplayMiniPanel",
  components: {
    ActionButton,
    CardWebPanel,
    CharacterSheetView,
    MvuStatusBar,
    NovelReaderModalHost,
    PresetControls,
  },
  setup() {
    const owner = useOwner();
    const session = useSession();
    const creature = useCreature();
    const t = useRoleplayText();
    const overlayHostId = allocateOverlayHostId();

    const rootEl = ref(null);
    const {
      isPhone: playWindowIsPhone,
      isExpanded: playWindowExpanded,
      toggleWindowExpand,
      startMove: startPlayWindowMove,
      startResize: startPlayWindowResize,
    } = usePlayWindow(rootEl);

    const summaryExpanded = ref(false);
    const presetDrawerOpen = ref(false);

    const scriptBusy = ref(false);
    const scriptError = ref("");
    const scriptSuccessNotice = ref("");
    let scriptMutationSeq = 0;

    const choiceSending = ref(false);
    const choiceError = ref("");
    let choiceMutationSeq = 0;

    const resumingScene = ref(false);
    const resumeError = ref("");
    let resumeMutationSeq = 0;

    const selectedNovelActorId = ref("");
    const showPrivateSheet = ref(false);
    const novelActionBusy = ref(false);
    const novelActionError = ref("");
    const storyChoicesBusy = ref(false);
    let novelActionSeq = 0;
    let storyChoicesSeq = 0;

    // Quick Dice Roller & Active Objectives preview state (Tavern + Novel director)
    const diceExpanded = ref(false);
    const diceExpression = ref("1d20");
    const diceMode = ref("normal");
    const diceDcInput = ref("");
    const diceReason = ref("");
    const diceBusy = ref(false);
    const diceError = ref("");
    const diceNotice = ref("");
    let diceReqSeq = 0;
    let diceMutationSeq = 0;

    const miniObjectiveBusy = ref(false);
    let miniObjectiveSeq = 0;

    let unmounted = false;
    let focusEpoch = 0;
    let stateFetchSeq = 0;
    let stateMutationSeq = 0;
    let confirmedStateSeq = 0;
    let livePushSeq = 0;
    let liveOrMutSeq = 0;
    let latestLiveOrMutState = null;
    let reconcilingOwnerState = false;
    let guardedRefreshDepth = 0;
    let overflowRefreshQueued = false;

    const focusScopeKey = computed(() =>
      JSON.stringify([session.value?.id || "", creature.value?.id || creature.value?.name || ""]),
    );
    const authoritativeState = shallowRef(owner.state.value || null);
    const state = computed(() => authoritativeState.value || {});
    const sessionPresetRevision = computed(() => resolveSessionPresetRevision(state.value));

    function commitOwnerState(candidate, allowInactiveReset) {
      if (!candidate || typeof candidate !== "object") return false;
      if (
        !shouldApplyPresetStateReply(
          authoritativeState.value,
          candidate,
          allowInactiveReset === true,
        )
      ) {
        return false;
      }
      const merged = preserveFresherPresetSlice(
        authoritativeState.value,
        candidate,
        allowInactiveReset === true,
      );
      confirmedStateSeq += 1;
      stateFetchSeq += 1;
      authoritativeState.value = merged;
      if (owner.state.value !== merged) {
        reconcilingOwnerState = true;
        try {
          owner.state.value = merged;
        } finally {
          reconcilingOwnerState = false;
        }
      }
      return true;
    }

    function commitLiveOrMutationState(candidate, allowInactiveReset) {
      if (commitOwnerState(candidate, allowInactiveReset)) {
        liveOrMutSeq += 1;
        latestLiveOrMutState = authoritativeState.value;
        return true;
      }
      return false;
    }

    function commitMutationStateReply(candidate, allowInactiveReset, pushSnap) {
      if (unmounted || livePushSeq !== pushSnap) return false;
      return commitLiveOrMutationState(candidate, allowInactiveReset);
    }

    function scheduleGuardedRecoveryRefresh() {
      if (overflowRefreshQueued || guardedRefreshDepth > 0 || unmounted) return;
      const pushSnap = livePushSeq;
      const epochSnap = focusEpoch;
      overflowRefreshQueued = true;
      queueMicrotask(() => {
        overflowRefreshQueued = false;
        if (
          unmounted ||
          guardedRefreshDepth > 0 ||
          livePushSeq !== pushSnap ||
          epochSnap !== focusEpoch
        ) {
          return;
        }
        void refreshSessionState();
      });
    }

    if (typeof owner.on === "function") {
      owner.on("state", (liveState) => {
        if (!unmounted) {
          livePushSeq += 1;
          commitLiveOrMutationState(liveState, true);
        }
      });
    }

    watch(
      () => owner.state.value,
      (nextVal) => {
        if (reconcilingOwnerState || unmounted) return;
        if (!nextVal || typeof nextVal !== "object") {
          if (livePushSeq > 0 && authoritativeState.value && owner.status.value === "ready") {
            if (owner.state.value !== authoritativeState.value) {
              reconcilingOwnerState = true;
              try {
                owner.state.value = authoritativeState.value;
              } finally {
                reconcilingOwnerState = false;
              }
            }
            return;
          }
          authoritativeState.value = null;
          confirmedStateSeq += 1;
          stateFetchSeq += 1;
          return;
        }
        // Discard unguarded SDK auto-refresh (initial mount / overflow) writes when this
        // scope has already received a WS state push. When the discarded snapshot diverges in
        // runtimeActive / active / mode / presetRevision, schedule a guarded refreshSessionState()
        // so missed WS wakeups via overflow recover without letting stale GETs flicker state.
        if (livePushSeq > 0 && authoritativeState.value) {
          const cur = authoritativeState.value;
          const curRev = extractExplicitPresetRevision(cur);
          const nextRev = extractExplicitPresetRevision(nextVal);
          const runtimeConflicts =
            isRoleplayRuntimeActive(nextVal) !== isRoleplayRuntimeActive(cur);
          const activeConflicts = Boolean(nextVal.active) !== Boolean(cur.active);
          const modeConflicts = nextVal.mode !== cur.mode;
          const revConflicts = (curRev ?? null) !== (nextRev ?? null);
          const isSameModeStaleOrEqualRev =
            !modeConflicts &&
            (curRev === null || nextRev === null || nextRev <= curRev);
          if (runtimeConflicts || isSameModeStaleOrEqualRev || activeConflicts || modeConflicts) {
            if (owner.state.value !== cur) {
              reconcilingOwnerState = true;
              try {
                owner.state.value = cur;
              } finally {
                reconcilingOwnerState = false;
              }
            }
            if (
              (runtimeConflicts || activeConflicts || modeConflicts || revConflicts) &&
              guardedRefreshDepth === 0
            ) {
              scheduleGuardedRecoveryRefresh();
            }
            return;
          }
        }
        commitOwnerState(nextVal, false);
      },
      { flush: "sync" },
    );
    const mode = computed(() => {
      if (
        state.value.mode === "tavern" ||
        state.value.mode === "novel" ||
        state.value.mode === "npc"
      ) {
        return state.value.mode;
      }
      return "persona";
    });
    const active = computed(() => Boolean(state.value.active));
    const runtimeActive = computed(() => isRoleplayRuntimeActive(state.value));
    const isActiveTavern = computed(
      () => owner.status.value === "ready" && mode.value === "tavern" && active.value,
    );
    const novelView = computed(() => projectNovelView(state.value));
    const isActiveNovel = computed(
      () => owner.status.value === "ready" && mode.value === "novel" && novelView.value.active,
    );
    const isActiveNpc = computed(
      () => owner.status.value === "ready" && mode.value === "npc" && active.value,
    );
    const enableStoryChoices = computed(() => state.value?.enableStoryChoices !== false);
    const novelActorTabs = computed(() => {
      if (!isActiveNovel.value) return [];
      const tabs = [];
      if (novelView.value.playerMode === "protagonist" && novelView.value.player) {
        tabs.push({
          id: novelView.value.player.actor,
          label: novelView.value.player.name || t("sheetProtagonistTab"),
          isPlayer: true,
          data: {
            ...novelView.value.player,
            ephemeral: false,
            cardId: "",
            hasPortrait: false,
            portraitKey: "",
            customPortraitUrl: "",
            visibleStatus: {},
            stateFields: [],
            privateSheet: normalizeSheet(null),
            memory: normalizeActorMemory(null),
          },
        });
      }
      for (const actor of novelView.value.cast) {
        tabs.push({
          id: actor.actor,
          label: actor.name,
          isPlayer: false,
          data: actor,
        });
      }
      return tabs;
    });
    const selectedNovelTab = computed(
      () =>
        novelActorTabs.value.find((tab) => tab.id === selectedNovelActorId.value) ||
        novelActorTabs.value[0] ||
        null,
    );
    const npcActorModel = computed(() => {
      if (!isActiveNpc.value) return null;
      const s = state.value;
      return {
        actor: typeof s.actor === "string" ? s.actor : "",
        name: typeof s.name === "string" ? s.name : "",
        cardId: typeof s.cardId === "string" ? s.cardId : "",
        ephemeral: false,
        hasPortrait: Boolean(s.hasPortrait || s.customPortraitUrl),
        portraitKey: typeof s.portraitKey === "string" ? s.portraitKey : "",
        customPortraitUrl: typeof s.customPortraitUrl === "string" ? s.customPortraitUrl : "",
        visibleStatus: {},
        stateFields: [],
        sheet: normalizeSheet(s.sheet),
        privateSheet: normalizeSheet(null),
        memory: normalizeActorMemory(s.memory),
      };
    });
    const headerTitle = computed(() => {
      if (isActiveTavern.value) return String(state.value.name || "");
      if (isActiveNovel.value) return novelView.value.title || t("modeNovel");
      if (isActiveNpc.value) return npcActorModel.value?.name || t("npcModeTitle");
      return "";
    });
    const tavernScopeKey = computed(() =>
      JSON.stringify([session.value?.id || "", creature.value?.name || "", state.value.cardId || ""]),
    );
    const mvuPublicSignature = computed(() => {
      const selected = state.value.mvu?.selected;
      if (!Array.isArray(selected)) return "[]";
      const ids = selected
        .filter((id) => typeof id === "string" && id)
        .slice()
        .sort();
      return JSON.stringify(ids);
    });

    const hasPublicMvuStatus = computed(() => {
      if (!isActiveTavern.value || !state.value.mvu) return false;
      const pubTree = state.value.mvu.publicTree;
      if (isPlainObject(pubTree) && Object.keys(pubTree).length > 0) return true;
      return Array.isArray(state.value.mvu.values) && state.value.mvu.values.length > 0;
    });

    const activeObjectivesPreview = computed(() => {
      if (!isActiveTavern.value && !isActiveNovel.value) return [];
      return normalizeObjectivesList(state.value.objectives)
        .filter((obj) => obj.status === "active")
        .slice(0, 3);
    });

    const hasPendingAuthorNote = computed(() => {
      if (!isActiveTavern.value && !isActiveNovel.value) return false;
      const note = state.value.authorNote;
      return Boolean(note && typeof note.text === "string" && note.text.trim());
    });

    const authorNoteIsOnce = computed(() => Boolean(state.value.authorNote?.once));

    const recentDiceList = computed(() => {
      if (!isActiveTavern.value && !isActiveNovel.value) return [];
      const list = Array.isArray(state.value.recentDice) ? state.value.recentDice : [];
      return list.slice(0, 8);
    });

    const summaryMode = computed(() => {
      if (!isActiveTavern.value) return "none";
      const pinnedItems = state.value.headerSummary?.items;
      if (Array.isArray(pinnedItems) && pinnedItems.length > 0) return "pinned";
      return "fallback";
    });

    const rawSummaryItems = computed(() => {
      if (!isActiveTavern.value) return [];
      const pinnedItems = state.value.headerSummary?.items;
      const maxPins =
        Number.isInteger(state.value.headerSummary?.maxPins) &&
        state.value.headerSummary.maxPins > 0
          ? state.value.headerSummary.maxPins
          : MAX_FALLBACK_SUMMARY_ITEMS;
      return Array.isArray(pinnedItems) && pinnedItems.length > 0
        ? pinnedItems.filter(
            (item) =>
              item &&
              typeof item === "object" &&
              typeof item.id === "string" &&
              item.id &&
              typeof item.label === "string" &&
              item.label,
          )
        : buildPublicFallbackItems(state.value, maxPins, !hasPublicMvuStatus.value);
    });

    const summaryItems = computed(() =>
      rawSummaryItems.value.map((item) => projectSummaryRow(item, t)),
    );

    const expandedSummaryItems = computed(() => {
      if (!summaryExpanded.value) return [];
      return rawSummaryItems.value.map((raw, idx) => ({
        ...summaryItems.value[idx],
        fullValue: formatFullValue(raw, t),
      }));
    });

    const runnableScriptButtonGroups = computed(() => {
      if (!isActiveTavern.value) return [];
      const raw = state.value.cardScripts;
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || !raw.enabled) return [];
      const entries = Array.isArray(raw.entries) ? raw.entries : [];
      return entries
        .filter(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            typeof entry.id === "string" &&
            entry.id &&
            Boolean(entry.enabled) &&
            !(typeof entry.issue === "string" && entry.issue) &&
            Array.isArray(entry.buttons) &&
            entry.buttons.length > 0,
        )
        .map((entry) => ({
          id: entry.id,
          name: typeof entry.name === "string" ? entry.name : entry.id,
          buttons: entry.buttons.filter((b) => typeof b === "string" && b),
        }))
        .filter((grp) => grp.buttons.length > 0);
    });

    const nativeChoicePanels = computed(() => {
      if (!isActiveTavern.value) return [];
      const panels = Array.isArray(state.value.nativePanels) ? state.value.nativePanels : [];
      return panels.filter(
        (panel) =>
          panel &&
          typeof panel === "object" &&
          panel.type === "choices" &&
          typeof panel.id === "string" &&
          panel.id &&
          Array.isArray(panel.options) &&
          panel.options.length > 0,
      );
    });

    function clearActionFeedback() {
      scriptMutationSeq += 1;
      choiceMutationSeq += 1;
      resumeMutationSeq += 1;
      novelActionSeq += 1;
      storyChoicesSeq += 1;
      diceMutationSeq += 1;
      miniObjectiveSeq += 1;
      scriptBusy.value = false;
      scriptError.value = "";
      scriptSuccessNotice.value = "";
      choiceSending.value = false;
      choiceError.value = "";
      resumingScene.value = false;
      resumeError.value = "";
      novelActionBusy.value = false;
      novelActionError.value = "";
      storyChoicesBusy.value = false;
      diceBusy.value = false;
      diceError.value = "";
      diceNotice.value = "";
      miniObjectiveBusy.value = false;
    }

    watch(
      novelActorTabs,
      (list) => {
        if (!list.length) {
          selectedNovelActorId.value = "";
          return;
        }
        if (!list.some((tab) => tab.id === selectedNovelActorId.value)) {
          selectedNovelActorId.value = list[0].id;
        }
      },
      { immediate: true },
    );

    // Clear stale owner state immediately when focus (session/creature) changes
    // so previous creature's writable actions cannot be invoked while host refresh is in flight.
    watch(
      focusScopeKey,
      () => {
        focusEpoch += 1;
        stateFetchSeq += 1;
        stateMutationSeq += 1;
        confirmedStateSeq += 1;
        livePushSeq = 0;
        overflowRefreshQueued = false;
        liveOrMutSeq += 1;
        latestLiveOrMutState = null;
        authoritativeState.value = null;
        reconcilingOwnerState = true;
        try {
          owner.state.value = null;
        } finally {
          reconcilingOwnerState = false;
        }
        summaryExpanded.value = false;
        presetDrawerOpen.value = false;
        showPrivateSheet.value = false;
        selectedNovelActorId.value = "";
        clearActionFeedback();
      },
      { flush: "sync" },
    );

    watch(tavernScopeKey, () => {
      summaryExpanded.value = false;
      presetDrawerOpen.value = false;
      clearActionFeedback();
    });

    onUnmounted(() => {
      unmounted = true;
      focusEpoch += 1;
      livePushSeq += 1;
      overflowRefreshQueued = false;
      summaryExpanded.value = false;
      presetDrawerOpen.value = false;
      clearActionFeedback();
    });

    async function invokeCardScriptButton(scriptId, buttonName) {
      if (unmounted || scriptBusy.value || !runtimeActive.value || !scriptId || !buttonName) return;
      const epochSnap = focusEpoch;
      const focusSnap = focusScopeKey.value;
      const scopeSnap = tavernScopeKey.value;
      const seq = ++scriptMutationSeq;
      const pushSnap = livePushSeq;
      scriptBusy.value = true;
      scriptError.value = "";
      scriptSuccessNotice.value = "";
      try {
        const nextView = await owner.call("invoke_script_button", {
          scriptId,
          button: buttonName,
        });
        if (
          unmounted ||
          epochSnap !== focusEpoch ||
          focusScopeKey.value !== focusSnap ||
          seq !== scriptMutationSeq ||
          tavernScopeKey.value !== scopeSnap
        ) {
          return;
        }
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
        }
        scriptSuccessNotice.value = t("cardScriptsButtonInvokedToast", { button: buttonName });
      } catch (err) {
        if (
          !unmounted &&
          epochSnap === focusEpoch &&
          focusScopeKey.value === focusSnap &&
          seq === scriptMutationSeq &&
          tavernScopeKey.value === scopeSnap
        ) {
          scriptError.value = err?.message || String(err);
          scriptSuccessNotice.value = "";
        }
      } finally {
        if (!unmounted && seq === scriptMutationSeq) {
          scriptBusy.value = false;
        }
      }
    }

    async function chooseNativeOption(panelId, index) {
      if (unmounted || choiceSending.value || !runtimeActive.value || !panelId) return;
      const epochSnap = focusEpoch;
      const focusSnap = focusScopeKey.value;
      const scopeSnap = tavernScopeKey.value;
      const seq = ++choiceMutationSeq;
      choiceSending.value = true;
      choiceError.value = "";
      try {
        await owner.call("choose_panel_option", { panelId, index });
      } catch (err) {
        if (
          !unmounted &&
          epochSnap === focusEpoch &&
          focusScopeKey.value === focusSnap &&
          seq === choiceMutationSeq &&
          tavernScopeKey.value === scopeSnap
        ) {
          choiceError.value = err?.message || t("nativeChoiceError");
        }
      } finally {
        if (!unmounted && seq === choiceMutationSeq) {
          choiceSending.value = false;
        }
      }
    }

    async function resumePendingScene() {
      const pending = novelView.value.pendingScene;
      if (unmounted || !pending || resumingScene.value) return;
      const sceneNum = pending.number;
      const epochSnap = focusEpoch;
      const focusSnap = focusScopeKey.value;
      const seq = ++resumeMutationSeq;
      const pushSnap = livePushSeq;
      resumingScene.value = true;
      resumeError.value = "";
      try {
        const nextView = await owner.call("resume_scene", { scene: sceneNum });
        if (
          unmounted ||
          epochSnap !== focusEpoch ||
          focusScopeKey.value !== focusSnap ||
          seq !== resumeMutationSeq
        ) {
          return;
        }
        if (nextView && typeof nextView === "object" && typeof nextView.mode === "string") {
          commitMutationStateReply(nextView, false, pushSnap);
        } else if (livePushSeq === pushSnap) {
          await refreshSessionState();
        }
        if (
          unmounted ||
          epochSnap !== focusEpoch ||
          focusScopeKey.value !== focusSnap ||
          seq !== resumeMutationSeq
        ) {
          return;
        }
        notify(t("novelResumeSentToast", { number: sceneNum }), "info");
      } catch (err) {
        if (
          !unmounted &&
          epochSnap === focusEpoch &&
          focusScopeKey.value === focusSnap &&
          seq === resumeMutationSeq
        ) {
          resumeError.value = err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === resumeMutationSeq) {
          resumingScene.value = false;
        }
      }
    }

    async function uploadActorPortrait(payload) {
      if (unmounted || novelActionBusy.value || !isActiveNovel.value || !runtimeActive.value) return;
      const epochSnap = focusEpoch;
      const focusSnap = focusScopeKey.value;
      const seq = ++novelActionSeq;
      const pushSnap = livePushSeq;
      novelActionBusy.value = true;
      novelActionError.value = "";
      try {
        const nextView = await owner.call("upload_novel_media", {
          target: "actor",
          actor: payload.actor,
          dataUrl: payload.dataUrl,
          name: payload.name,
        });
        if (
          unmounted ||
          epochSnap !== focusEpoch ||
          focusScopeKey.value !== focusSnap ||
          seq !== novelActionSeq
        ) {
          return;
        }
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
        }
        notify(t("sheetPortraitUploadedToast"), "success");
      } catch (err) {
        if (
          !unmounted &&
          epochSnap === focusEpoch &&
          focusScopeKey.value === focusSnap &&
          seq === novelActionSeq
        ) {
          novelActionError.value = err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === novelActionSeq) {
          novelActionBusy.value = false;
        }
      }
    }

    async function saveCastMemberToLibrary(actorId) {
      if (
        unmounted ||
        novelActionBusy.value ||
        !isActiveNovel.value ||
        !runtimeActive.value ||
        !actorId
      ) {
        return;
      }
      const epochSnap = focusEpoch;
      const focusSnap = focusScopeKey.value;
      const seq = ++novelActionSeq;
      const pushSnap = livePushSeq;
      novelActionBusy.value = true;
      novelActionError.value = "";
      try {
        const nextView = await owner.call("save_cast_to_library", { actor: actorId });
        if (
          unmounted ||
          epochSnap !== focusEpoch ||
          focusScopeKey.value !== focusSnap ||
          seq !== novelActionSeq
        ) {
          return;
        }
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
        }
        notify(t("sheetSavedToLibraryToast"), "success");
      } catch (err) {
        if (
          !unmounted &&
          epochSnap === focusEpoch &&
          focusScopeKey.value === focusSnap &&
          seq === novelActionSeq
        ) {
          novelActionError.value = err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === novelActionSeq) {
          novelActionBusy.value = false;
        }
      }
    }

    async function toggleStoryChoices() {
      if (
        unmounted ||
        storyChoicesBusy.value ||
        (!isActiveTavern.value && !isActiveNovel.value)
      ) {
        return;
      }
      const epochSnap = focusEpoch;
      const focusSnap = focusScopeKey.value;
      const seq = ++storyChoicesSeq;
      const pushSnap = livePushSeq;
      storyChoicesBusy.value = true;
      try {
        const nextView = await owner.call("set_story_choices", {
          enabled: !enableStoryChoices.value,
        });
        if (
          unmounted ||
          epochSnap !== focusEpoch ||
          focusScopeKey.value !== focusSnap ||
          seq !== storyChoicesSeq
        ) {
          return;
        }
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
        }
      } catch (err) {
        if (
          !unmounted &&
          epochSnap === focusEpoch &&
          focusScopeKey.value === focusSnap &&
          seq === storyChoicesSeq
        ) {
          notify(err?.message || String(err), "error");
        }
      } finally {
        if (!unmounted && seq === storyChoicesSeq) {
          storyChoicesBusy.value = false;
        }
      }
    }

    function setDicePreset(expr) {
      diceExpression.value = expr;
      diceError.value = "";
    }

    function deliveryNoticeText(delivery, receipt) {
      const total = receipt && Number.isFinite(Number(receipt.total)) ? receipt.total : "--";
      const expr = receipt && typeof receipt.expression === "string" ? receipt.expression : diceExpression.value;
      if (delivery === "sent") return t("diceDeliverySent", { expr, total });
      if (delivery === "queued" || delivery === "submitting") {
        return t("diceDeliveryQueued", { expr, total });
      }
      if (delivery === "busy") return t("diceDeliveryBusy", { expr, total });
      if (delivery === "unknown") return t("diceDeliveryUnknown", { expr, total });
      return t("diceDeliveryRecorded", { expr, total });
    }

    async function performDiceRoll(sendToChat) {
      if (unmounted || diceBusy.value || (!isActiveTavern.value && !isActiveNovel.value)) return;
      if (sendToChat && !runtimeActive.value) {
        diceError.value = t("diceSendDormantHint");
        return;
      }
      const expr = String(diceExpression.value || "").trim();
      if (!expr) {
        diceError.value = t("diceExprRequired");
        return;
      }
      const rawDc = String(diceDcInput.value ?? "").trim();
      let dcVal;
      if (rawDc !== "") {
        const parsedDc = Number(rawDc);
        if (!Number.isInteger(parsedDc)) {
          diceError.value = t("diceDcInvalid");
          return;
        }
        dcVal = parsedDc;
      }

      const epochSnap = focusEpoch;
      const focusSnap = focusScopeKey.value;
      const seq = ++diceMutationSeq;
      const reqId = `play-${Date.now()}-${++diceReqSeq}`;
      diceBusy.value = true;
      diceError.value = "";
      diceNotice.value = "";

      const payload = {
        expression: expr,
        mode: diceMode.value === "advantage" || diceMode.value === "disadvantage" ? diceMode.value : "normal",
        reason: String(diceReason.value || "").trim(),
        requestId: reqId,
        sendToChat: Boolean(sendToChat),
      };
      if (dcVal !== undefined) {
        payload.dc = dcVal;
      }

      try {
        // Single owner RPC handles both host roll receipt and optional chat injection;
        // frontend must never perform a second roll or duplicate chat send.
        const reply = await owner.call("roll_dice", payload);
        if (
          unmounted ||
          epochSnap !== focusEpoch ||
          focusScopeKey.value !== focusSnap ||
          seq !== diceMutationSeq
        ) {
          return;
        }
        const receipt = reply && typeof reply === "object" ? reply.receipt || null : null;
        const delivery = reply && typeof reply === "object" ? String(reply.delivery || "recorded") : "recorded";
        diceNotice.value = deliveryNoticeText(delivery, receipt);
        if (delivery === "sent" || delivery === "queued") {
          diceReason.value = "";
        }
      } catch (err) {
        if (
          !unmounted &&
          epochSnap === focusEpoch &&
          focusScopeKey.value === focusSnap &&
          seq === diceMutationSeq
        ) {
          diceError.value = err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === diceMutationSeq) {
          diceBusy.value = false;
        }
      }
    }

    async function completeMiniObjective(obj) {
      if (unmounted || miniObjectiveBusy.value || !obj || !obj.id) return;
      const epochSnap = focusEpoch;
      const focusSnap = focusScopeKey.value;
      const seq = ++miniObjectiveSeq;
      const pushSnap = livePushSeq;
      miniObjectiveBusy.value = true;
      try {
        const res = await owner.call("upsert_objective", {
          id: obj.id,
          title: obj.title,
          status: "completed",
          note: obj.note || "",
        });
        if (
          unmounted ||
          epochSnap !== focusEpoch ||
          focusScopeKey.value !== focusSnap ||
          seq !== miniObjectiveSeq
        ) {
          return;
        }
        if (res && res.state && typeof res.state === "object") {
          commitMutationStateReply(res.state, false, pushSnap);
        } else if (res && typeof res === "object" && typeof res.mode === "string") {
          commitMutationStateReply(res, false, pushSnap);
        }
      } catch (err) {
        if (
          !unmounted &&
          epochSnap === focusEpoch &&
          focusScopeKey.value === focusSnap &&
          seq === miniObjectiveSeq
        ) {
          notify(err?.message || String(err), "error");
        }
      } finally {
        if (!unmounted && seq === miniObjectiveSeq) {
          miniObjectiveBusy.value = false;
        }
      }
    }

    async function callPresetAction(action, args) {
      if (unmounted || (!isActiveTavern.value && !isActiveNovel.value)) {
        throw new Error(t("miniPanelInactiveHint"));
      }
      const epochSnap = focusEpoch;
      const focusSnap = focusScopeKey.value;
      const scopeSnap = tavernScopeKey.value;
      const mutSnap = ++stateMutationSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const res = await owner.call(action, args);
      if (
        unmounted ||
        epochSnap !== focusEpoch ||
        focusScopeKey.value !== focusSnap ||
        tavernScopeKey.value !== scopeSnap
      ) {
        return null;
      }
      const candidate =
        res && res.state && typeof res.state === "object"
          ? res.state
          : res && typeof res === "object" && typeof res.mode === "string"
            ? res
            : null;
      if (
        candidate &&
        (candidate.active === false || Boolean(state.value.active))
      ) {
        const isCurrentGen =
          mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq;
        commitMutationStateReply(candidate, isCurrentGen, pushSnap);
      }
      return res;
    }

    async function refreshSessionState() {
      if (unmounted) return null;
      const epochSnap = focusEpoch;
      const focusSnap = focusScopeKey.value;
      const seq = ++stateFetchSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const liveMutSnap = liveOrMutSeq;
      guardedRefreshDepth += 1;
      try {
        const res = await owner.refresh();
        if (
          unmounted ||
          epochSnap !== focusEpoch ||
          focusScopeKey.value !== focusSnap
        ) {
          return null;
        }
        if (livePushSeq !== pushSnap) {
          return null;
        }
        if (liveOrMutSeq !== liveMutSnap && latestLiveOrMutState) {
          const resRev = extractExplicitPresetRevision(res);
          const liveRev = extractExplicitPresetRevision(latestLiveOrMutState);
          const refreshHasNewerRev =
            latestLiveOrMutState.active !== false &&
            resRev !== null &&
            liveRev !== null &&
            resRev > liveRev;
          if (!refreshHasNewerRev && authoritativeState.value !== latestLiveOrMutState) {
            commitOwnerState(latestLiveOrMutState, true);
          }
          return null;
        }
        if (seq !== stateFetchSeq || confirmedSnap !== confirmedStateSeq) {
          return null;
        }
        if (res && typeof res === "object") {
          commitOwnerState(res, true);
        }
        return res;
      } finally {
        guardedRefreshDepth = Math.max(0, guardedRefreshDepth - 1);
      }
    }

    function openNovelReader() {
      const sid = session.value?.id || "";
      const rawCreatures =
        session.value?.instance?.creatures || session.value?.creatures || [];
      const privileged = findPrivilegedRootCreature(rawCreatures);
      const rootCid =
        (typeof state.value.rootCreatureId === "string" && state.value.rootCreatureId) ||
        privileged.creatureId ||
        "";
      openNovelReaderModal(sid, rootCid, overlayHostId);
    }

    function itemTestId(id) {
      return `kt-rp-mini-summary-item-${encodeURIComponent(id)}`;
    }

    function detailTestId(id) {
      return `kt-rp-mini-summary-detail-${encodeURIComponent(id)}`;
    }

    return {
      owner,
      t,
      overlayHostId,
      rootEl,
      playWindowIsPhone,
      playWindowExpanded,
      toggleWindowExpand,
      startPlayWindowMove,
      startPlayWindowResize,
      state,
      mode,
      active,
      runtimeActive,
      isActiveTavern,
      isActiveNovel,
      isActiveNpc,
      enableStoryChoices,
      storyChoicesBusy,
      headerTitle,
      tavernScopeKey,
      mvuPublicSignature,
      hasPublicMvuStatus,
      activeObjectivesPreview,
      hasPendingAuthorNote,
      authorNoteIsOnce,
      recentDiceList,
      diceExpanded,
      diceExpression,
      diceMode,
      diceDcInput,
      diceReason,
      diceBusy,
      diceError,
      diceNotice,
      miniObjectiveBusy,
      setDicePreset,
      performDiceRoll,
      completeMiniObjective,
      novelView,
      novelActorTabs,
      selectedNovelActorId,
      selectedNovelTab,
      showPrivateSheet,
      novelActionBusy,
      novelActionError,
      npcActorModel,
      summaryMode,
      summaryItems,
      expandedSummaryItems,
      summaryExpanded,
      presetDrawerOpen,
      runnableScriptButtonGroups,
      nativeChoicePanels,
      scriptBusy,
      scriptError,
      scriptSuccessNotice,
      choiceSending,
      choiceError,
      resumingScene,
      resumeError,
      invokeCardScriptButton,
      chooseNativeOption,
      resumePendingScene,
      uploadActorPortrait,
      saveCastMemberToLibrary,
      toggleStoryChoices,
      sessionPresetRevision,
      callPresetAction,
      refreshSessionState,
      openNovelReader,
      itemTestId,
      detailTestId,
    };
  },
  template: `
    <div
      ref="rootEl"
      class="ktrp-mini-panel"
      :data-window-expanded="String(playWindowExpanded)"
      data-testid="kt-rp-mini-panel"
    >
      <div class="ktrp-play-window-bar" data-testid="kt-rp-mini-head">
        <button
          v-if="!playWindowIsPhone"
          type="button"
          class="ktrp-play-move-handle"
          :title="t('playWindowMoveLabel')"
          :aria-label="t('playWindowMoveLabel')"
          data-testid="kt-rp-play-move-handle"
          @pointerdown="startPlayWindowMove"
        >
          <span class="ktrp-play-move-grip" aria-hidden="true">⋮⋮</span>
          <strong
            v-if="headerTitle"
            class="ktrp-mini-char-name"
            data-testid="kt-rp-mini-char-name"
          >{{ headerTitle }}</strong>
          <span v-else>{{ t('playWindowMoveLabel') }}</span>
        </button>
        <strong
          v-else-if="headerTitle"
          class="ktrp-mini-char-name"
          data-testid="kt-rp-mini-char-name"
        >{{ headerTitle }}</strong>
        <span v-else class="ktrp-muted" />
        <div class="ktrp-inline-actions">
          <ActionButton
            v-if="isActiveTavern || isActiveNovel"
            size="sm"
            :variant="presetDrawerOpen ? 'secondary' : 'ghost'"
            :aria-expanded="String(presetDrawerOpen)"
            data-testid="kt-rp-mini-preset-toggle"
            @click="presetDrawerOpen = !presetDrawerOpen"
          >
            {{ t('presetMiniToggleBtn') }}
          </ActionButton>
          <ActionButton
            v-if="isActiveTavern || isActiveNovel"
            size="sm"
            :variant="enableStoryChoices ? 'secondary' : 'ghost'"
            :aria-pressed="String(enableStoryChoices)"
            :disabled="storyChoicesBusy"
            data-testid="kt-rp-play-story-choices-toggle"
            @click="toggleStoryChoices"
          >
            {{ enableStoryChoices ? t('storyChoicesStatusOn') : t('storyChoicesStatusOff') }}
          </ActionButton>
          <ActionButton
            v-if="isActiveNovel || isActiveNpc"
            size="sm"
            variant="primary"
            icon="i-carbon-book"
            data-testid="kt-rp-play-open-reader"
            @click="openNovelReader"
          >
            {{ t('novelOpenReaderBtn') }}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="ghost"
            :aria-expanded="String(playWindowExpanded)"
            data-testid="kt-rp-play-window-toggle"
            @click="toggleWindowExpand"
          >
            {{ playWindowExpanded ? t('playWindowRestoreBtn') : t('playWindowExpandBtn') }}
          </ActionButton>
        </div>
      </div>

      <div
        v-if="(isActiveTavern || isActiveNovel) && presetDrawerOpen"
        class="ktrp-mini-section ktrp-mini-preset-drawer"
        data-testid="kt-rp-mini-preset-drawer"
      >
        <PresetControls
          :key="'mini-preset:' + tavernScopeKey"
          :preset="state.preset || null"
          :preset-revision="sessionPresetRevision"
          :isolation="state.isolation || null"
          :provider-capabilities="state.providerCapabilities || null"
          :call-action="callPresetAction"
          :refresh-session="refreshSessionState"
          :disabled="false"
          compact
        />
      </div>

      <div
        v-if="owner.status.value === 'error' || owner.status.value === 'absent'"
        class="ktrp-banner ktrp-banner--error"
        role="alert"
        data-testid="kt-rp-mini-error"
      >
        <span>{{ t('loadFailed') }} <small v-if="owner.error.value">{{ owner.error.value }}</small></span>
        <ActionButton size="sm" @click="refreshSessionState()">{{ t('retry') }}</ActionButton>
      </div>

      <p
        v-else-if="owner.status.value !== 'ready'"
        class="ktrp-muted"
        role="status"
        data-testid="kt-rp-mini-loading"
      >
        {{ t('loading') }}
      </p>

      <template v-else>
        <div
          v-if="!runtimeActive"
          class="ktrp-banner ktrp-banner--warn ktrp-dormant-banner ktrp-mini-section"
          role="status"
          data-testid="kt-rp-dormant-banner"
        >
          <div class="ktrp-inline-actions">
            <span class="ktrp-chip ktrp-chip--warn" data-testid="kt-rp-dormant-badge">
              {{ t('dormantBadge') }}
            </span>
            <strong class="ktrp-warn-title">{{ t('dormantBannerTitle') }}</strong>
          </div>
          <p class="ktrp-muted">{{ t('dormantBannerBody') }}</p>
        </div>

        <template v-if="isActiveTavern">
        <MvuStatusBar
          v-if="hasPublicMvuStatus"
          class="ktrp-mini-section"
          :public-tree="state.mvu?.publicTree || null"
          :fallback-values="state.mvu?.values || []"
          :last-diff="state.mvu?.lastDiff || null"
          :max-items="8"
          :compact="true"
        />

        <div
          v-if="activeObjectivesPreview.length || hasPendingAuthorNote"
          class="ktrp-mini-section ktrp-mini-director-preview"
          data-testid="kt-rp-mini-director-preview"
        >
          <div class="ktrp-row-between">
            <span class="ktrp-label">{{ t('objectivesTitle') }}</span>
            <span
              v-if="hasPendingAuthorNote"
              class="ktrp-chip ktrp-chip--accent"
              data-testid="kt-rp-mini-author-note-pill"
            >
              {{ authorNoteIsOnce ? t('authorNotePendingOnceBadge') : t('authorNoteActiveBadge') }}
            </span>
          </div>
          <div v-if="activeObjectivesPreview.length" class="ktrp-mini-objectives-list">
            <label
              v-for="obj in activeObjectivesPreview"
              :key="obj.id"
              class="ktrp-mvu-option ktrp-mini-objective-item"
              :data-testid="'kt-rp-mini-objective-' + obj.id"
            >
              <input
                type="checkbox"
                :checked="false"
                :disabled="miniObjectiveBusy"
                @change="completeMiniObjective(obj)"
              />
              <span>{{ obj.title }}</span>
            </label>
          </div>
        </div>

        <div
          v-if="summaryItems.length"
          class="ktrp-mini-section"
          :data-summary-source="summaryMode"
          :data-summary-expanded="String(summaryExpanded)"
          data-testid="kt-rp-mini-summary"
        >
          <div class="ktrp-row-between">
            <span class="ktrp-label">{{ t('cardStateTitle') }}</span>
            <ActionButton
              size="sm"
              variant="ghost"
              :aria-expanded="String(summaryExpanded)"
              data-testid="kt-rp-mini-summary-toggle-btn"
              @click="summaryExpanded = !summaryExpanded"
            >
              {{ summaryExpanded ? t('collapseFieldBtn') : t('expandFieldBtn') }}
            </ActionButton>
          </div>
          <div v-if="!summaryExpanded" class="ktrp-header-summary">
            <div
              v-for="item in summaryItems"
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
                :data-testid="itemTestId(item.id) + '-meter'"
              >
                <span
                  class="ktrp-header-summary-meter-fill"
                  :style="{ width: item.meterPercent + '%' }"
                />
              </span>
            </div>
          </div>
          <div
            v-else
            class="ktrp-state-list ktrp-state-list--compact"
            data-testid="kt-rp-mini-summary-details"
          >
            <div
              v-for="item in expandedSummaryItems"
              :key="item.id"
              class="ktrp-state-item"
              :data-summary-type="item.type"
              :data-testid="detailTestId(item.id)"
            >
              <div class="ktrp-state-head">
                <span class="ktrp-state-label" :data-testid="detailTestId(item.id) + '-label'">
                  {{ item.label }}
                </span>
                <span v-if="item.hasMeter" class="ktrp-state-num-wrap">
                  <strong class="ktrp-state-num">{{ item.displayValue }}</strong>
                  <span class="ktrp-state-bounds">({{ item.meterMin }}..{{ item.meterMax }})</span>
                </span>
              </div>
              <div
                v-if="item.hasMeter"
                class="ktrp-state-meter"
                role="progressbar"
                :aria-label="item.label"
                :aria-valuemin="item.meterMin"
                :aria-valuemax="item.meterMax"
                :aria-valuenow="item.meterValue"
              >
                <div class="ktrp-state-meter-fill" :style="{ width: item.meterPercent + '%' }" />
              </div>
              <p
                class="ktrp-state-text ktrp-pre"
                :data-testid="detailTestId(item.id) + '-value'"
                v-text="item.fullValue"
              ></p>
            </div>
          </div>
        </div>
        <p
          v-else-if="!hasPublicMvuStatus"
          class="ktrp-muted"
          data-testid="kt-rp-mini-summary-empty"
        >
          {{ t('miniPanelNoPublicSummary') }}
        </p>

        <CardWebPanel
          v-if="state.webPanel"
          :key="'mini-web:' + tavernScopeKey + ':' + mvuPublicSignature"
          :owner="owner"
          :scope-key="tavernScopeKey"
          :mvu-public-signature="mvuPublicSignature"
          :web-panel-meta="state.webPanel"
          :runtime-active="runtimeActive"
          :player-name="state.player?.name || 'Player'"
          :character-name="state.name || ''"
        />

        <div
          v-if="runnableScriptButtonGroups.length"
          class="ktrp-mini-section"
          data-testid="kt-rp-mini-scripts"
        >
          <div
            v-if="scriptError"
            class="ktrp-banner ktrp-banner--error"
            role="alert"
            data-testid="kt-rp-mini-script-error"
          >
            <span>{{ scriptError }}</span>
          </div>
          <p
            v-if="scriptSuccessNotice"
            class="ktrp-muted"
            role="status"
            data-testid="kt-rp-mini-script-status"
          >
            {{ scriptSuccessNotice }}
          </p>
          <div
            v-for="group in runnableScriptButtonGroups"
            :key="group.id"
            class="ktrp-mini-script-group"
            :data-testid="'kt-rp-mini-script-group-' + group.id"
          >
            <span class="ktrp-label">{{ group.name }}</span>
            <div class="ktrp-inline-actions">
              <ActionButton
                v-for="(btnName, btnIdx) in group.buttons"
                :key="btnName"
                size="sm"
                :disabled="scriptBusy || !runtimeActive"
                :data-testid="'kt-rp-mini-script-btn-' + group.id + '-' + btnIdx"
                :data-script-id="group.id"
                :data-button-name="btnName"
                @click="invokeCardScriptButton(group.id, btnName)"
              >
                {{ btnName }}
              </ActionButton>
            </div>
          </div>
        </div>

        <div
          v-if="nativeChoicePanels.length"
          class="ktrp-mini-section"
          data-testid="kt-rp-mini-choices"
        >
          <p v-if="choiceError" class="ktrp-error-inline" role="alert" data-testid="kt-rp-mini-choice-error">
            {{ choiceError }}
          </p>
          <div
            v-for="panel in nativeChoicePanels"
            :key="panel.id"
            class="ktrp-mini-script-group"
            :data-testid="'kt-rp-mini-choice-panel-' + panel.id"
          >
            <span class="ktrp-label">{{ panel.label }}</span>
            <div class="ktrp-inline-actions">
              <ActionButton
                v-for="(opt, idx) in panel.options"
                :key="idx"
                size="sm"
                :disabled="choiceSending || !runtimeActive"
                :data-testid="'kt-rp-mini-choice-btn-' + panel.id + '-' + idx"
                @click="chooseNativeOption(panel.id, idx)"
              >
                {{ opt.label }}
              </ActionButton>
            </div>
          </div>
        </div>
      </template>

      <template v-else-if="isActiveNovel">
        <div
          v-if="activeObjectivesPreview.length || hasPendingAuthorNote"
          class="ktrp-mini-section ktrp-mini-director-preview"
          data-testid="kt-rp-mini-director-preview"
        >
          <div class="ktrp-row-between">
            <span class="ktrp-label">{{ t('objectivesTitle') }}</span>
            <span
              v-if="hasPendingAuthorNote"
              class="ktrp-chip ktrp-chip--accent"
              data-testid="kt-rp-mini-author-note-pill"
            >
              {{ authorNoteIsOnce ? t('authorNotePendingOnceBadge') : t('authorNoteActiveBadge') }}
            </span>
          </div>
          <div v-if="activeObjectivesPreview.length" class="ktrp-mini-objectives-list">
            <label
              v-for="obj in activeObjectivesPreview"
              :key="obj.id"
              class="ktrp-mvu-option ktrp-mini-objective-item"
              :data-testid="'kt-rp-mini-objective-' + obj.id"
            >
              <input
                type="checkbox"
                :checked="false"
                :disabled="miniObjectiveBusy"
                @change="completeMiniObjective(obj)"
              />
              <span>{{ obj.title }}</span>
            </label>
          </div>
        </div>

        <div class="ktrp-mini-section" data-testid="kt-rp-mini-novel">
          <div class="ktrp-row-between">
            <div class="ktrp-inline-actions">
              <span class="ktrp-chip">{{ t('novelSceneCompleted', { count: novelView.sceneNumber }) }}</span>
              <span v-if="novelView.pendingScene" class="ktrp-chip ktrp-chip--accent">
                {{ t('novelScenePending', { number: novelView.pendingScene.number }) }}
              </span>
            </div>
            <ActionButton
              v-if="novelView.pendingScene"
              size="sm"
              :disabled="resumingScene || novelActionBusy"
              data-testid="kt-rp-mini-novel-resume-btn"
              @click="resumePendingScene"
            >
              {{ resumingScene ? t('novelResumingBtn') : t('novelResumeBtn') }}
            </ActionButton>
          </div>

          <div
            v-if="resumeError || novelActionError"
            class="ktrp-banner ktrp-banner--error"
            role="alert"
            data-testid="kt-rp-mini-novel-error"
          >
            <span>{{ resumeError || novelActionError }}</span>
          </div>

          <div
            v-if="novelActorTabs.length"
            class="ktrp-actor-tabs"
            role="tablist"
            data-testid="kt-rp-play-actor-tabs"
          >
            <button
              v-for="tab in novelActorTabs"
              :key="tab.id"
              type="button"
              role="tab"
              class="ktrp-actor-tab"
              :class="{ 'is-active': selectedNovelTab && selectedNovelTab.id === tab.id }"
              :aria-selected="Boolean(selectedNovelTab && selectedNovelTab.id === tab.id)"
              :data-actor-id="tab.id"
              :data-testid="'kt-rp-play-actor-tab-' + tab.id"
              @click="selectedNovelActorId = tab.id"
            >
              {{ tab.label }}
            </button>
          </div>

          <label
            v-if="selectedNovelTab && !selectedNovelTab.isPlayer"
            class="ktrp-mvu-option"
          >
            <input
              v-model="showPrivateSheet"
              type="checkbox"
              data-testid="kt-rp-play-show-private"
            />
            <span>{{ t('sheetShowPrivateLabel') }}</span>
          </label>

          <CharacterSheetView
            v-if="selectedNovelTab"
            :actor="selectedNovelTab.data"
            :show-private="!selectedNovelTab.isPlayer && showPrivateSheet"
            :show-memory="!selectedNovelTab.isPlayer && showPrivateSheet"
            :allow-upload-portrait="!selectedNovelTab.isPlayer"
            :allow-save-to-library="!selectedNovelTab.isPlayer && Boolean(selectedNovelTab.data.ephemeral && !selectedNovelTab.data.cardId)"
            :busy="novelActionBusy || resumingScene"
            :runtime-active="runtimeActive"
            :on-upload-portrait="uploadActorPortrait"
            :on-save-to-library="saveCastMemberToLibrary"
            compact
            test-id-prefix="kt-rp-play-sheet"
          />
          <p v-else class="ktrp-muted">{{ t('novelNoCast') }}</p>
        </div>
      </template>

      <template v-else-if="isActiveNpc && npcActorModel">
        <div class="ktrp-mini-section" data-testid="kt-rp-npc-play-sheet">
          <div v-if="state.cueScene != null || state.reportedScene != null" class="ktrp-chip-row">
            <span class="ktrp-chip">
              {{
                t('npcSceneStatus', {
                  cue: state.cueScene ?? '—',
                  reported: state.reportedScene ?? '—',
                })
              }}
            </span>
          </div>
          <CharacterSheetView
            :actor="npcActorModel"
            :show-private="true"
            :show-memory="true"
            :allow-upload-portrait="false"
            :allow-save-to-library="false"
            compact
            test-id-prefix="kt-rp-npc-sheet"
          />
        </div>
      </template>

      <template v-else>
        <div class="ktrp-mini-head" data-testid="kt-rp-mini-inactive">
          <p class="ktrp-muted">{{ t('miniPanelInactiveHint') }}</p>
        </div>
      </template>
      </template>

      <!-- Quick Host-Verified Dice Roller (Tavern + Novel Director) -->
      <div
        v-if="isActiveTavern || isActiveNovel"
        class="ktrp-mini-section ktrp-mini-dice"
        data-testid="kt-rp-mini-dice-section"
      >
        <div class="ktrp-row-between">
          <span class="ktrp-label">{{ t('diceQuickTitle') }}</span>
          <ActionButton
            size="sm"
            variant="ghost"
            :aria-expanded="String(diceExpanded)"
            data-testid="kt-rp-mini-dice-toggle"
            @click="diceExpanded = !diceExpanded"
          >
            {{ diceExpanded ? t('collapseFieldBtn') : t('expandFieldBtn') }}
          </ActionButton>
        </div>

        <div v-if="diceExpanded" class="ktrp-mini-dice-body" data-testid="kt-rp-mini-dice-body">
          <div class="ktrp-inline-actions ktrp-dice-presets">
            <button
              v-for="preset in ['1d20', '2d6', '1d100']"
              :key="preset"
              type="button"
              class="ktrp-mvu-icon-btn"
              :disabled="diceBusy"
              :data-testid="'kt-rp-dice-preset-' + preset"
              @click="setDicePreset(preset)"
            >
              {{ preset }}
            </button>
            <div class="ktrp-mvu-segmented" role="group" :aria-label="t('diceModeLabel')">
              <button
                type="button"
                class="ktrp-mvu-seg-btn"
                :class="{ 'is-active': diceMode === 'normal' }"
                :disabled="diceBusy"
                data-testid="kt-rp-dice-mode-normal"
                @click="diceMode = 'normal'"
              >
                {{ t('diceModeNormal') }}
              </button>
              <button
                type="button"
                class="ktrp-mvu-seg-btn"
                :class="{ 'is-active': diceMode === 'advantage' }"
                :disabled="diceBusy"
                data-testid="kt-rp-dice-mode-advantage"
                @click="diceMode = 'advantage'"
              >
                {{ t('diceModeAdvantage') }}
              </button>
              <button
                type="button"
                class="ktrp-mvu-seg-btn"
                :class="{ 'is-active': diceMode === 'disadvantage' }"
                :disabled="diceBusy"
                data-testid="kt-rp-dice-mode-disadvantage"
                @click="diceMode = 'disadvantage'"
              >
                {{ t('diceModeDisadvantage') }}
              </button>
            </div>
          </div>

          <div class="ktrp-dice-input-row">
            <input
              v-model="diceExpression"
              type="text"
              class="ktrp-input ktrp-mvu-input-sm"
              :placeholder="t('diceExprPlaceholder')"
              :disabled="diceBusy"
              data-testid="kt-rp-dice-expr-input"
            />
            <input
              v-model="diceDcInput"
              type="text"
              class="ktrp-input ktrp-dice-dc-input"
              :placeholder="t('diceDcPlaceholder')"
              :disabled="diceBusy"
              data-testid="kt-rp-dice-dc-input"
            />
            <input
              v-model="diceReason"
              type="text"
              class="ktrp-input ktrp-mvu-input-grow"
              :placeholder="t('diceReasonPlaceholder')"
              :disabled="diceBusy"
              data-testid="kt-rp-dice-reason-input"
              @keyup.enter="performDiceRoll(false)"
            />
          </div>

          <div class="ktrp-row-end ktrp-dice-actions">
            <ActionButton
              size="sm"
              :disabled="diceBusy"
              data-testid="kt-rp-dice-roll-only-btn"
              @click="performDiceRoll(false)"
            >
              {{ t('diceRollOnlyBtn') }}
            </ActionButton>
            <ActionButton
              size="sm"
              variant="primary"
              :disabled="diceBusy || !runtimeActive"
              data-testid="kt-rp-dice-roll-send-btn"
              @click="performDiceRoll(true)"
            >
              {{ t('diceRollSendBtn') }}
            </ActionButton>
          </div>

          <p
            v-if="!runtimeActive"
            class="ktrp-muted"
            data-testid="kt-rp-dice-send-dormant-hint"
          >
            {{ t('diceSendDormantHint') }}
          </p>

          <p v-if="diceError" class="ktrp-error-inline" role="alert" data-testid="kt-rp-dice-error">
            {{ diceError }}
          </p>
          <p v-else-if="diceNotice" class="ktrp-muted" role="status" data-testid="kt-rp-dice-notice">
            {{ diceNotice }}
          </p>

          <div v-if="recentDiceList.length" class="ktrp-dice-history" data-testid="kt-rp-dice-history">
            <div
              v-for="item in recentDiceList"
              :key="item.rollId || (item.expression + '-' + item.total)"
              class="ktrp-dice-history-row"
              data-testid="kt-rp-dice-history-row"
            >
              <span class="ktrp-dice-history-reason">{{ item.reason || t('diceDefaultReason') }}</span>
              <span class="ktrp-mono-text ktrp-muted">{{ item.expression }}</span>
              <strong class="ktrp-mono-text">{{ item.total }}</strong>
              <span
                v-if="item.dc !== undefined && item.dc !== null"
                class="ktrp-chip ktrp-dice-dc-pill"
                :class="item.passed ? 'is-pass' : 'is-fail'"
              >
                {{ t(item.passed ? 'diceDcPassed' : 'diceDcFailed', { dc: item.dc }) }}
              </span>
            </div>
          </div>
        </div>
      </div>

      <button
        v-if="!playWindowIsPhone"
        type="button"
        class="ktrp-play-resize-handle"
        :title="t('playWindowResizeLabel')"
        :aria-label="t('playWindowResizeLabel')"
        data-testid="kt-rp-play-resize-handle"
        @pointerdown="startPlayWindowResize"
      />
      <NovelReaderModalHost :host-id="overlayHostId" />
    </div>
  `,
};
