import { computed, onUnmounted, ref, shallowRef, watch } from "vue";
import {
  ActionButton,
  confirm,
  notify,
  openTab,
  useCreature,
  useExtension,
  useOwner,
  useSession,
  useSessionEvents,
  useWorkContext,
} from "@kohakuterrarium/ui-sdk";

import {
  PRESENTATION_STYLES,
  buildSessionEventsDigest,
  callOwnerEndpoint,
  collectGreetings,
  extractExplicitPresetRevision,
  extractSafePersonaDraft,
  findPrivilegedRootCreature,
  formatPresentationStyleLabel,
  isRoleplayRuntimeActive,
  normalizeDisplayPreview,
  normalizePersonaCatalogSlice,
  normalizePresentationStyle,
  normalizeStateFields,
  normalizeTavernGuests,
  normalizeTavernQuickReplies,
  preserveFresherPresetSlice,
  projectNovelView,
  requestOpenCardWebApp,
  resolveDefaultPersonaForLaunch,
  resolveEffectiveStoryChoices,
  resolveSessionPresetRevision,
  sanitizeDownloadFilename,
  shouldApplyPresetStateReply,
  shouldRefreshTavernOnWorkChange,
  splitNovelProseParagraphs,
} from "./helpers.js";
import { CardMediaGallery } from "./CardMediaGallery.js";
import { CharacterSheetView } from "./CharacterSheetView.js";
import { DirectorControls } from "./DirectorControls.js";
import { DockPersonaStyleBar } from "./DockPersonaStyleBar.js";
import { MemoryTablesPanel, compareIsoTimestamps } from "./MemoryTablesPanel.js";
import { MvuPanel } from "./MvuPanel.js";
import { NativePanels } from "./NativePanels.js";
import { NovelReaderModalHost } from "./NovelReaderModalHost.js";
import { PortraitFrame } from "./PortraitFrame.js";
import { PresetControls } from "./PresetControls.js";
import { RoleplayHeaderSummary } from "./RoleplayHeaderSummary.js";
import { SessionWorldbookPanel } from "./SessionWorldbookPanel.js";
import { StateFieldsView } from "./StateFieldsView.js";
import { TelemetryPanel } from "./TelemetryPanel.js";
import { allocateOverlayHostId, openNovelReaderModal } from "./readerState.js";
import { useRoleplayText } from "./strings.js";

const CARD_SCRIPT_ISSUE_KEYS = {
  invalid_script: "cardScriptIssueInvalidScript",
  module_dependency: "cardScriptIssueModuleDependency",
  builtin_mvu: "cardScriptIssueBuiltinMvu",
  dependency_missing: "cardScriptIssueDependencyMissing",
  dependency_unapproved_transitive: "cardScriptIssueDependencyUnapprovedTransitive",
  dependency_dynamic_import: "cardScriptIssueDependencyDynamicImport",
  dependency_unsupported: "cardScriptIssueDependencyUnsupported",
  dependency_limit: "cardScriptIssueDependencyLimit",
  module_linker_unavailable: "cardScriptIssueModuleLinkerUnavailable",
  module_link_failed: "cardScriptIssueModuleLinkFailed",
};

/**
 * Creature-scoped session dock panel for plugin:roleplay.
 * Switches between Persona Attachment, Tavern Play, Novel Reader Projection, and NPC Actor
 * purely from owner.state; opening never advances any turn or writes state.
 */
export const RoleplayDockPanel = {
  name: "RoleplayDockPanel",
  components: {
    ActionButton,
    CardMediaGallery,
    CharacterSheetView,
    DirectorControls,
    DockPersonaStyleBar,
    MemoryTablesPanel,
    MvuPanel,
    NativePanels,
    NovelReaderModalHost,
    PortraitFrame,
    PresetControls,
    RoleplayHeaderSummary,
    SessionWorldbookPanel,
    StateFieldsView,
    TelemetryPanel,
  },
  setup() {
    const owner = useOwner();
    const session = useSession();
    const creature = useCreature();
    const sessionWorkTarget = computed(() => {
      const sid = session.value?.id;
      if (!sid) return null;
      const cid = creature.value?.name;
      return cid ? { sessionId: sid, creatureId: cid } : { sessionId: sid };
    });
    const sessionWork = useWorkContext({
      target: sessionWorkTarget,
      enabled: computed(() => Boolean(session.value?.id)),
    });
    const sessionEvents = useSessionEvents();
    const t = useRoleplayText();
    const overlayHostId = allocateOverlayHostId();
    let kt = null;
    try {
      kt = useExtension();
    } catch {
      kt = null;
    }

    const cards = ref([]);
    const cardsLoading = ref(false);
    const cardsError = ref("");
    const selectedCardId = ref("");
    const selectedDetail = ref(null);
    const detailLoading = ref(false);
    const detailError = ref("");
    const busy = ref(false);
    const actionError = ref("");

    // Package catalog worldbooks, personas, & card defaults (loaded via package:kohaku-roleplay or session list_personas)
    const catalogWorldbooks = ref([]);
    const catalogCardDefaults = ref({});
    const catalogCardScriptsDefault = ref(true);
    const catalogPersonas = ref([]);
    const catalogDefaultPersonaId = ref(null);
    const catalogCardPersonaDefaults = ref({});
    const catalogLoading = ref(false);
    let catalogSeq = 0;
    let personasListSeq = 0;

    const personaForm = ref({
      name: "",
      appearance: "",
      personality: "",
      voice: "",
    });
    const personaDirty = ref(false);

    const tavernForm = ref({
      personaMode: "__default__",
      presentationStyle: "interactive",
      playerName: "Player",
      playerDescription: "",
      greetingIndex: 0,
      worldbookMode: "__default__",
      scriptsMode: "__default__",
    });
    const notesDraft = ref("");
    const notesDirty = ref(false);
    const worldbookError = ref("");
    let worldbookMutationSeq = 0;

    // Session card scripts state
    const scriptBusy = ref(false);
    const scriptError = ref("");
    const scriptSuccessNotice = ref("");
    const scriptFloatingExpanded = ref(false);
    const invokingScriptButtonKey = ref("");
    let scriptMutationSeq = 0;

    // Session summary pins & secondary config collapsible state
    const headerPinsDraft = ref([]);
    const headerPinsDirty = ref(false);
    const headerPinsBusy = ref(false);
    const headerPinsError = ref("");
    const headerPinsSaved = ref(false);
    const headerPinsLimitReached = ref(false);
    const panelMoreExpanded = ref(false);
    const libraryNavUnavailable = ref(typeof openTab !== "function");
    let headerPinsSeq = 0;

    const resumingScene = ref(false);
    const resumeError = ref("");
    const branchActionBusy = ref(false);
    const branchActionSeq = { value: 0 };
    const greetingSwipeBusy = ref(false);
    const greetingSwipeSeq = { value: 0 };
    const storyChoicesBusy = ref(false);
    const storyChoicesSeq = { value: 0 };
    const chatStatusWidgetBusy = ref(false);
    const chatStatusWidgetSeq = { value: 0 };
    const defaultStatusBusy = ref(false);
    const defaultStatusSeq = { value: 0 };
    const presentationStyleBusy = ref(false);
    let presentationStyleSeq = 0;
    const sessionPersonaBusy = ref(false);
    const sessionPersonaCommitSeq = ref(0);
    let sessionPersonaSeq = 0;
    const displayRegexBusy = ref(false);
    let displayRegexSeq = 0;
    const displayPreviewExpanded = ref(true);
    const selectedNovelLibraryWorldbookId = ref("");
    const novelWorldbookFileInput = ref(null);
    const novelWorldbookBusy = ref(false);
    const novelWorldbookError = ref("");
    let novelWorldbookSeq = 0;
    const quickReplyBusy = ref(false);
    const quickReplySeq = { value: 0 };
    const quickReplyFormOpen = ref(false);
    const quickReplyLabelDraft = ref("");
    const quickReplyTextDraft = ref("");
    const quickReplyError = ref("");
    const tavernGuestBusy = ref(false);
    const tavernGuestSeq = { value: 0 };
    const selectedTavernGuestCardId = ref("");
    const guestEntryContextDraft = ref("");
    const tavernGuestError = ref("");
    const tavernJsonlBusy = ref(false);
    let tavernJsonlSeq = 0;
    const tavernJsonlInput = ref(null);
    const tavernJsonlError = ref("");
    const webAppOpening = ref(false);
    let webAppSeq = 0;
    const webAppNotice = ref("");

    const authoritativeState = shallowRef(owner.state.value || null);
    const state = computed(() => authoritativeState.value || {});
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
    const canContinueTavern = computed(
      () => mode.value === "tavern" && active.value && Boolean(state.value?.canContinue),
    );
    const canSwipeTavern = computed(
      () => mode.value === "tavern" && active.value && Boolean(state.value?.canSwipe),
    );
    const tavernGreetingCount = computed(() => {
      const raw = Number(state.value?.greetingCount);
      return Number.isFinite(raw) && raw >= 1 ? Math.round(raw) : 1;
    });
    const tavernGreetingIndex = computed(() => {
      const raw = Number(state.value?.greetingIndex);
      return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
    });
    const canSwipeGreeting = computed(
      () => mode.value === "tavern" && active.value && Boolean(state.value?.canSwipeGreeting),
    );
    const greetingCounterLabel = computed(() => {
      const total = Math.max(1, tavernGreetingCount.value);
      const current = Math.min(total, tavernGreetingIndex.value + 1);
      return `${current} / ${total}`;
    });
    const enableStoryChoices = computed(() => state.value?.enableStoryChoices !== false);
    const enableChatStatusWidget = computed(
      () => state.value?.enableChatStatusWidget !== false,
    );
    const useDefaultStatusFields = computed(
      () => mode.value === "tavern" && state.value?.useDefaultStatusFields !== false,
    );
    const usingDefaultStatusFields = computed(
      () => mode.value === "tavern" && Boolean(state.value?.usingDefaultStatusFields),
    );
    const defaultStatusFieldsEligible = computed(
      () => mode.value === "tavern" && Boolean(state.value?.defaultStatusFieldsEligible),
    );
    const sessionPresentationStyle = computed(() =>
      normalizePresentationStyle(state.value?.presentationStyle),
    );
    const effectiveStoryChoices = computed(() => resolveEffectiveStoryChoices(state.value));
    const sessionApplyDisplayRegex = computed(() => {
      if (state.value?.applyDisplayRegex !== undefined) {
        return Boolean(state.value.applyDisplayRegex);
      }
      if (state.value?.preset?.runtimeOptions?.applyDisplayRegex !== undefined) {
        return Boolean(state.value.preset.runtimeOptions.applyDisplayRegex);
      }
      return true;
    });
    const sessionDisplayRegexCount = computed(() => {
      if (state.value?.displayRegexCount !== undefined && state.value?.displayRegexCount !== null) {
        const raw = Number(state.value.displayRegexCount);
        if (Number.isFinite(raw) && raw >= 0) return Math.round(raw);
      }
      return Number(state.value?.preset?.displayRegexCount) || 0;
    });
    const sessionDisplayPreview = computed(() =>
      mode.value === "tavern" ? normalizeDisplayPreview(state.value?.displayPreview) : null,
    );
    const displayPreviewParagraphs = computed(() => {
      const preview = sessionDisplayPreview.value;
      if (!preview) return [];
      const paras = splitNovelProseParagraphs(preview.text);
      if (paras.length) return paras;
      return preview.text.trim() ? [preview.text] : [];
    });
    const greetings = computed(() => collectGreetings(selectedDetail.value?.fields));
    const selectedCardSummary = computed(
      () => cards.value.find((card) => card.id === selectedCardId.value) || null,
    );
    const activeCardSummary = computed(
      () => cards.value.find((card) => card.id === state.value.cardId) || null,
    );
    const selectedCardDefaultWorldbook = computed(() => {
      const id = selectedCardId.value;
      if (!id) return null;
      const bookId = catalogCardDefaults.value?.[id];
      if (typeof bookId !== "string" || !bookId) return null;
      return catalogWorldbooks.value.find((wb) => wb.id === bookId) || null;
    });
    const novelView = computed(() => projectNovelView(state.value));
    const catalogPersonaSlice = computed(() => ({
      personas: catalogPersonas.value,
      defaultPersonaId: catalogDefaultPersonaId.value,
      cardPersonaDefaults: catalogCardPersonaDefaults.value,
    }));
    const tavernSetupEffectiveDefaultPersona = computed(() =>
      resolveDefaultPersonaForLaunch(catalogPersonaSlice.value, selectedCardId.value),
    );
    const canSwitchSessionPersona = computed(
      () =>
        active.value &&
        (mode.value === "tavern" ||
          (mode.value === "novel" && novelView.value.playerMode === "protagonist")),
    );
    const sessionPlayerPersonaId = computed(() =>
      typeof state.value?.playerPersonaId === "string" && state.value.playerPersonaId.length > 0
        ? state.value.playerPersonaId
        : null,
    );
    const sessionPlayerName = computed(() =>
      mode.value === "novel"
        ? novelView.value.playerName || novelView.value.player?.name || "Player"
        : state.value?.player?.name || "Player",
    );
    const sessionPlayerDescription = computed(() =>
      mode.value === "novel"
        ? novelView.value.playerPersona || novelView.value.player?.persona || ""
        : state.value?.player?.description || "",
    );
    const tavernStateFields = computed(() => normalizeStateFields(state.value.stateFields));
    const tavernQuickReplies = computed(() =>
      mode.value === "tavern" && active.value
        ? normalizeTavernQuickReplies(state.value?.quickReplies)
        : [],
    );
    const tavernGuests = computed(() =>
      mode.value === "tavern" && active.value
        ? normalizeTavernGuests(state.value?.guests)
        : [],
    );
    const availableTavernGuestCards = computed(() => {
      const primaryId = String(state.value?.cardId || "");
      const used = new Set(tavernGuests.value.map((guest) => guest.cardId));
      return cards.value.filter(
        (card) => card && typeof card.id === "string" && card.id && card.id !== primaryId && !used.has(card.id),
      );
    });
    const canImportTavernJsonl = computed(
      () => mode.value === "tavern" && active.value && runtimeActive.value && !canSwipeTavern.value,
    );
    const tavernScopeKey = computed(() =>
      JSON.stringify([session.value?.id, creature.value?.name, state.value.cardId]),
    );
    const memoryScopeKey = computed(() => {
      const rev = novelView.value?.revision;
      const activeVariant =
        rev && Array.isArray(rev.variants)
          ? rev.variants[rev.activeIndex]?.id || String(rev.activeIndex ?? "")
          : "";
      return JSON.stringify([
        session.value?.id || "",
        creature.value?.name || "",
        mode.value,
        state.value.cardId || "",
        rev?.sceneNumber ?? "",
        activeVariant,
      ]);
    });
    // Monotonic generation counter prevents stale RPC replies from passing
    // across an A -> B -> A session/variant round-trip.
    let memoryScopeGen = 0;
    watch(memoryScopeKey, () => {
      memoryScopeGen += 1;
    });
    const baseScopeKey = computed(() =>
      JSON.stringify([
        session.value?.id || "",
        creature.value?.id || creature.value?.name || "",
      ]),
    );
    const presetScopeKey = computed(() =>
      JSON.stringify([
        session.value?.id || "",
        creature.value?.id || creature.value?.name || "",
        mode.value,
        Boolean(state.value.active),
        state.value.cardId || "",
      ]),
    );
    let unmounted = false;
    let presetScopeGen = 0;
    let stateFetchSeq = 0;
    let stateMutationSeq = 0;
    let confirmedStateSeq = 0;
    let livePushSeq = 0;
    let liveOrMutSeq = 0;
    let latestLiveOrMutState = null;
    let reconcilingOwnerState = false;
    let guardedRefreshDepth = 0;
    let overflowRefreshQueued = false;
    let tavernActivityRefreshQueued = false;
    let prevWorkBaseKey = baseScopeKey.value;
    let prevWorkSnapshot = sessionWork.value || null;
    const sessionEventsDigest = computed(() => buildSessionEventsDigest(sessionEvents.value));
    let prevEventsBaseKey = baseScopeKey.value;
    let prevEventsDigest = sessionEventsDigest.value;

    onUnmounted(() => {
      unmounted = true;
      stateFetchSeq += 1;
      stateMutationSeq += 1;
      livePushSeq += 1;
      overflowRefreshQueued = false;
      tavernActivityRefreshQueued = false;
    });

    function commitOwnerState(candidate, allowInactiveReset) {
      if (unmounted || !candidate || typeof candidate !== "object") return false;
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
      const baseSnap = baseScopeKey.value;
      overflowRefreshQueued = true;
      queueMicrotask(() => {
        overflowRefreshQueued = false;
        if (
          unmounted ||
          guardedRefreshDepth > 0 ||
          livePushSeq !== pushSnap ||
          baseScopeKey.value !== baseSnap
        ) {
          return;
        }
        void refreshSessionState();
      });
    }

    if (typeof owner.on === "function") {
      owner.on("state", (liveState) => {
        if (unmounted) return;
        livePushSeq += 1;
        commitLiveOrMutationState(liveState, true);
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

    watch(
      baseScopeKey,
      (nextKey, prevKey) => {
        if (nextKey === prevKey) return;
        stateFetchSeq += 1;
        stateMutationSeq += 1;
        confirmedStateSeq += 1;
        livePushSeq = 0;
        overflowRefreshQueued = false;
        tavernActivityRefreshQueued = false;
        prevWorkBaseKey = nextKey;
        prevWorkSnapshot = sessionWork.value || null;
        prevEventsBaseKey = nextKey;
        prevEventsDigest = sessionEventsDigest.value;
        liveOrMutSeq += 1;
        latestLiveOrMutState = null;
        authoritativeState.value = null;
      },
      { flush: "sync" },
    );

    watch(
      presetScopeKey,
      () => {
        presetScopeGen += 1;
      },
      { flush: "sync" },
    );
    const sessionPresetRevision = computed(() => resolveSessionPresetRevision(state.value));
    const mvuTelemetryRefreshKey = computed(() => {
      const mvu = state.value.mvu;
      if (!mvu || typeof mvu !== "object") return "";
      const attempt = mvu.lastAttempt && typeof mvu.lastAttempt === "object" ? mvu.lastAttempt : null;
      return JSON.stringify([
        Number.isInteger(mvu.revision) ? mvu.revision : null,
        typeof mvu.settleMode === "string" ? mvu.settleMode : "",
        attempt?.at === undefined || attempt?.at === null ? "" : String(attempt.at),
        attempt ? Boolean(attempt.ok) : null,
        typeof attempt?.source === "string" ? attempt.source : "",
      ]);
    });
    watch(
      [tavernScopeKey, () => Boolean(state.value?.webPanel)],
      () => {
        webAppSeq += 1;
        webAppOpening.value = false;
        webAppNotice.value = "";
      },
      { flush: "sync" },
    );
    watch(availableTavernGuestCards, (list) => {
      if (
        selectedTavernGuestCardId.value &&
        !list.some((card) => card.id === selectedTavernGuestCardId.value)
      ) {
        selectedTavernGuestCardId.value = "";
      }
    });
    const saveMvuSelection = (ids) => owner.call("set_mvu_public", { ids });
    const fetchMvuTree = () => owner.call("get_mvu_tree", {});
    const editMvuValue = async (payload) => {
      if (!runtimeActive.value) {
        return Promise.reject(new Error(t("dormantActionBlocked")));
      }
      const mutSnap = ++stateMutationSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const res = await owner.call("edit_mvu_value", payload);
      if (res && res.state && typeof res.state === "object") {
        commitMutationStateReply(
          res.state,
          mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq,
          pushSnap,
        );
      }
      return res;
    };
    const rollbackMvu = async (payload) => {
      if (!runtimeActive.value) {
        return Promise.reject(new Error(t("dormantActionBlocked")));
      }
      const mutSnap = ++stateMutationSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const res = await owner.call("rollback_mvu", payload);
      if (res && res.state && typeof res.state === "object") {
        commitMutationStateReply(
          res.state,
          mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq,
          pushSnap,
        );
      }
      return res;
    };
    const setMvuSettings = async (payload) => {
      if (!runtimeActive.value) {
        return Promise.reject(new Error(t("dormantActionBlocked")));
      }
      const mutSnap = ++stateMutationSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const nextView = await owner.call("set_mvu_settings", payload);
      if (nextView && typeof nextView === "object") {
        commitMutationStateReply(
          nextView,
          mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq,
          pushSnap,
        );
      }
      return nextView;
    };
    const retryMvuFork = async (payload) => {
      if (!runtimeActive.value) {
        return Promise.reject(new Error(t("dormantActionBlocked")));
      }
      const mutSnap = ++stateMutationSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const res = await owner.call("retry_mvu_fork", payload);
      const isCurrentGen =
        mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq;
      if (res && res.state && typeof res.state === "object") {
        commitMutationStateReply(res.state, isCurrentGen, pushSnap);
      } else if (res && typeof res === "object" && typeof res.mode === "string") {
        commitMutationStateReply(res, isCurrentGen, pushSnap);
      }
      return res;
    };
    const fetchPromptTelemetry = () => owner.call("get_prompt_telemetry", {});
    const applyStateReply = (res, allowInactiveReset, pushSnap) => {
      const candidate =
        res && res.state && typeof res.state === "object"
          ? res.state
          : res && typeof res === "object" && typeof res.mode === "string"
            ? res
            : null;
      if (candidate) {
        commitMutationStateReply(candidate, allowInactiveReset === true, pushSnap);
      }
      return res;
    };
    const mergeMemoryStateReply = (res, pushSnap) => {
      if (livePushSeq !== pushSnap) return res;
      const nextState =
        res && res.state && typeof res.state === "object"
          ? res.state
          : null;
      const curState = authoritativeState.value;
      if (!nextState) return res;
      if (!curState || typeof curState !== "object") {
        commitMutationStateReply(nextState, false, pushSnap);
        return res;
      }
      const curSummary = curState.memoryTablesSummary || null;
      const nextSummary = nextState.memoryTablesSummary || null;
      if (!nextSummary || typeof nextSummary !== "object") {
        return res;
      }
      const curRev = Number.isInteger(curSummary?.revision) ? curSummary.revision : -1;
      const nextRev = Number.isInteger(nextSummary?.revision) ? nextSummary.revision : -1;
      // Only merge a strictly non-regressing memoryTablesSummary slice.
      // All other slices (authorNote, objectives, worldbook bindings, etc.) remain
      // authoritative via host pushes / on-demand refreshes so concurrent edits never roll back.
      if (curRev >= 0 && nextRev >= 0 && nextRev < curRev) {
        return res;
      }
      const shouldMergeSummary =
        nextRev > curRev ||
        (nextRev === curRev &&
          (!curSummary?.lastAttempt ||
            (nextSummary.lastAttempt &&
              compareIsoTimestamps(nextSummary.lastAttempt.at, curSummary.lastAttempt.at) >= 0)));
      if (shouldMergeSummary) {
        commitMutationStateReply(
          { ...curState, memoryTablesSummary: nextSummary },
          false,
          pushSnap,
        );
      }
      return res;
    };
    const saveAuthorNote = async (payload) => {
      const mutSnap = ++stateMutationSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const res = await owner.call("set_author_note", payload);
      return applyStateReply(
        res,
        mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq,
        pushSnap,
      );
    };
    const upsertObjective = async (payload) => {
      const mutSnap = ++stateMutationSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const res = await owner.call("upsert_objective", payload);
      return applyStateReply(
        res,
        mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq,
        pushSnap,
      );
    };
    const deleteObjective = async (payload) => {
      const mutSnap = ++stateMutationSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const res = await owner.call("delete_objective", payload);
      return applyStateReply(
        res,
        mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq,
        pushSnap,
      );
    };
    const callPresetAction = async (action, payload) => {
      const scopeSnap = presetScopeKey.value;
      const genSnap = presetScopeGen;
      const mutSnap = ++stateMutationSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const res = await owner.call(action, payload);
      if (presetScopeGen !== genSnap || presetScopeKey.value !== scopeSnap) {
        return null;
      }
      const candidate =
        res && res.state && typeof res.state === "object"
          ? res.state
          : res && typeof res === "object" && typeof res.mode === "string"
            ? res
            : null;
      if (candidate) {
        const isCurrentGen =
          mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq;
        commitMutationStateReply(candidate, isCurrentGen, pushSnap);
      }
      return res;
    };
    const refreshSessionState = async () => {
      const scopeSnap = presetScopeKey.value;
      const baseScopeSnap = baseScopeKey.value;
      const genSnap = presetScopeGen;
      const seq = ++stateFetchSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = livePushSeq;
      const liveMutSnap = liveOrMutSeq;
      guardedRefreshDepth += 1;
      try {
        const res = await owner.refresh();
        if (
          unmounted ||
          baseScopeKey.value !== baseScopeSnap ||
          presetScopeGen !== genSnap ||
          presetScopeKey.value !== scopeSnap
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
    };

    function scheduleTavernActivityRefresh() {
      if (
        tavernActivityRefreshQueued ||
        unmounted ||
        mode.value !== "tavern" ||
        !active.value
      ) {
        return;
      }
      const baseSnap = baseScopeKey.value;
      const scopeSnap = presetScopeKey.value;
      const genSnap = presetScopeGen;
      tavernActivityRefreshQueued = true;
      queueMicrotask(() => {
        tavernActivityRefreshQueued = false;
        if (
          unmounted ||
          baseScopeKey.value !== baseSnap ||
          presetScopeGen !== genSnap ||
          presetScopeKey.value !== scopeSnap ||
          mode.value !== "tavern" ||
          !active.value
        ) {
          return;
        }
        void refreshSessionState();
      });
    }

    // Re-read Tavern owner state when native KT turns settle or session event logs resync
    // (including edits, regenerations, and branch updates outside RoleplayPlugin RPCs).
    watch(
      sessionWork,
      (nextWork) => {
        if (unmounted) return;
        const curBase = baseScopeKey.value;
        if (curBase !== prevWorkBaseKey) {
          prevWorkBaseKey = curBase;
          prevWorkSnapshot = nextWork || null;
          return;
        }
        const prev = prevWorkSnapshot;
        if (nextWork && typeof nextWork === "object") {
          prevWorkSnapshot = nextWork;
        }
        if (
          mode.value === "tavern" &&
          active.value &&
          shouldRefreshTavernOnWorkChange(prev, nextWork)
        ) {
          scheduleTavernActivityRefresh();
        }
      },
      { flush: "sync" },
    );

    watch(
      sessionEventsDigest,
      (nextDigest) => {
        if (unmounted) return;
        const curBase = baseScopeKey.value;
        if (curBase !== prevEventsBaseKey) {
          prevEventsBaseKey = curBase;
          prevEventsDigest = nextDigest;
          return;
        }
        if (nextDigest === prevEventsDigest) return;
        prevEventsDigest = nextDigest;
        if (mode.value === "tavern" && active.value) {
          scheduleTavernActivityRefresh();
        }
      },
      { flush: "sync" },
    );
    const callMemoryScoped = async (action, payload) => {
      if (!runtimeActive.value) {
        return Promise.reject(new Error(t("dormantActionBlocked")));
      }
      const genSnap = memoryScopeGen;
      const scopeSnap = memoryScopeKey.value;
      const pushSnap = livePushSeq;
      const res = await owner.call(action, payload);
      if (memoryScopeGen !== genSnap || memoryScopeKey.value !== scopeSnap) return null;
      return mergeMemoryStateReply(res, pushSnap);
    };
    const fetchMemoryTables = async () => {
      const genSnap = memoryScopeGen;
      const scopeSnap = memoryScopeKey.value;
      const res = await owner.call("get_memory_tables", {});
      if (memoryScopeGen !== genSnap || memoryScopeKey.value !== scopeSnap) return null;
      return res;
    };
    const initDefaultMemoryTables = (payload) =>
      callMemoryScoped("init_default_memory_tables", payload);
    const saveMemoryTableSchema = (payload) =>
      callMemoryScoped("save_memory_table_schema", payload);
    const mutateMemoryRows = (payload) =>
      callMemoryScoped("mutate_memory_rows", payload);
    const setMemoryTableSettings = (payload) =>
      callMemoryScoped("set_memory_table_settings", payload);
    const retryMemoryFork = (payload) =>
      callMemoryScoped("retry_memory_fork", payload);
    const archiveMemoryRow = (payload) =>
      callMemoryScoped("archive_memory_row", payload);
    const chooseNativeOption = (panelId, index) => {
      if (!runtimeActive.value) {
        return Promise.reject(new Error(t("dormantActionBlocked")));
      }
      return owner.call("choose_panel_option", { panelId, index });
    };
    const novelActorNameMap = computed(() => {
      const map = new Map();
      if (novelView.value.player) {
        map.set(novelView.value.player.actor, novelView.value.player.name);
      }
      for (const actor of novelView.value.cast) {
        map.set(actor.actor, actor.name);
      }
      return map;
    });
    const novelLatestFormattedEmpty = computed(() => {
      const chapters = novelView.value.chapters;
      if (!chapters.length || !sessionApplyDisplayRegex.value) return false;
      const last = chapters[chapters.length - 1];
      return typeof last.displayProse === "string" && last.displayProse.length === 0;
    });
    const novelLatestDisplayProse = computed(() => {
      const chapters = novelView.value.chapters;
      if (chapters.length) {
        const last = chapters[chapters.length - 1];
        if (sessionApplyDisplayRegex.value && typeof last.displayProse === "string") {
          return last.displayProse;
        }
        return last.cleanProse || last.prose || novelView.value.latestProse;
      }
      return novelView.value.latestProse;
    });

    function formatNovelActorsList(actorIds) {
      return (Array.isArray(actorIds) ? actorIds : [])
        .map((id) => novelActorNameMap.value.get(id) || id)
        .join(", ");
    }

    function cardScriptIssueLabel(issueCode) {
      const code = typeof issueCode === "string" ? issueCode.trim() : "";
      if (!code) return "";
      const i18nKey = CARD_SCRIPT_ISSUE_KEYS[code];
      if (i18nKey) return t(i18nKey);
      return t("cardScriptIssueUnknown", { issue: code });
    }

    const sessionCardScripts = computed(() => {
      const raw = state.value.cardScripts;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const entries = Array.isArray(raw.entries)
        ? raw.entries
            .filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id)
            .map((item) => ({
              id: item.id,
              name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.id,
              enabled: Boolean(item.enabled),
              issue: typeof item.issue === "string" && item.issue ? item.issue : null,
              module: Boolean(item.module),
              buttons: Array.isArray(item.buttons)
                ? item.buttons.filter((btn) => typeof btn === "string" && btn.trim())
                : [],
            }))
        : [];
      const rawIssues = raw.issues && typeof raw.issues === "object" && !Array.isArray(raw.issues)
        ? raw.issues
        : {};
      const runtimeIssues = Object.entries(rawIssues)
        .filter(([k, v]) => typeof k === "string" && k && typeof v === "string" && v.trim())
        .map(([key, message]) => ({
          key,
          label:
            key === "$host"
              ? t("cardScriptsHostIssueLabel")
              : entries.find((e) => e.id === key)?.name || key,
          message: message.trim(),
        }));
      const rawInactive =
        raw.inactiveEvents && typeof raw.inactiveEvents === "object" && !Array.isArray(raw.inactiveEvents)
          ? raw.inactiveEvents
          : {};
      const inactiveEvents = {};
      for (const [scriptId, evList] of Object.entries(rawInactive)) {
        if (Array.isArray(evList)) {
          const valid = evList.filter((ev) => typeof ev === "string" && ev.trim());
          if (valid.length) inactiveEvents[scriptId] = valid;
        }
      }
      return {
        entries,
        canEnable: Boolean(raw.canEnable),
        enabled: Boolean(raw.enabled),
        runtimeIssues,
        inactiveEvents,
      };
    });

    const runnableScriptButtonGroups = computed(() => {
      const scripts = sessionCardScripts.value;
      if (!scripts || !scripts.enabled) return [];
      return scripts.entries
        .filter((entry) => entry.enabled && !entry.issue && entry.buttons.length > 0)
        .map((entry) => ({
          id: entry.id,
          name: entry.name,
          buttons: entry.buttons,
        }));
    });

    const runnableScriptButtonTotal = computed(() =>
      runnableScriptButtonGroups.value.reduce((sum, grp) => sum + grp.buttons.length, 0),
    );

    const sessionHeaderSummary = computed(() => {
      const raw = state.value.headerSummary;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const options = Array.isArray(raw.options)
        ? raw.options
            .filter(
              (item) =>
                item &&
                typeof item === "object" &&
                typeof item.id === "string" &&
                item.id &&
                typeof item.label === "string" &&
                item.label,
            )
            .map((item) => ({
              id: item.id,
              label: item.label,
              type: typeof item.type === "string" ? item.type : "text",
            }))
        : [];
      const optionSet = new Set(options.map((o) => o.id));
      const pinned = Array.isArray(raw.pinned)
        ? raw.pinned.filter((id) => typeof id === "string" && optionSet.has(id))
        : [];
      const maxPins = Number.isInteger(raw.maxPins) && raw.maxPins > 0 ? raw.maxPins : 8;
      return {
        options,
        pinned,
        maxPins,
      };
    });

    // Reset session-scoped transient states whenever session/creature/card scope changes
    watch(tavernScopeKey, () => {
      worldbookMutationSeq += 1;
      scriptMutationSeq += 1;
      headerPinsSeq += 1;
      branchActionSeq.value += 1;
      greetingSwipeSeq.value += 1;
      storyChoicesSeq.value += 1;
      chatStatusWidgetSeq.value += 1;
      defaultStatusSeq.value += 1;
      presentationStyleSeq += 1;
      sessionPersonaSeq += 1;
      displayRegexSeq += 1;
      worldbookError.value = "";
      scriptBusy.value = false;
      scriptError.value = "";
      scriptSuccessNotice.value = "";
      scriptFloatingExpanded.value = false;
      invokingScriptButtonKey.value = "";
      headerPinsDirty.value = false;
      headerPinsBusy.value = false;
      headerPinsError.value = "";
      headerPinsSaved.value = false;
      headerPinsLimitReached.value = false;
      branchActionBusy.value = false;
      greetingSwipeBusy.value = false;
      storyChoicesBusy.value = false;
      chatStatusWidgetBusy.value = false;
      defaultStatusBusy.value = false;
      presentationStyleBusy.value = false;
      sessionPersonaBusy.value = false;
      displayRegexBusy.value = false;
      displayPreviewExpanded.value = true;
      panelMoreExpanded.value = false;
      novelWorldbookSeq += 1;
      novelWorldbookBusy.value = false;
      novelWorldbookError.value = "";
      selectedNovelLibraryWorldbookId.value = "";
      quickReplySeq.value += 1;
      quickReplyBusy.value = false;
      quickReplyFormOpen.value = false;
      quickReplyLabelDraft.value = "";
      quickReplyTextDraft.value = "";
      quickReplyError.value = "";
      tavernGuestSeq.value += 1;
      tavernGuestBusy.value = false;
      selectedTavernGuestCardId.value = "";
      guestEntryContextDraft.value = "";
      tavernGuestError.value = "";
      tavernJsonlSeq += 1;
      tavernJsonlBusy.value = false;
      tavernJsonlError.value = "";
      webAppSeq += 1;
      webAppOpening.value = false;
      webAppNotice.value = "";
    });

    watch(
      [
        () => tavernForm.value.personaMode,
        selectedCardId,
        catalogPersonas,
        tavernSetupEffectiveDefaultPersona,
      ],
      ([modeVal, , list, effectiveDefault]) => {
        if (modeVal === "__custom__") return;
        const chosen =
          modeVal === "__default__"
            ? effectiveDefault
            : list.find((persona) => persona.id === modeVal) || null;
        tavernForm.value.playerName = chosen ? chosen.name : "Player";
        tavernForm.value.playerDescription = chosen ? chosen.description : "";
      },
      { immediate: true },
    );

    watch(
      () => sessionHeaderSummary.value,
      (summary) => {
        if (!summary) {
          headerPinsDraft.value = [];
          headerPinsDirty.value = false;
          headerPinsLimitReached.value = false;
          return;
        }
        const optionIds = new Set(summary.options.map((o) => o.id));
        if (!headerPinsDirty.value) {
          headerPinsDraft.value = [...summary.pinned];
        } else {
          headerPinsDraft.value = headerPinsDraft.value.filter((id) => optionIds.has(id));
        }
        if (headerPinsDraft.value.length < summary.maxPins) {
          headerPinsLimitReached.value = false;
        }
      },
      { immediate: true, deep: true },
    );

    function applyCatalogPersonaSlice(rawCatalog) {
      const normalized = normalizePersonaCatalogSlice(rawCatalog);
      catalogPersonas.value = normalized.personas;
      catalogDefaultPersonaId.value = normalized.defaultPersonaId;
      catalogCardPersonaDefaults.value = normalized.cardPersonaDefaults;
    }

    async function loadCatalogWorldbooks() {
      const seq = ++catalogSeq;
      catalogLoading.value = true;
      try {
        let catalogState = null;
        if (kt?.api?.request) {
          const resp = await callOwnerEndpoint(kt, {
            endpoint: "state",
            owner: "package:kohaku-roleplay",
            sessionId: "",
            creatureId: "",
          });
          catalogState = resp?.data?.state || null;
        }
        if (seq === catalogSeq && catalogState && typeof catalogState === "object") {
          catalogWorldbooks.value = Array.isArray(catalogState.worldbooks)
            ? catalogState.worldbooks
            : [];
          catalogCardDefaults.value =
            catalogState.cardWorldbookDefaults &&
            typeof catalogState.cardWorldbookDefaults === "object"
              ? catalogState.cardWorldbookDefaults
              : {};
          catalogCardScriptsDefault.value = catalogState.cardScriptsDefault !== false;
          applyCatalogPersonaSlice(catalogState);
        }
      } catch {
        // Non-fatal: library dropdown simply stays empty until refreshed.
      } finally {
        if (seq === catalogSeq) {
          catalogLoading.value = false;
        }
      }
    }

    async function loadCatalogPersonas() {
      if (owner.status.value !== "ready") return;
      const seq = ++personasListSeq;
      try {
        if (mode.value === "tavern" || mode.value === "novel") {
          const result = await owner.call("list_personas", {});
          if (seq === personasListSeq && result && typeof result === "object") {
            applyCatalogPersonaSlice(result);
            return;
          }
        }
      } catch {
        // Fall through to package catalog state read for backward compatibility.
      }
      if (seq === personasListSeq) {
        await loadCatalogWorldbooks();
      }
    }

    async function loadCards() {
      if (owner.status.value !== "ready") return;
      cardsLoading.value = true;
      cardsError.value = "";
      try {
        const [result] = await Promise.all([
          owner.call("cards", {}),
          loadCatalogWorldbooks(),
        ]);
        cards.value = Array.isArray(result?.cards)
          ? result.cards
          : Array.isArray(result)
            ? result
            : [];
        if (state.value.cardId && cards.value.some((c) => c.id === state.value.cardId)) {
          selectedCardId.value = state.value.cardId;
        } else if (
          !selectedCardId.value ||
          !cards.value.some((c) => c.id === selectedCardId.value)
        ) {
          selectedCardId.value = cards.value[0]?.id || "";
        }
      } catch (err) {
        cardsError.value = err?.message || String(err);
      } finally {
        cardsLoading.value = false;
      }
    }

    let detailSeq = 0;
    async function loadCardDetail(cardId) {
      const seq = ++detailSeq;
      detailError.value = "";
      if (!cardId || owner.status.value !== "ready") {
        selectedDetail.value = null;
        return;
      }
      detailLoading.value = true;
      try {
        const detail = await owner.call("detail", { id: cardId });
        if (seq === detailSeq) {
          selectedDetail.value = detail || null;
        }
      } catch (err) {
        if (seq === detailSeq) {
          selectedDetail.value = null;
          detailError.value = err?.message || String(err);
        }
      } finally {
        if (seq === detailSeq) {
          detailLoading.value = false;
        }
      }
    }

    watch(
      () => [owner.status.value, mode.value],
      ([status, currentMode]) => {
        if (status === "ready" && (currentMode === "persona" || currentMode === "tavern")) {
          loadCards();
        } else if (currentMode === "novel" || currentMode === "npc") {
          cards.value = [];
          selectedCardId.value = "";
          selectedDetail.value = null;
          cardsError.value = "";
          detailError.value = "";
        }
      },
      { immediate: true },
    );

    watch(
      () => [owner.status.value, mode.value, active.value, tavernScopeKey.value],
      ([status, currentMode, isActive]) => {
        if (status === "ready" && isActive && (currentMode === "tavern" || currentMode === "novel")) {
          void loadCatalogPersonas();
          if (currentMode === "novel") {
            void loadCatalogWorldbooks();
          }
        }
      },
      { immediate: true },
    );

    watch(
      () => [selectedCardId.value, owner.status.value, mode.value],
      ([cardId, status, currentMode]) => {
        if (
          status === "ready" &&
          cardId &&
          (currentMode === "persona" || currentMode === "tavern")
        ) {
          tavernForm.value.personaMode = "__default__";
          tavernForm.value.greetingIndex = 0;
          tavernForm.value.worldbookMode = "__default__";
          tavernForm.value.scriptsMode = "__default__";
          loadCardDetail(cardId);
        } else {
          selectedDetail.value = null;
        }
      },
      { immediate: true },
    );

    watch(
      () => state.value,
      (next) => {
        if (next?.mode === "novel") {
          resumeError.value = "";
          return;
        }
        if (next?.mode === "npc") {
          return;
        }
        if (next.cardId && !selectedCardId.value) {
          selectedCardId.value = next.cardId;
        }
        if (next.mode === "persona" && next.active && next.persona && !personaDirty.value) {
          personaForm.value = {
            name: String(next.persona.name || ""),
            appearance: String(next.persona.appearance || ""),
            personality: String(next.persona.personality || ""),
            voice: String(next.persona.voice || ""),
          };
        }
        if (next.mode === "tavern" && next.active && !notesDirty.value) {
          notesDraft.value = String(next.notes || "");
        }
      },
      { immediate: true, deep: true },
    );

    function fillSafeDraft() {
      if (!selectedDetail.value) return;
      personaForm.value = extractSafePersonaDraft(selectedDetail.value);
      personaDirty.value = true;
      actionError.value = "";
    }

    async function applyPersona() {
      if (busy.value) return;
      actionError.value = "";
      const confirmedName = personaForm.value.name.trim();
      if (!confirmedName) {
        actionError.value = t("personaNameRequired");
        return;
      }
      if (!selectedCardId.value) return;

      busy.value = true;
      try {
        await owner.call("apply_persona", {
          cardId: selectedCardId.value,
          persona: {
            name: confirmedName,
            appearance: personaForm.value.appearance.trim(),
            personality: personaForm.value.personality.trim(),
            voice: personaForm.value.voice.trim(),
          },
        });
        personaDirty.value = false;
        notify(t("personaApplied"), "success");
      } catch (err) {
        actionError.value = err?.message || String(err);
      } finally {
        busy.value = false;
      }
    }

    async function removePersona() {
      if (busy.value) return;
      const accepted = await confirm(t("removePersonaConfirm"), t("removePersona"));
      if (!accepted) return;

      busy.value = true;
      actionError.value = "";
      try {
        await owner.call("remove_persona", {});
        personaDirty.value = false;
        personaForm.value = { name: "", appearance: "", personality: "", voice: "" };
        notify(t("personaRemoved"), "info");
      } catch (err) {
        actionError.value = err?.message || String(err);
      } finally {
        busy.value = false;
      }
    }

    async function startTavern() {
      if (busy.value || !selectedCardId.value || !runtimeActive.value) return;
      busy.value = true;
      actionError.value = "";
      try {
        const payload = {
          cardId: selectedCardId.value,
          greetingIndex: Number(tavernForm.value.greetingIndex) || 0,
          presentationStyle: normalizePresentationStyle(tavernForm.value.presentationStyle),
        };
        if (tavernForm.value.personaMode === "__custom__") {
          payload.personaId = null;
          payload.player = {
            name: tavernForm.value.playerName.trim() || "Player",
            description: tavernForm.value.playerDescription.trim(),
          };
        } else if (
          tavernForm.value.personaMode &&
          tavernForm.value.personaMode !== "__default__"
        ) {
          payload.personaId = tavernForm.value.personaMode;
        }
        if (tavernForm.value.worldbookMode === "__none__") {
          payload.worldbookId = null;
        } else if (
          tavernForm.value.worldbookMode &&
          tavernForm.value.worldbookMode !== "__default__"
        ) {
          payload.worldbookId = tavernForm.value.worldbookMode;
        }
        if (tavernForm.value.scriptsMode === "on") {
          payload.enableCardScripts = true;
        } else if (tavernForm.value.scriptsMode === "off") {
          payload.enableCardScripts = false;
        }
        await owner.call("start_tavern", payload);
        notesDirty.value = false;
        notify(t("tavernStarted"), "success");
      } catch (err) {
        actionError.value = err?.message || String(err);
      } finally {
        busy.value = false;
      }
    }

    async function saveNotes() {
      if (busy.value) return;
      busy.value = true;
      actionError.value = "";
      try {
        await owner.call("set_notes", { notes: notesDraft.value });
        notesDirty.value = false;
        notify(t("notesSaved"), "success");
      } catch (err) {
        actionError.value = err?.message || String(err);
      } finally {
        busy.value = false;
      }
    }

    async function commitWorldbookMutation(action, payload, toastKey, toastVariant) {
      if (busy.value) return false;
      const scopeSnap = tavernScopeKey.value;
      const mutSeq = ++worldbookMutationSeq;
      const pushSnap = livePushSeq;
      busy.value = true;
      worldbookError.value = "";
      actionError.value = "";
      try {
        const nextView = await owner.call(action, payload);
        if (mutSeq !== worldbookMutationSeq || tavernScopeKey.value !== scopeSnap) return false;
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
        }
        notify(t(toastKey), toastVariant);
        return true;
      } catch (err) {
        if (mutSeq === worldbookMutationSeq && tavernScopeKey.value === scopeSnap) {
          worldbookError.value = err?.message || String(err);
        }
        return false;
      } finally {
        if (mutSeq === worldbookMutationSeq) {
          busy.value = false;
        }
      }
    }

    function applySessionLibraryWorldbook(bookId) {
      const normalizedId = bookId ? bookId : null;
      return commitWorldbookMutation(
        "bind_library_worldbook",
        { bookId: normalizedId },
        normalizedId ? "worldbookBoundToast" : "worldbookClearedToast",
        normalizedId ? "success" : "info",
      );
    }

    function uploadSessionWorldbook(book) {
      return commitWorldbookMutation("set_worldbook", { book }, "worldbookBoundToast", "success");
    }

    function clearSessionWorldbook() {
      return commitWorldbookMutation(
        "bind_library_worldbook",
        { bookId: null },
        "worldbookClearedToast",
        "info",
      );
    }

    async function runNovelWorldbookMutation(action, payload, toastKey, toastVariant) {
      if (busy.value || novelWorldbookBusy.value || mode.value !== "novel" || !novelView.value.active) {
        return false;
      }
      const scopeSnap = tavernScopeKey.value;
      const seq = ++novelWorldbookSeq;
      const pushSnap = livePushSeq;
      novelWorldbookBusy.value = true;
      novelWorldbookError.value = "";
      actionError.value = "";
      try {
        const nextView = await owner.call(action, payload);
        if (seq !== novelWorldbookSeq || tavernScopeKey.value !== scopeSnap) return false;
        if (nextView && typeof nextView === "object" && typeof nextView.mode === "string") {
          commitMutationStateReply(nextView, false, pushSnap);
        } else if (livePushSeq === pushSnap) {
          await refreshSessionState();
        }
        notify(t(toastKey), toastVariant);
        return true;
      } catch (err) {
        if (seq === novelWorldbookSeq && tavernScopeKey.value === scopeSnap) {
          novelWorldbookError.value = err?.message || String(err);
        }
        return false;
      } finally {
        if (seq === novelWorldbookSeq) {
          novelWorldbookBusy.value = false;
        }
      }
    }

    async function bindSelectedNovelLibraryWorldbook() {
      const bookId = selectedNovelLibraryWorldbookId.value.trim();
      if (!bookId) return;
      const ok = await runNovelWorldbookMutation(
        "bind_novel_worldbook",
        { bookId },
        "novelWbBoundToast",
        "success",
      );
      if (ok) {
        selectedNovelLibraryWorldbookId.value = "";
      }
    }

    function triggerNovelWorldbookUpload() {
      if (busy.value || novelWorldbookBusy.value || !novelView.value.active) return;
      novelWorldbookError.value = "";
      novelWorldbookFileInput.value?.click();
    }

    async function handleNovelWorldbookFileChange(event) {
      const file = event.target?.files?.[0];
      if (event.target) event.target.value = "";
      if (!file || busy.value || novelWorldbookBusy.value || !novelView.value.active) return;
      novelWorldbookError.value = "";
      if (file.size <= 0 || file.size > 12 * 1024 * 1024) {
        novelWorldbookError.value = t("worldbookInvalidJson");
        return;
      }
      let parsed;
      try {
        const rawText = await file.text();
        parsed = JSON.parse(rawText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          novelWorldbookError.value = t("worldbookInvalidJson");
          return;
        }
      } catch {
        novelWorldbookError.value = t("worldbookInvalidJson");
        return;
      }
      const fallbackName = String(file.name || "").replace(/\.json$/i, "").trim() || "Worldbook";
      const bookName =
        typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : fallbackName;
      await runNovelWorldbookMutation(
        "bind_novel_worldbook",
        { book: parsed, name: bookName },
        "novelWbBoundToast",
        "success",
      );
    }

    async function unbindNovelWorldbook(index) {
      if (!Number.isInteger(index) || index < 0) return;
      await runNovelWorldbookMutation(
        "unbind_novel_worldbook",
        { index },
        "novelWbUnboundToast",
        "info",
      );
    }

    async function setSessionCardScripts(enabled) {
      if (busy.value || scriptBusy.value || !runtimeActive.value) return;
      const scopeSnap = tavernScopeKey.value;
      const seq = ++scriptMutationSeq;
      const pushSnap = livePushSeq;
      scriptBusy.value = true;
      scriptError.value = "";
      scriptSuccessNotice.value = "";
      actionError.value = "";
      try {
        const nextView = await owner.call("set_card_scripts", { enabled: Boolean(enabled) });
        if (seq !== scriptMutationSeq || tavernScopeKey.value !== scopeSnap) return;
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
        }
        notify(
          enabled ? t("cardScriptsEnabledToast") : t("cardScriptsDisabledToast"),
          enabled ? "success" : "info",
        );
      } catch (err) {
        if (seq === scriptMutationSeq && tavernScopeKey.value === scopeSnap) {
          scriptError.value = err?.message || String(err);
        }
      } finally {
        if (seq === scriptMutationSeq) {
          scriptBusy.value = false;
        }
      }
    }

    async function invokeCardScriptButton(scriptId, buttonName) {
      if (busy.value || scriptBusy.value || !runtimeActive.value || !scriptId || !buttonName) return;
      const scopeSnap = tavernScopeKey.value;
      const seq = ++scriptMutationSeq;
      const pushSnap = livePushSeq;
      const btnKey = `${scriptId}\u0000${buttonName}`;
      scriptBusy.value = true;
      invokingScriptButtonKey.value = btnKey;
      scriptError.value = "";
      scriptSuccessNotice.value = "";
      actionError.value = "";
      try {
        const nextView = await owner.call("invoke_script_button", {
          scriptId,
          button: buttonName,
        });
        if (seq !== scriptMutationSeq || tavernScopeKey.value !== scopeSnap) return;
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
        }
        scriptSuccessNotice.value = t("cardScriptsButtonInvokedToast", { button: buttonName });
      } catch (err) {
        if (seq === scriptMutationSeq && tavernScopeKey.value === scopeSnap) {
          scriptError.value = err?.message || String(err);
          scriptSuccessNotice.value = "";
        }
      } finally {
        if (seq === scriptMutationSeq) {
          scriptBusy.value = false;
          invokingScriptButtonKey.value = "";
        }
      }
    }

    function headerPinTestId(id) {
      return `kt-rp-header-pin-option-${encodeURIComponent(id)}`;
    }

    function toggleHeaderPinOption(id, event) {
      const summary = sessionHeaderSummary.value;
      if (!summary || busy.value || headerPinsBusy.value || !id) return;
      if (!summary.options.some((o) => o.id === id)) return;
      const list = [...headerPinsDraft.value];
      const idx = list.indexOf(id);
      if (idx >= 0) {
        list.splice(idx, 1);
        headerPinsDraft.value = list;
        headerPinsDirty.value = true;
        headerPinsError.value = "";
        headerPinsSaved.value = false;
        headerPinsLimitReached.value = false;
      } else if (list.length < summary.maxPins) {
        list.push(id);
        headerPinsDraft.value = list;
        headerPinsDirty.value = true;
        headerPinsError.value = "";
        headerPinsSaved.value = false;
        headerPinsLimitReached.value = false;
      } else {
        if (event?.target) {
          event.target.checked = false;
        }
        headerPinsSaved.value = false;
        headerPinsLimitReached.value = true;
      }
    }

    async function saveHeaderSummaryPins() {
      const summary = sessionHeaderSummary.value;
      if (!summary || busy.value || headerPinsBusy.value) return;
      const scopeSnap = tavernScopeKey.value;
      const seq = ++headerPinsSeq;
      const pushSnap = livePushSeq;
      const optionIds = new Set(summary.options.map((o) => o.id));
      const ids = headerPinsDraft.value.filter((id) => optionIds.has(id));
      if (ids.length > summary.maxPins) {
        headerPinsLimitReached.value = true;
        headerPinsError.value = t("headerSummaryLimitReached", { max: summary.maxPins });
        return;
      }
      headerPinsBusy.value = true;
      headerPinsError.value = "";
      headerPinsSaved.value = false;
      headerPinsLimitReached.value = false;
      actionError.value = "";
      try {
        const nextView = await owner.call("set_header_pins", { ids });
        if (seq !== headerPinsSeq || tavernScopeKey.value !== scopeSnap) return;
        headerPinsDirty.value = false;
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
        }
        headerPinsSaved.value = true;
      } catch (err) {
        if (seq === headerPinsSeq && tavernScopeKey.value === scopeSnap) {
          headerPinsError.value = err?.message || String(err);
          headerPinsSaved.value = false;
        }
      } finally {
        if (seq === headerPinsSeq) {
          headerPinsBusy.value = false;
        }
      }
    }

    async function resumePendingScene() {
      const pending = novelView.value.pendingScene;
      if (!pending || busy.value || resumingScene.value) return;
      const pushSnap = livePushSeq;
      resumingScene.value = true;
      resumeError.value = "";
      try {
        const nextView = await owner.call("resume_scene", { scene: pending.number });
        if (nextView && typeof nextView === "object" && typeof nextView.mode === "string") {
          commitMutationStateReply(nextView, false, pushSnap);
        } else if (livePushSeq === pushSnap) {
          await refreshSessionState();
        }
        notify(t("novelResumeSentToast", { number: pending.number }), "info");
      } catch (err) {
        resumeError.value = err?.message || String(err);
      } finally {
        resumingScene.value = false;
      }
    }

    async function runScopedSessionAction({
      action,
      payload,
      allowedModes,
      requireRuntimeActive,
      busyRef,
      seqCounter,
      errorRef,
      warnWhenNotStarted,
    }) {
      if (busy.value || busyRef.value || !active.value) return false;
      if (!allowedModes.includes(mode.value)) return false;
      if (requireRuntimeActive && !runtimeActive.value) return false;
      const scopeSnap = tavernScopeKey.value;
      const seq = ++seqCounter.value;
      const pushSnap = livePushSeq;
      busyRef.value = true;
      errorRef.value = "";
      if (warnWhenNotStarted && errorRef !== actionError) {
        actionError.value = "";
      }
      try {
        const nextView = await owner.call(action, payload);
        if (seq !== seqCounter.value || tavernScopeKey.value !== scopeSnap) return false;
        if (nextView && typeof nextView === "object") {
          if (typeof nextView.mode === "string") {
            commitMutationStateReply(nextView, false, pushSnap);
          } else if (livePushSeq === pushSnap) {
            await refreshSessionState();
          }
          if (warnWhenNotStarted && nextView.started === false) {
            const msg = t("tavernActionNotStarted");
            errorRef.value = msg;
            actionError.value = msg;
            return false;
          }
        }
        return true;
      } catch (err) {
        if (seq === seqCounter.value && tavernScopeKey.value === scopeSnap) {
          errorRef.value = err?.message || String(err);
        }
        return false;
      } finally {
        if (seq === seqCounter.value) {
          busyRef.value = false;
        }
      }
    }

    async function triggerTavernBranchAction(actionName) {
      if (greetingSwipeBusy.value) return;
      await runScopedSessionAction({
        action: actionName,
        payload: {},
        allowedModes: ["tavern"],
        requireRuntimeActive: true,
        busyRef: branchActionBusy,
        seqCounter: branchActionSeq,
        errorRef: actionError,
        warnWhenNotStarted: actionName === "continue_tavern",
      });
    }

    function continueTavern() {
      void triggerTavernBranchAction("continue_tavern");
    }

    function swipeTavern() {
      void triggerTavernBranchAction("swipe_tavern");
    }

    async function swipeGreeting(direction) {
      if (direction !== "prev" && direction !== "next") return;
      if (!canSwipeGreeting.value || branchActionBusy.value) return;
      await runScopedSessionAction({
        action: "swipe_greeting",
        payload: { direction },
        allowedModes: ["tavern"],
        requireRuntimeActive: true,
        busyRef: greetingSwipeBusy,
        seqCounter: greetingSwipeSeq,
        errorRef: actionError,
        warnWhenNotStarted: false,
      });
    }

    async function runBooleanSettingToggle({
      action,
      enabled,
      allowedModes,
      busyRef,
      seqCounter,
    }) {
      await runScopedSessionAction({
        action,
        payload: { enabled },
        allowedModes,
        requireRuntimeActive: false,
        busyRef,
        seqCounter,
        errorRef: actionError,
        warnWhenNotStarted: false,
      });
    }

    function toggleQuickReplyAddForm() {
      quickReplyError.value = "";
      quickReplyFormOpen.value = !quickReplyFormOpen.value;
    }

    async function sendQuickReply(item) {
      const text = typeof item?.text === "string" ? item.text : "";
      if (!text.trim() || branchActionBusy.value || greetingSwipeBusy.value) return;
      await runScopedSessionAction({
        action: "send_quick_reply",
        payload: { text },
        allowedModes: ["tavern"],
        requireRuntimeActive: true,
        busyRef: quickReplyBusy,
        seqCounter: quickReplySeq,
        errorRef: quickReplyError,
        warnWhenNotStarted: true,
      });
    }

    async function saveQuickReply() {
      const label = quickReplyLabelDraft.value.trim();
      const text = quickReplyTextDraft.value.trim();
      if (!label || !text) return;
      const ok = await runScopedSessionAction({
        action: "save_quick_reply",
        payload: { label, text },
        allowedModes: ["tavern"],
        requireRuntimeActive: false,
        busyRef: quickReplyBusy,
        seqCounter: quickReplySeq,
        errorRef: quickReplyError,
        warnWhenNotStarted: false,
      });
      if (ok) {
        quickReplyLabelDraft.value = "";
        quickReplyTextDraft.value = "";
        quickReplyFormOpen.value = false;
        notify(t("quickReplySavedToast"), "success");
      }
    }

    async function deleteQuickReply(id) {
      if (typeof id !== "string" || !id.trim()) return;
      await runScopedSessionAction({
        action: "delete_quick_reply",
        payload: { id },
        allowedModes: ["tavern"],
        requireRuntimeActive: false,
        busyRef: quickReplyBusy,
        seqCounter: quickReplySeq,
        errorRef: quickReplyError,
        warnWhenNotStarted: false,
      });
    }

    async function addTavernGuest() {
      const cardId = selectedTavernGuestCardId.value.trim();
      if (!cardId) return;
      const context = guestEntryContextDraft.value.trim();
      const ok = await runScopedSessionAction({
        action: "add_tavern_guest",
        payload: { cardId, context },
        allowedModes: ["tavern"],
        requireRuntimeActive: false,
        busyRef: tavernGuestBusy,
        seqCounter: tavernGuestSeq,
        errorRef: tavernGuestError,
        warnWhenNotStarted: false,
      });
      if (ok) {
        selectedTavernGuestCardId.value = "";
        guestEntryContextDraft.value = "";
        notify(t("tavernGuestAddedToast"), "success");
      }
    }

    async function removeTavernGuest(cardId) {
      if (typeof cardId !== "string" || !cardId.trim()) return;
      await runScopedSessionAction({
        action: "remove_tavern_guest",
        payload: { cardId },
        allowedModes: ["tavern"],
        requireRuntimeActive: false,
        busyRef: tavernGuestBusy,
        seqCounter: tavernGuestSeq,
        errorRef: tavernGuestError,
        warnWhenNotStarted: false,
      });
    }

    async function triggerTavernSpeaker(cardId) {
      if (branchActionBusy.value || greetingSwipeBusy.value) return;
      const normalizedCardId = typeof cardId === "string" && cardId.trim() ? cardId.trim() : null;
      await runScopedSessionAction({
        action: "trigger_tavern_speaker",
        payload: { cardId: normalizedCardId },
        allowedModes: ["tavern"],
        requireRuntimeActive: true,
        busyRef: tavernGuestBusy,
        seqCounter: tavernGuestSeq,
        errorRef: tavernGuestError,
        warnWhenNotStarted: true,
      });
    }

    async function exportTavernJsonl() {
      if (busy.value || tavernJsonlBusy.value || mode.value !== "tavern" || !active.value) return;
      const scopeSnap = tavernScopeKey.value;
      const seq = ++tavernJsonlSeq;
      tavernJsonlBusy.value = true;
      tavernJsonlError.value = "";
      try {
        const res = await owner.call("export_tavern_jsonl", {});
        if (seq !== tavernJsonlSeq || tavernScopeKey.value !== scopeSnap) return;
        if (!res || typeof res !== "object" || typeof res.content !== "string") {
          throw new Error("Invalid tavern JSONL export response");
        }
        const rawFilename =
          (typeof res.filename === "string" && res.filename.trim()) ||
          state.value?.name ||
          "tavern-chat";
        const baseName = sanitizeDownloadFilename(
          rawFilename.replace(/\.jsonl$/i, ""),
          "json",
        ).replace(/\.json$/i, ".jsonl");
        const blob = new Blob([res.content], { type: "application/jsonl;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        try {
          const link = document.createElement("a");
          link.href = url;
          link.download = baseName;
          link.style.display = "none";
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        notify(
          t("tavernJsonlExportToast", {
            filename: baseName,
            count: Number(res.messageCount) || 0,
            path: typeof res.path === "string" && res.path.trim() ? res.path : "",
          }),
          "success",
        );
      } catch (err) {
        if (seq === tavernJsonlSeq && tavernScopeKey.value === scopeSnap) {
          tavernJsonlError.value = err?.message || String(err);
        }
      } finally {
        if (seq === tavernJsonlSeq) {
          tavernJsonlBusy.value = false;
        }
      }
    }

    function triggerTavernJsonlImport() {
      if (!canImportTavernJsonl.value || busy.value || tavernJsonlBusy.value) return;
      tavernJsonlError.value = "";
      tavernJsonlInput.value?.click();
    }

    async function handleTavernJsonlFileChange(event) {
      const file = event.target?.files?.[0];
      if (event.target) event.target.value = "";
      if (!file || busy.value || tavernJsonlBusy.value || !canImportTavernJsonl.value) return;
      tavernJsonlError.value = "";
      if (file.size <= 0 || file.size > 16 * 1024 * 1024) {
        tavernJsonlError.value = t("tavernJsonlInvalidFile");
        return;
      }
      let content = "";
      try {
        content = await file.text();
      } catch {
        tavernJsonlError.value = t("tavernJsonlInvalidFile");
        return;
      }
      if (!content.trim()) {
        tavernJsonlError.value = t("tavernJsonlInvalidFile");
        return;
      }
      const scopeSnap = tavernScopeKey.value;
      const seq = ++tavernJsonlSeq;
      const pushSnap = livePushSeq;
      tavernJsonlBusy.value = true;
      try {
        const nextView = await owner.call("import_tavern_jsonl", { content });
        if (seq !== tavernJsonlSeq || tavernScopeKey.value !== scopeSnap) return;
        if (nextView && typeof nextView === "object" && typeof nextView.mode === "string") {
          commitMutationStateReply(nextView, false, pushSnap);
        } else if (livePushSeq === pushSnap) {
          await refreshSessionState();
        }
        notify(
          t("tavernJsonlImportToast", {
            count: Number(nextView?.importedCount) || 0,
          }),
          "success",
        );
      } catch (err) {
        if (seq === tavernJsonlSeq && tavernScopeKey.value === scopeSnap) {
          tavernJsonlError.value = err?.message || String(err);
        }
      } finally {
        if (seq === tavernJsonlSeq) {
          tavernJsonlBusy.value = false;
        }
      }
    }

    async function openTavernWebPanel() {
      if (
        busy.value ||
        webAppOpening.value ||
        !active.value ||
        mode.value !== "tavern" ||
        !state.value?.webPanel
      ) {
        return;
      }
      const scopeSnap = tavernScopeKey.value;
      const seq = ++webAppSeq;
      webAppOpening.value = true;
      webAppNotice.value = "";
      try {
        const result = await requestOpenCardWebApp(owner, t);
        if (seq !== webAppSeq || tavernScopeKey.value !== scopeSnap) return;
        webAppNotice.value = result.message;
        notify(result.message, result.opened ? "success" : "info");
      } finally {
        if (seq === webAppSeq) {
          webAppOpening.value = false;
        }
      }
    }

    async function toggleStoryChoices() {
      await runBooleanSettingToggle({
        action: "set_story_choices",
        enabled: !enableStoryChoices.value,
        allowedModes: ["tavern", "novel"],
        busyRef: storyChoicesBusy,
        seqCounter: storyChoicesSeq,
      });
    }

    async function toggleChatStatusWidget() {
      await runBooleanSettingToggle({
        action: "set_chat_status_widget",
        enabled: !enableChatStatusWidget.value,
        allowedModes: ["tavern"],
        busyRef: chatStatusWidgetBusy,
        seqCounter: chatStatusWidgetSeq,
      });
    }

    async function toggleDefaultStatusFields() {
      await runBooleanSettingToggle({
        action: "set_default_status_fields",
        enabled: !useDefaultStatusFields.value,
        allowedModes: ["tavern"],
        busyRef: defaultStatusBusy,
        seqCounter: defaultStatusSeq,
      });
    }

    async function toggleDisplayRegex() {
      if (busy.value || displayRegexBusy.value || !active.value) return;
      if (mode.value !== "tavern" && mode.value !== "novel") return;
      const scopeSnap = tavernScopeKey.value;
      const seq = ++displayRegexSeq;
      const pushSnap = livePushSeq;
      displayRegexBusy.value = true;
      actionError.value = "";
      try {
        const nextView = await owner.call("set_display_regex", {
          enabled: !sessionApplyDisplayRegex.value,
        });
        if (seq !== displayRegexSeq || tavernScopeKey.value !== scopeSnap) return;
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
        }
      } catch (err) {
        if (seq === displayRegexSeq && tavernScopeKey.value === scopeSnap) {
          actionError.value = err?.message || String(err);
        }
      } finally {
        if (seq === displayRegexSeq) {
          displayRegexBusy.value = false;
        }
      }
    }

    function presentationStyleLabel(styleKey) {
      return formatPresentationStyleLabel(t, styleKey);
    }

    function onTavernSetupPlayerInput() {
      if (tavernForm.value.personaMode !== "__custom__") {
        tavernForm.value.personaMode = "__custom__";
      }
    }

    async function setPresentationStyle(nextStyle) {
      const normalized = normalizePresentationStyle(nextStyle);
      if (busy.value || presentationStyleBusy.value || !active.value) return;
      if (mode.value !== "tavern" && mode.value !== "novel") return;
      if (normalized === sessionPresentationStyle.value) return;
      const scopeSnap = tavernScopeKey.value;
      const seq = ++presentationStyleSeq;
      const pushSnap = livePushSeq;
      presentationStyleBusy.value = true;
      actionError.value = "";
      try {
        const nextView = await owner.call("set_presentation_style", {
          style: normalized,
        });
        if (seq !== presentationStyleSeq || tavernScopeKey.value !== scopeSnap) return;
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
        }
      } catch (err) {
        if (seq === presentationStyleSeq && tavernScopeKey.value === scopeSnap) {
          actionError.value = err?.message || String(err);
        }
      } finally {
        if (seq === presentationStyleSeq) {
          presentationStyleBusy.value = false;
        }
      }
    }

    async function applySessionPersona(args) {
      if (busy.value || sessionPersonaBusy.value || !active.value) return;
      if (mode.value !== "tavern" && mode.value !== "novel") return;
      const scopeSnap = tavernScopeKey.value;
      const seq = ++sessionPersonaSeq;
      const pushSnap = livePushSeq;
      sessionPersonaBusy.value = true;
      actionError.value = "";
      try {
        const nextView = await owner.call("set_player_persona", args);
        if (seq !== sessionPersonaSeq || tavernScopeKey.value !== scopeSnap) return;
        if (nextView && typeof nextView === "object") {
          commitMutationStateReply(nextView, false, pushSnap);
          sessionPersonaCommitSeq.value += 1;
        }
        notify(t("sessionPersonaSavedToast"), "success");
      } catch (err) {
        if (seq === sessionPersonaSeq && tavernScopeKey.value === scopeSnap) {
          actionError.value = err?.message || String(err);
        }
      } finally {
        if (seq === sessionPersonaSeq) {
          sessionPersonaBusy.value = false;
        }
      }
    }

    function tryOpenTabTarget(target) {
      if (typeof openTab !== "function") return false;
      try {
        return openTab(target) !== false;
      } catch {
        return false;
      }
    }

    function openLibrarySettings() {
      if (
        tryOpenTabTarget({
          kind: "settings",
          id: "settings",
          section: "ext:kohaku-roleplay/library",
        })
      ) {
        libraryNavUnavailable.value = false;
        return true;
      }
      libraryNavUnavailable.value = true;
      notify(t("openLibraryUnavailable"), "info");
      return false;
    }

    function openLibraryTab() {
      if (tryOpenTabTarget("kohaku-roleplay/studio")) {
        libraryNavUnavailable.value = false;
        return true;
      }
      return openLibrarySettings();
    }

    function openWorldbooksTab() {
      if (tryOpenTabTarget("kohaku-roleplay/worldbooks")) return true;
      return openLibraryTab();
    }

    function openPresetsTab() {
      if (tryOpenTabTarget("kohaku-roleplay/presets")) return true;
      return openLibraryTab();
    }

    function openNovelReaderTab() {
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

    return {
      owner,
      t,
      overlayHostId,
      state,
      mode,
      active,
      runtimeActive,
      cards,
      cardsLoading,
      cardsError,
      selectedCardId,
      selectedCardSummary,
      activeCardSummary,
      selectedCardDefaultWorldbook,
      selectedDetail,
      detailLoading,
      detailError,
      catalogWorldbooks,
      catalogCardScriptsDefault,
      catalogLoading,
      greetings,
      personaForm,
      personaDirty,
      tavernForm,
      notesDraft,
      notesDirty,
      worldbookError,
      tavernStateFields,
      tavernScopeKey,
      memoryScopeKey,
      mvuTelemetryRefreshKey,
      saveMvuSelection,
      fetchMvuTree,
      editMvuValue,
      rollbackMvu,
      setMvuSettings,
      retryMvuFork,
      fetchPromptTelemetry,
      saveAuthorNote,
      upsertObjective,
      deleteObjective,
      sessionPresetRevision,
      callPresetAction,
      refreshSessionState,
      fetchMemoryTables,
      initDefaultMemoryTables,
      saveMemoryTableSchema,
      mutateMemoryRows,
      setMemoryTableSettings,
      retryMemoryFork,
      archiveMemoryRow,
      chooseNativeOption,
      sessionCardScripts,
      runnableScriptButtonGroups,
      runnableScriptButtonTotal,
      cardScriptIssueLabel,
      scriptBusy,
      scriptError,
      scriptSuccessNotice,
      scriptFloatingExpanded,
      invokingScriptButtonKey,
      setSessionCardScripts,
      invokeCardScriptButton,
      sessionHeaderSummary,
      headerPinsDraft,
      headerPinsDirty,
      headerPinsBusy,
      headerPinsError,
      headerPinsSaved,
      headerPinsLimitReached,
      panelMoreExpanded,
      libraryNavUnavailable,
      headerPinTestId,
      toggleHeaderPinOption,
      saveHeaderSummaryPins,
      resumingScene,
      resumeError,
      enableStoryChoices,
      effectiveStoryChoices,
      branchActionBusy,
      canContinueTavern,
      canSwipeTavern,
      continueTavern,
      swipeTavern,
      greetingSwipeBusy,
      canSwipeGreeting,
      greetingCounterLabel,
      swipeGreeting,
      tavernQuickReplies,
      quickReplyBusy,
      quickReplyFormOpen,
      quickReplyLabelDraft,
      quickReplyTextDraft,
      quickReplyError,
      toggleQuickReplyAddForm,
      sendQuickReply,
      saveQuickReply,
      deleteQuickReply,
      tavernGuests,
      availableTavernGuestCards,
      selectedTavernGuestCardId,
      guestEntryContextDraft,
      tavernGuestBusy,
      tavernGuestError,
      addTavernGuest,
      removeTavernGuest,
      triggerTavernSpeaker,
      tavernJsonlBusy,
      tavernJsonlInput,
      tavernJsonlError,
      canImportTavernJsonl,
      exportTavernJsonl,
      triggerTavernJsonlImport,
      handleTavernJsonlFileChange,
      webAppOpening,
      webAppNotice,
      openTavernWebPanel,
      sessionPresentationStyle,
      presentationStyleOptions: PRESENTATION_STYLES,
      presentationStyleLabel,
      presentationStyleBusy,
      setPresentationStyle,
      enableChatStatusWidget,
      chatStatusWidgetBusy,
      toggleChatStatusWidget,
      useDefaultStatusFields,
      usingDefaultStatusFields,
      defaultStatusFieldsEligible,
      defaultStatusBusy,
      toggleDefaultStatusFields,
      storyChoicesBusy,
      toggleStoryChoices,
      catalogPersonas,
      tavernSetupEffectiveDefaultPersona,
      onTavernSetupPlayerInput,
      canSwitchSessionPersona,
      sessionPlayerPersonaId,
      sessionPlayerName,
      sessionPlayerDescription,
      sessionPersonaBusy,
      sessionPersonaCommitSeq,
      applySessionPersona,
      loadCatalogPersonas,
      sessionApplyDisplayRegex,
      sessionDisplayRegexCount,
      sessionDisplayPreview,
      displayPreviewParagraphs,
      displayPreviewExpanded,
      displayRegexBusy,
      toggleDisplayRegex,
      novelView,
      novelLatestFormattedEmpty,
      novelLatestDisplayProse,
      formatNovelActorsList,
      selectedNovelLibraryWorldbookId,
      novelWorldbookFileInput,
      novelWorldbookBusy,
      novelWorldbookError,
      bindSelectedNovelLibraryWorldbook,
      triggerNovelWorldbookUpload,
      handleNovelWorldbookFileChange,
      unbindNovelWorldbook,
      busy,
      actionError,
      loadCards,
      loadCatalogWorldbooks,
      fillSafeDraft,
      applyPersona,
      removePersona,
      startTavern,
      saveNotes,
      applySessionLibraryWorldbook,
      uploadSessionWorldbook,
      clearSessionWorldbook,
      resumePendingScene,
      openLibraryTab,
      openWorldbooksTab,
      openPresetsTab,
      openNovelReaderTab,
      openLibrarySettings,
    };
  },
  template: `
    <div class="ktrp-panel" :aria-busy="busy" data-testid="kt-rp-panel">
      <header class="ktrp-panel-head">
        <div class="ktrp-panel-actions">
          <ActionButton
            size="sm"
            variant="ghost"
            icon="i-carbon-notebook"
            :disabled="libraryNavUnavailable"
            :title="libraryNavUnavailable ? t('openLibraryUnavailable') : undefined"
            data-testid="kt-rp-open-worldbooks-btn"
            @click="openWorldbooksTab"
          >
            {{ t('openWorldbookLibraryBtn') }}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="ghost"
            icon="i-carbon-sliders"
            :disabled="libraryNavUnavailable"
            :title="libraryNavUnavailable ? t('openLibraryUnavailable') : undefined"
            data-testid="kt-rp-open-presets-btn"
            @click="openPresetsTab"
          >
            {{ t('openPresetLibraryBtn') }}
          </ActionButton>
          <ActionButton
            size="sm"
            variant="ghost"
            icon="i-carbon-book"
            :disabled="libraryNavUnavailable"
            :title="libraryNavUnavailable ? t('openLibraryUnavailable') : undefined"
            data-testid="kt-rp-open-library-btn"
            @click="openLibraryTab"
          >
            {{ t('openLibrary') }}
          </ActionButton>
        </div>
      </header>

      <div
        v-if="owner.status.value === 'error' || owner.status.value === 'absent'"
        class="ktrp-banner ktrp-banner--error"
        role="alert"
        data-testid="kt-rp-panel-error"
      >
        <span>{{ t('loadFailed') }} <small v-if="owner.error.value">{{ owner.error.value }}</small></span>
        <ActionButton size="sm" @click="refreshSessionState()">{{ t('retry') }}</ActionButton>
      </div>

      <p v-else-if="owner.status.value !== 'ready'" class="ktrp-muted" role="status" data-testid="kt-rp-panel-loading">
        {{ t('loading') }}
      </p>

      <template v-else>
        <div
          v-if="actionError"
          class="ktrp-banner ktrp-banner--error"
          role="alert"
          data-testid="kt-rp-panel-action-error"
        >
          <span>{{ actionError }}</span>
          <ActionButton size="sm" @click="actionError = ''">{{ t('retry') }}</ActionButton>
        </div>

        <div
          v-if="!runtimeActive"
          class="ktrp-banner ktrp-banner--warn ktrp-dormant-banner"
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

        <!-- NPC MODE: Perspective-isolated actor node; no card library or persona controls -->
        <section v-if="mode === 'npc'" class="ktrp-stack" data-testid="kt-rp-npc-view">
          <div class="ktrp-banner ktrp-banner--info">
            <div>
              <strong>{{ t('npcModeTitle') }}</strong>
              <p class="ktrp-muted">{{ t('npcModeNotice') }}</p>
            </div>
          </div>
        </section>

        <!-- NOVEL MODE: Strict reader/player projection only -->
        <section v-else-if="mode === 'novel'" class="ktrp-stack" data-testid="kt-rp-novel-view">
          <div class="ktrp-banner ktrp-banner--info">
            <div>
              <strong>{{ novelView.title || t('novelProjectionTitle') }}</strong>
              <p class="ktrp-muted">{{ t('novelProjectionNotice') }}</p>
            </div>
            <ActionButton
              v-if="novelView.active"
              size="sm"
              variant="primary"
              icon="i-carbon-book"
              data-testid="kt-rp-dock-open-reader-btn"
              @click="openNovelReaderTab"
            >
              {{ t('novelOpenReaderBtn') }}
            </ActionButton>
          </div>

          <div v-if="!novelView.active" class="ktrp-empty" data-testid="kt-rp-novel-inactive">
            {{ novelView.blockedReason || t('novelPendingIntegration') }}
          </div>
          <template v-else>
            <div class="ktrp-stat-row">
              <span class="ktrp-chip">{{ t('novelSceneCompleted', { count: novelView.sceneNumber }) }}</span>
              <span class="ktrp-chip">
                {{
                  novelView.playerMode === 'director'
                    ? t('novelModeDirectorBadge')
                    : t('novelModeProtagonistBadge')
                }}
              </span>
              <span v-if="novelView.narrator" class="ktrp-chip ktrp-chip--accent" data-testid="kt-rp-novel-narrator-badge">
                <img
                  v-if="novelView.narrator.portraitUrl"
                  :src="novelView.narrator.portraitUrl"
                  :alt="novelView.narrator.name"
                  class="ktrp-chip-avatar"
                />
                <span>
                  {{
                    novelView.narrator.isDefault
                      ? t('novelDefaultNarratorBadge', { name: novelView.narrator.name })
                      : t('novelNarratorBadge', { name: novelView.narrator.name })
                  }}
                </span>
              </span>
              <span v-else class="ktrp-chip" data-testid="kt-rp-novel-narrator-badge">
                {{ t('novelNoNarratorBadge') }}
              </span>
              <span v-if="novelView.style" class="ktrp-chip ktrp-chip--accent" data-testid="kt-rp-novel-style-badge">
                {{ t('novelStyleCardBadge', { name: novelView.style.name }) }}
              </span>
              <span v-if="novelView.pendingScene" class="ktrp-chip ktrp-chip--accent">
                {{ t('novelScenePending', { number: novelView.pendingScene.number }) }}
              </span>
              <ActionButton
                size="sm"
                :variant="enableStoryChoices ? 'secondary' : 'ghost'"
                :aria-pressed="String(enableStoryChoices)"
                :disabled="busy || storyChoicesBusy"
                :title="
                  enableStoryChoices && sessionPresentationStyle === 'prose'
                    ? t('presentationStyleProseChoicesPaused')
                    : ''
                "
                data-testid="kt-rp-dock-story-choices-toggle"
                @click="toggleStoryChoices"
              >
                {{
                  enableStoryChoices && sessionPresentationStyle === 'prose'
                    ? t('storyChoicesPausedStatus')
                    : enableStoryChoices
                      ? t('storyChoicesStatusOn')
                      : t('storyChoicesStatusOff')
                }}
              </ActionButton>
              <ActionButton
                v-if="sessionDisplayRegexCount > 0"
                size="sm"
                :variant="sessionApplyDisplayRegex ? 'secondary' : 'ghost'"
                :aria-pressed="String(sessionApplyDisplayRegex)"
                :disabled="busy || displayRegexBusy"
                data-testid="kt-rp-dock-display-regex-toggle"
                @click="toggleDisplayRegex"
              >
                {{
                  sessionApplyDisplayRegex
                    ? t('displayRegexStatusOn', { count: sessionDisplayRegexCount })
                    : t('displayRegexStatusOff', { count: sessionDisplayRegexCount })
                }}
              </ActionButton>
            </div>

            <DockPersonaStyleBar
              id-prefix="novel"
              :scope-key="tavernScopeKey"
              :active="active"
              :presentation-style="sessionPresentationStyle"
              :enable-story-choices="enableStoryChoices"
              :can-switch-persona="canSwitchSessionPersona"
              :player-persona-id="sessionPlayerPersonaId"
              :player-name="sessionPlayerName"
              :player-description="sessionPlayerDescription"
              :catalog-personas="catalogPersonas"
              :busy="busy"
              :style-busy="presentationStyleBusy"
              :persona-busy="sessionPersonaBusy"
              :persona-commit-seq="sessionPersonaCommitSeq"
              @select-style="setPresentationStyle"
              @load-personas="loadCatalogPersonas"
              @apply-persona="applySessionPersona"
            />

            <div
              v-if="novelView.premise || novelView.sheetHint"
              class="ktrp-card-box"
              data-testid="kt-rp-novel-premise-card"
            >
              <template v-if="novelView.premise">
                <div class="ktrp-box-head">{{ t('novelPremiseTitle') }}</div>
                <p class="ktrp-muted ktrp-pre">{{ novelView.premise }}</p>
              </template>
              <template v-if="novelView.sheetHint">
                <div class="ktrp-box-head">{{ t('novelSheetHintLabel') }}</div>
                <p class="ktrp-muted ktrp-pre">{{ novelView.sheetHint }}</p>
              </template>
            </div>

            <div class="ktrp-card-box" data-testid="kt-rp-novel-worldbooks-card">
              <div class="ktrp-box-head">
                {{ t('novelWorldbooksTitle', { count: novelView.worldbooks.length }) }}
              </div>
              <div v-if="novelView.worldbooks.length" class="ktrp-chip-row">
                <span
                  v-for="(wb, wbIdx) in novelView.worldbooks"
                  :key="wb.id + ':' + wbIdx"
                  class="ktrp-chip"
                >
                  <span>{{ wb.name }} ({{ wb.entries }})</span>
                  <button
                    type="button"
                    class="ktrp-chip-x"
                    :disabled="busy || novelWorldbookBusy"
                    :aria-label="t('novelWbUnbindBtn')"
                    :title="t('novelWbUnbindBtn')"
                    data-testid="kt-rp-novel-wb-unbind-btn"
                    :data-worldbook-index="wbIdx"
                    @click="unbindNovelWorldbook(wbIdx)"
                  >
                    · {{ t('novelWbUnbindBtn') }}
                  </button>
                </span>
              </div>
              <p v-else class="ktrp-muted">{{ t('novelNoWorldbooks') }}</p>
              <div class="ktrp-stack" data-testid="kt-rp-novel-worldbooks-manage">
                <div class="ktrp-row-between">
                  <select
                    v-model="selectedNovelLibraryWorldbookId"
                    class="ktrp-select"
                    :disabled="busy || novelWorldbookBusy || catalogLoading"
                    data-testid="kt-rp-novel-wb-bind-select"
                  >
                    <option value="">{{ t('novelWbBindSelectPlaceholder') }}</option>
                    <option v-for="wb in catalogWorldbooks" :key="wb.id" :value="wb.id">
                      {{ wb.name }}
                    </option>
                  </select>
                  <ActionButton
                    size="sm"
                    variant="secondary"
                    :disabled="busy || novelWorldbookBusy || !selectedNovelLibraryWorldbookId"
                    data-testid="kt-rp-novel-wb-bind-btn"
                    @click="bindSelectedNovelLibraryWorldbook"
                  >
                    {{ t('novelWbBindBtn') }}
                  </ActionButton>
                </div>
                <div class="ktrp-inline-actions">
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    :disabled="busy || novelWorldbookBusy"
                    data-testid="kt-rp-novel-wb-upload-btn"
                    @click="triggerNovelWorldbookUpload"
                  >
                    {{ t('novelWbUploadBtn') }}
                  </ActionButton>
                  <input
                    ref="novelWorldbookFileInput"
                    type="file"
                    accept=".json,application/json"
                    hidden
                    tabindex="-1"
                    :disabled="busy || novelWorldbookBusy"
                    data-testid="kt-rp-novel-wb-upload-input"
                    @change="handleNovelWorldbookFileChange"
                  />
                </div>
              </div>
              <p
                v-if="novelWorldbookError"
                class="ktrp-error-inline"
                role="alert"
                data-testid="kt-rp-novel-wb-error"
              >
                {{ novelWorldbookError }}
              </p>
            </div>

            <div v-if="novelView.pendingScene" class="ktrp-card-box" data-testid="kt-rp-novel-pending">
              <div class="ktrp-row-between">
                <p class="ktrp-muted">
                  {{ t('novelScenePending', { number: novelView.pendingScene.number }) }}
                </p>
                <ActionButton
                  size="sm"
                  :disabled="busy || resumingScene"
                  data-testid="kt-rp-novel-resume-btn"
                  @click="resumePendingScene"
                >
                  {{ resumingScene ? t('novelResumingBtn') : t('novelResumeBtn') }}
                </ActionButton>
              </div>
              <p v-if="novelView.pendingScene.waiting.length" class="ktrp-muted">
                {{ t('novelWaitingActors', { actors: formatNovelActorsList(novelView.pendingScene.waiting) }) }}
              </p>
              <p v-if="novelView.pendingScene.reported.length" class="ktrp-muted">
                {{ t('novelReportedActors', { actors: formatNovelActorsList(novelView.pendingScene.reported) }) }}
              </p>
              <p class="ktrp-muted">{{ t('novelResumeHint') }}</p>
              <div
                v-if="resumeError"
                class="ktrp-banner ktrp-banner--error"
                role="alert"
                data-testid="kt-rp-novel-resume-error"
              >
                <span>{{ resumeError }}</span>
              </div>
            </div>

            <div class="ktrp-field-block">
              <h4>{{ t('novelCastTitle') }}</h4>
              <div v-if="!novelView.cast.length" class="ktrp-empty">{{ t('novelNoCast') }}</div>
              <div v-else class="ktrp-cast-list">
                <div
                  v-for="actor in novelView.cast"
                  :key="actor.actor"
                  class="ktrp-cast-item ktrp-stack"
                  :data-testid="'kt-rp-novel-cast-' + actor.actor"
                >
                  <CharacterSheetView
                    :actor="actor"
                    :show-private="false"
                    :show-memory="false"
                    :allow-upload-portrait="false"
                    :allow-save-to-library="false"
                    compact
                    :test-id-prefix="'kt-rp-novel-cast-sheet-' + actor.actor"
                  />
                </div>
              </div>
            </div>

            <PresetControls
              :key="'novel-preset:' + tavernScopeKey"
              :preset="state.preset || null"
              :preset-revision="sessionPresetRevision"
              :isolation="state.isolation || null"
              :provider-capabilities="state.providerCapabilities || null"
              :call-action="callPresetAction"
              :refresh-session="refreshSessionState"
              :disabled="busy"
            />

            <DirectorControls
              :key="'novel-dir:' + tavernScopeKey"
              :author-note="state.authorNote || null"
              :objectives="state.objectives || []"
              :save-author-note="saveAuthorNote"
              :upsert-objective="upsertObjective"
              :delete-objective="deleteObjective"
              :disabled="busy"
            />

            <MemoryTablesPanel
              :key="'novel-mem:' + memoryScopeKey"
              :scope-key="memoryScopeKey"
              :summary="state.memoryTablesSummary || null"
              :catalog-worldbooks="catalogWorldbooks"
              :fetch-tables="fetchMemoryTables"
              :init-default-tables="initDefaultMemoryTables"
              :save-table-schema="saveMemoryTableSchema"
              :mutate-rows="mutateMemoryRows"
              :set-settings="setMemoryTableSettings"
              :retry-fork="retryMemoryFork"
              :archive-row="archiveMemoryRow"
              :on-library-mutated="loadCatalogWorldbooks"
              :disabled="busy"
              :runtime-active="runtimeActive"
            />

            <TelemetryPanel
              :key="'novel-tel:' + tavernScopeKey"
              :summary="state.telemetrySummary || null"
              :isolation="state.isolation || null"
              :provider-capabilities="state.providerCapabilities || null"
              :fetch-telemetry="fetchPromptTelemetry"
              :disabled="busy"
            />

            <div
              v-if="novelLatestDisplayProse || novelLatestFormattedEmpty"
              class="ktrp-field-block"
              data-testid="kt-rp-novel-latest-prose"
            >
              <h4>{{ t('novelLatestChapterTitle') }}</h4>
              <p
                v-if="novelLatestFormattedEmpty"
                class="ktrp-quote-box ktrp-muted"
                data-testid="kt-rp-novel-latest-prose-empty"
              >{{ t('displayRegexEmptyOutput') }}</p>
              <p v-else class="ktrp-quote-box ktrp-pre">{{ novelLatestDisplayProse }}</p>
            </div>
          </template>
        </section>

        <!-- TAVERN MODE (active) -->
        <section v-else-if="mode === 'tavern' && active" class="ktrp-stack" data-testid="kt-rp-tavern-active">
          <div class="ktrp-active-card">
            <PortraitFrame
              :card-id="state.cardId || ''"
              :name="state.name || ''"
              :has-portrait="Boolean(state.hasPortrait ?? activeCardSummary?.hasPortrait ?? true)"
              :variant="state.portraitKey || ''"
              arg-key="id"
              size="md"
            />
            <div class="ktrp-active-meta">
              <h4>{{ state.name }}</h4>
              <div class="ktrp-inline-actions">
                <ActionButton
                  size="sm"
                  :variant="enableStoryChoices ? 'secondary' : 'ghost'"
                  :aria-pressed="String(enableStoryChoices)"
                  :disabled="busy || storyChoicesBusy"
                  :title="
                    enableStoryChoices && sessionPresentationStyle === 'prose'
                      ? t('presentationStyleProseChoicesPaused')
                      : ''
                  "
                  data-testid="kt-rp-dock-story-choices-toggle"
                  @click="toggleStoryChoices"
                >
                  {{
                    enableStoryChoices && sessionPresentationStyle === 'prose'
                      ? t('storyChoicesPausedStatus')
                      : enableStoryChoices
                        ? t('storyChoicesStatusOn')
                        : t('storyChoicesStatusOff')
                  }}
                </ActionButton>
                <ActionButton
                  size="sm"
                  :variant="enableChatStatusWidget ? 'secondary' : 'ghost'"
                  :aria-pressed="String(enableChatStatusWidget)"
                  :disabled="busy || chatStatusWidgetBusy"
                  :title="
                    enableChatStatusWidget && sessionPresentationStyle === 'prose'
                      ? t('presentationStyleProseChatStatusPaused')
                      : t('chatStatusWidgetToggleHint')
                  "
                  data-testid="kt-rp-chat-status-widget-toggle"
                  @click="toggleChatStatusWidget"
                >
                  {{
                    enableChatStatusWidget && sessionPresentationStyle === 'prose'
                      ? t('chatStatusWidgetPausedStatus')
                      : enableChatStatusWidget
                        ? t('chatStatusWidgetStatusOn')
                        : t('chatStatusWidgetStatusOff')
                  }}
                </ActionButton>
                <ActionButton
                  v-if="defaultStatusFieldsEligible"
                  size="sm"
                  :variant="useDefaultStatusFields ? 'secondary' : 'ghost'"
                  :aria-pressed="String(useDefaultStatusFields)"
                  :disabled="busy || defaultStatusBusy"
                  :title="t('defaultStatusFieldsToggleHint')"
                  data-testid="kt-rp-default-status-fields-toggle"
                  @click="toggleDefaultStatusFields"
                >
                  {{
                    useDefaultStatusFields
                      ? t('defaultStatusFieldsStatusOn')
                      : t('defaultStatusFieldsStatusOff')
                  }}
                </ActionButton>
                <ActionButton
                  v-if="sessionDisplayRegexCount > 0"
                  size="sm"
                  :variant="sessionApplyDisplayRegex ? 'secondary' : 'ghost'"
                  :aria-pressed="String(sessionApplyDisplayRegex)"
                  :disabled="busy || displayRegexBusy"
                  data-testid="kt-rp-dock-display-regex-toggle"
                  @click="toggleDisplayRegex"
                >
                  {{
                    sessionApplyDisplayRegex
                      ? t('displayRegexStatusOn', { count: sessionDisplayRegexCount })
                      : t('displayRegexStatusOff', { count: sessionDisplayRegexCount })
                  }}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="secondary"
                  :disabled="busy || branchActionBusy || greetingSwipeBusy || !runtimeActive || !canContinueTavern"
                  :title="!runtimeActive ? t('dormantActionBlocked') : t('tavernContinueHint')"
                  data-testid="kt-rp-tavern-continue-btn"
                  @click="continueTavern"
                >
                  {{ t('tavernContinueBtn') }}
                </ActionButton>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  :disabled="busy || branchActionBusy || greetingSwipeBusy || !runtimeActive || !canSwipeTavern"
                  :title="!runtimeActive ? t('dormantActionBlocked') : t('tavernSwipeHint')"
                  data-testid="kt-rp-tavern-swipe-btn"
                  @click="swipeTavern"
                >
                  {{ t('tavernSwipeBtn') }}
                </ActionButton>
              </div>
              <div
                v-if="canSwipeGreeting"
                class="ktrp-inline-actions"
                data-testid="kt-rp-greeting-swipe-bar"
              >
                <span class="ktrp-muted">{{ t('tavernGreetingLabel') }}</span>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  :disabled="busy || branchActionBusy || greetingSwipeBusy || !runtimeActive"
                  :title="!runtimeActive ? t('dormantActionBlocked') : t('tavernGreetingSwipeHint')"
                  data-testid="kt-rp-greeting-prev-btn"
                  @click="swipeGreeting('prev')"
                >
                  {{ t('tavernGreetingPrevBtn') }}
                </ActionButton>
                <span
                  class="ktrp-chip"
                  data-testid="kt-rp-greeting-counter"
                >
                  {{ greetingCounterLabel }}
                </span>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  :disabled="busy || branchActionBusy || greetingSwipeBusy || !runtimeActive"
                  :title="!runtimeActive ? t('dormantActionBlocked') : t('tavernGreetingSwipeHint')"
                  data-testid="kt-rp-greeting-next-btn"
                  @click="swipeGreeting('next')"
                >
                  {{ t('tavernGreetingNextBtn') }}
                </ActionButton>
              </div>
              <p
                v-if="sessionPresentationStyle === 'prose' && enableChatStatusWidget"
                class="ktrp-muted ktrp-director-hint"
                data-testid="kt-rp-chat-status-widget-prose-paused-hint"
              >
                {{ t('presentationStyleProseChatStatusPaused') }}
              </p>
              <p
                v-if="usingDefaultStatusFields"
                class="ktrp-muted ktrp-director-hint"
                data-testid="kt-rp-default-status-fields-hint"
              >
                {{ t('defaultStatusFieldsAutoHint') }}
              </p>
              <p
                v-if="canContinueTavern || canSwipeTavern"
                class="ktrp-muted ktrp-director-hint"
                data-testid="kt-rp-tavern-branch-hint"
              >
                {{ t('tavernSwipeBranchHint') }}
              </p>
            </div>
          </div>

          <RoleplayHeaderSummary />

          <DockPersonaStyleBar
            id-prefix="tavern"
            :scope-key="tavernScopeKey"
            :active="active"
            :presentation-style="sessionPresentationStyle"
            :enable-story-choices="enableStoryChoices"
            :can-switch-persona="canSwitchSessionPersona"
            :player-persona-id="sessionPlayerPersonaId"
            :player-name="sessionPlayerName"
            :player-description="sessionPlayerDescription"
            :catalog-personas="catalogPersonas"
            :busy="busy"
            :style-busy="presentationStyleBusy"
            :persona-busy="sessionPersonaBusy"
            :persona-commit-seq="sessionPersonaCommitSeq"
            @select-style="setPresentationStyle"
            @load-personas="loadCatalogPersonas"
            @apply-persona="applySessionPersona"
          />

          <div class="ktrp-card-box" data-testid="kt-rp-quick-replies-card">
            <div class="ktrp-row-between">
              <strong class="ktrp-box-head">{{ t('quickRepliesTitle') }}</strong>
              <ActionButton
                size="sm"
                variant="ghost"
                :aria-expanded="String(quickReplyFormOpen)"
                :disabled="busy || quickReplyBusy"
                data-testid="kt-rp-quick-reply-add-toggle"
                @click="toggleQuickReplyAddForm"
              >
                {{ quickReplyFormOpen ? t('quickReplyAddCloseBtn') : t('quickReplyAddBtn') }}
              </ActionButton>
            </div>
            <div v-if="tavernQuickReplies.length" class="ktrp-inline-actions">
              <span
                v-for="qr in tavernQuickReplies"
                :key="qr.id"
                class="ktrp-quick-reply-item"
              >
                <ActionButton
                  size="sm"
                  variant="secondary"
                  :disabled="busy || quickReplyBusy || branchActionBusy || greetingSwipeBusy || !runtimeActive"
                  :title="!runtimeActive ? t('dormantActionBlocked') : qr.text"
                  data-testid="kt-rp-quick-reply-send-btn"
                  :data-quick-reply-id="qr.id"
                  @click="sendQuickReply(qr)"
                >
                  {{ qr.label }}
                </ActionButton>
                <button
                  type="button"
                  class="ktrp-chip-x"
                  :disabled="busy || quickReplyBusy"
                  :aria-label="t('quickReplyDeleteBtn')"
                  :title="t('quickReplyDeleteBtn')"
                  data-testid="kt-rp-quick-reply-delete-btn"
                  :data-quick-reply-id="qr.id"
                  @click="deleteQuickReply(qr.id)"
                >
                  ×
                </button>
              </span>
            </div>
            <p v-else class="ktrp-muted">{{ t('quickRepliesEmpty') }}</p>
            <div v-if="quickReplyFormOpen" class="ktrp-stack" data-testid="kt-rp-quick-reply-form">
              <div class="ktrp-row-between">
                <input
                  v-model="quickReplyLabelDraft"
                  type="text"
                  class="ktrp-input"
                  maxlength="40"
                  :disabled="busy || quickReplyBusy"
                  :placeholder="t('quickReplyLabelPlaceholder')"
                  data-testid="kt-rp-quick-reply-label-input"
                />
                <ActionButton
                  size="sm"
                  variant="primary"
                  :disabled="busy || quickReplyBusy || !quickReplyLabelDraft.trim() || !quickReplyTextDraft.trim()"
                  data-testid="kt-rp-quick-reply-save-btn"
                  @click="saveQuickReply"
                >
                  {{ t('quickReplySaveBtn') }}
                </ActionButton>
              </div>
              <textarea
                v-model="quickReplyTextDraft"
                rows="2"
                class="ktrp-textarea"
                maxlength="2000"
                :disabled="busy || quickReplyBusy"
                :placeholder="t('quickReplyTextPlaceholder')"
                data-testid="kt-rp-quick-reply-text-input"
              />
            </div>
            <p
              v-if="quickReplyError"
              class="ktrp-error-inline"
              role="alert"
              data-testid="kt-rp-quick-reply-error"
            >
              {{ quickReplyError }}
            </p>
          </div>

          <div class="ktrp-card-box" data-testid="kt-rp-tavern-guests-card">
            <div class="ktrp-row-between">
              <strong class="ktrp-box-head">{{ t('tavernGuestsTitle') }}</strong>
              <span class="ktrp-chip">{{ 1 + tavernGuests.length }}</span>
            </div>
            <div class="ktrp-chip-row">
              <span class="ktrp-quick-reply-item ktrp-chip ktrp-chip--accent">
                <span>{{ state.name }}</span>
                <span class="ktrp-muted">{{ t('tavernPrimarySpeakerBadge') }}</span>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  :disabled="busy || tavernGuestBusy || branchActionBusy || greetingSwipeBusy || !runtimeActive"
                  :title="!runtimeActive ? t('dormantActionBlocked') : t('tavernSpeakBtn')"
                  data-testid="kt-rp-tavern-speaker-btn"
                  :data-card-id="state.cardId || ''"
                  @click="triggerTavernSpeaker(null)"
                >
                  {{ t('tavernSpeakBtn') }}
                </ActionButton>
              </span>
              <div
                v-for="guest in tavernGuests"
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
                    :disabled="busy || tavernGuestBusy || branchActionBusy || greetingSwipeBusy || !runtimeActive"
                    :title="!runtimeActive ? t('dormantActionBlocked') : t('tavernSpeakBtn')"
                    data-testid="kt-rp-tavern-speaker-btn"
                    :data-card-id="guest.cardId"
                    @click="triggerTavernSpeaker(guest.cardId)"
                  >
                    {{ t('tavernSpeakBtn') }}
                  </ActionButton>
                  <button
                    type="button"
                    class="ktrp-chip-x"
                    :disabled="busy || tavernGuestBusy"
                    :aria-label="t('tavernGuestRemoveBtn')"
                    :title="t('tavernGuestRemoveBtn')"
                    data-testid="kt-rp-tavern-guest-remove-btn"
                    :data-card-id="guest.cardId"
                    @click="removeTavernGuest(guest.cardId)"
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
                  v-model="selectedTavernGuestCardId"
                  class="ktrp-select"
                  :disabled="busy || tavernGuestBusy || cardsLoading"
                  data-testid="kt-rp-tavern-guest-select"
                >
                  <option value="">{{ t('tavernGuestSelectPlaceholder') }}</option>
                  <option
                    v-for="card in availableTavernGuestCards"
                    :key="card.id"
                    :value="card.id"
                  >
                    {{ card.name }}
                  </option>
                </select>
                <ActionButton
                  size="sm"
                  variant="secondary"
                  :disabled="busy || tavernGuestBusy || !selectedTavernGuestCardId"
                  data-testid="kt-rp-tavern-guest-add-btn"
                  @click="addTavernGuest"
                >
                  {{ t('tavernGuestAddBtn') }}
                </ActionButton>
              </div>
              <input
                v-model="guestEntryContextDraft"
                type="text"
                class="ktrp-input"
                :placeholder="t('tavernGuestContextPlaceholder')"
                :disabled="busy || tavernGuestBusy"
                data-testid="kt-rp-tavern-guest-context-input"
                @keyup.enter="addTavernGuest"
              />
            </div>
            <p
              v-if="tavernGuestError"
              class="ktrp-error-inline"
              role="alert"
              data-testid="kt-rp-tavern-guest-error"
            >
              {{ tavernGuestError }}
            </p>
          </div>

          <div class="ktrp-card-box" data-testid="kt-rp-tavern-jsonl-bar">
            <div class="ktrp-inline-actions">
              <ActionButton
                size="sm"
                variant="ghost"
                :disabled="busy || tavernJsonlBusy"
                data-testid="kt-rp-tavern-export-jsonl-btn"
                @click="exportTavernJsonl"
              >
                {{ t('tavernJsonlExportBtn') }}
              </ActionButton>
              <ActionButton
                size="sm"
                variant="ghost"
                :disabled="busy || tavernJsonlBusy || !canImportTavernJsonl"
                :title="
                  !runtimeActive
                    ? t('dormantActionBlocked')
                    : canSwipeTavern
                      ? t('tavernJsonlImportDisabledHint')
                      : ''
                "
                data-testid="kt-rp-tavern-import-jsonl-btn"
                @click="triggerTavernJsonlImport"
              >
                {{ t('tavernJsonlImportBtn') }}
              </ActionButton>
              <input
                ref="tavernJsonlInput"
                type="file"
                accept=".jsonl,.txt,application/json,text/plain"
                hidden
                tabindex="-1"
                :disabled="busy || tavernJsonlBusy || !canImportTavernJsonl"
                data-testid="kt-rp-tavern-import-jsonl-input"
                @change="handleTavernJsonlFileChange"
              />
            </div>
            <p
              v-if="tavernJsonlError"
              class="ktrp-error-inline"
              role="alert"
              data-testid="kt-rp-tavern-jsonl-error"
            >
              {{ tavernJsonlError }}
            </p>
          </div>

          <div
            v-if="sessionDisplayPreview && sessionDisplayPreview.changed"
            class="ktrp-card-box ktrp-display-preview-card"
            data-testid="kt-rp-tavern-display-preview"
          >
            <div class="ktrp-row-between">
              <div class="ktrp-inline-actions">
                <strong class="ktrp-box-head" data-testid="kt-rp-display-preview-title">
                  {{ t('tavernDisplayPreviewTitle') }}
                </strong>
                <span
                  v-if="sessionDisplayPreview.matches > 0"
                  class="ktrp-chip ktrp-chip--info"
                  data-testid="kt-rp-display-preview-matches"
                >
                  {{ t('tavernDisplayPreviewMatches', { count: sessionDisplayPreview.matches }) }}
                </span>
              </div>
              <ActionButton
                size="sm"
                variant="ghost"
                :aria-expanded="String(displayPreviewExpanded)"
                data-testid="kt-rp-display-preview-toggle"
                @click="displayPreviewExpanded = !displayPreviewExpanded"
              >
                {{ displayPreviewExpanded ? t('collapseFieldBtn') : t('expandFieldBtn') }}
              </ActionButton>
            </div>
            <div
              v-if="displayPreviewExpanded"
              class="ktrp-quote-box ktrp-display-preview-body"
              data-testid="kt-rp-display-preview-body"
            >
              <p class="ktrp-muted ktrp-director-hint">
                {{ t('tavernDisplayPreviewHint') }}
              </p>
              <p
                v-if="!displayPreviewParagraphs.length"
                class="ktrp-muted ktrp-display-preview-para"
                data-testid="kt-rp-display-preview-empty"
              >{{ t('displayRegexEmptyOutput') }}</p>
              <template v-else>
                <p
                  v-for="(para, pIdx) in displayPreviewParagraphs"
                  :key="'dp-' + pIdx"
                  class="ktrp-display-preview-para ktrp-pre"
                >{{ para }}</p>
              </template>
            </div>
          </div>

          <div
            v-if="runnableScriptButtonGroups.length"
            class="ktrp-card-box ktrp-script-floating-bar"
            role="region"
            :aria-label="t('cardScriptsFloatingBarTitle')"
            data-testid="kt-rp-script-floating-bar"
          >
            <div class="ktrp-row-between">
              <div class="ktrp-inline-actions">
                <strong class="ktrp-box-head" data-testid="kt-rp-script-floating-title">
                  {{ t('cardScriptsFloatingBarTitle') }}
                </strong>
                <span
                  class="ktrp-chip ktrp-chip--accent"
                  data-testid="kt-rp-script-floating-count"
                >
                  {{ t('cardScriptsFloatingBarCount', { count: runnableScriptButtonTotal }) }}
                </span>
              </div>
              <ActionButton
                size="sm"
                :aria-expanded="String(scriptFloatingExpanded)"
                data-testid="kt-rp-script-floating-toggle-btn"
                @click="scriptFloatingExpanded = !scriptFloatingExpanded"
              >
                {{
                  scriptFloatingExpanded
                    ? t('cardScriptsFloatingCollapseBtn')
                    : t('cardScriptsFloatingExpandBtn')
                }}
              </ActionButton>
            </div>

            <div
              v-if="scriptError"
              class="ktrp-banner ktrp-banner--error"
              role="alert"
              data-testid="kt-rp-script-floating-error"
            >
              <span>{{ scriptError }}</span>
            </div>

            <p
              v-if="scriptSuccessNotice"
              class="ktrp-muted"
              role="status"
              data-testid="kt-rp-script-floating-status"
            >
              {{ scriptSuccessNotice }}
            </p>

            <div
              v-if="scriptFloatingExpanded"
              class="ktrp-stack ktrp-script-floating-body"
              data-testid="kt-rp-script-floating-body"
            >
              <div
                v-for="group in runnableScriptButtonGroups"
                :key="group.id"
                class="ktrp-script-floating-group"
                :data-testid="'kt-rp-card-script-buttons-' + group.id"
              >
                <span class="ktrp-label" :data-testid="'kt-rp-script-floating-group-name-' + group.id">
                  {{ group.name }}
                </span>
                <div class="ktrp-inline-actions">
                  <ActionButton
                    v-for="(btnName, btnIdx) in group.buttons"
                    :key="btnName"
                    size="sm"
                    :disabled="busy || scriptBusy || !runtimeActive"
                    :data-testid="'kt-rp-card-script-btn-' + group.id + '-' + btnIdx"
                    :data-script-id="group.id"
                    :data-button-name="btnName"
                    @click="invokeCardScriptButton(group.id, btnName)"
                  >
                    {{ btnName }}
                  </ActionButton>
                </div>
              </div>
            </div>
          </div>

          <div
            v-if="state.webPanel"
            class="ktrp-card-box ktrp-web-panel-box"
            data-testid="kt-rp-web-panel-section"
          >
            <div class="ktrp-row-between ktrp-web-panel-toolbar" data-testid="kt-rp-web-panel-toolbar">
              <div class="ktrp-inline-actions">
                <strong class="ktrp-box-head" data-testid="kt-rp-web-panel-title">
                  {{ state.webPanel?.title || t('cardWebPanelDefaultTitle') }}
                </strong>
                <span
                  v-if="!runtimeActive"
                  class="ktrp-chip ktrp-chip--warn"
                  data-testid="kt-rp-web-panel-readonly-badge"
                >
                  {{ t('cardWebPanelReadOnlyBadge') }}
                </span>
              </div>
              <div class="ktrp-inline-actions">
                <ActionButton
                  size="sm"
                  variant="primary"
                  :disabled="busy || webAppOpening"
                  data-testid="kt-rp-web-panel-open-btn"
                  @click="openTavernWebPanel"
                >
                  {{ t('cardWebPanelOpenBtn') }}
                </ActionButton>
              </div>
            </div>
            <p
              v-if="webAppNotice"
              class="ktrp-muted"
              role="status"
              data-testid="kt-rp-web-app-opened-status"
            >
              {{ webAppNotice }}
            </p>
          </div>

          <div
            v-if="tavernStateFields.length"
            class="ktrp-card-box"
            data-testid="kt-rp-tavern-state-card"
          >
            <div class="ktrp-box-head">{{ t('cardStateTitle') }}</div>
            <StateFieldsView :fields="tavernStateFields" test-id="kt-rp-tavern-state-fields" />
          </div>

          <NativePanels
            v-if="state.nativePanels || state.invalidNativePanels"
            :key="'native:' + tavernScopeKey"
            :panels="state.nativePanels || []"
            :invalid-count="state.invalidNativePanels || 0"
            :choose-option="chooseNativeOption"
            :disabled="busy || !runtimeActive"
          />

          <MvuPanel
            v-if="state.mvu"
            :key="tavernScopeKey"
            :mvu="state.mvu"
            :save-selection="saveMvuSelection"
            :fetch-tree="fetchMvuTree"
            :edit-value="editMvuValue"
            :rollback-mvu="rollbackMvu"
            :set-mvu-settings="setMvuSettings"
            :retry-mvu-fork="retryMvuFork"
            :disabled="busy"
            :runtime-active="runtimeActive"
          />

          <PresetControls
            :key="'tavern-preset:' + tavernScopeKey"
            :preset="state.preset || null"
            :preset-revision="sessionPresetRevision"
            :isolation="state.isolation || null"
            :provider-capabilities="state.providerCapabilities || null"
            :call-action="callPresetAction"
            :refresh-session="refreshSessionState"
            :disabled="busy"
          />

          <DirectorControls
            :key="'tavern-dir:' + tavernScopeKey"
            :author-note="state.authorNote || null"
            :objectives="state.objectives || []"
            :save-author-note="saveAuthorNote"
            :upsert-objective="upsertObjective"
            :delete-objective="deleteObjective"
            :disabled="busy"
          />

          <MemoryTablesPanel
            :key="'tavern-mem:' + memoryScopeKey"
            :scope-key="memoryScopeKey"
            :summary="state.memoryTablesSummary || null"
            :catalog-worldbooks="catalogWorldbooks"
            :fetch-tables="fetchMemoryTables"
            :init-default-tables="initDefaultMemoryTables"
            :save-table-schema="saveMemoryTableSchema"
            :mutate-rows="mutateMemoryRows"
            :set-settings="setMemoryTableSettings"
            :retry-fork="retryMemoryFork"
            :archive-row="archiveMemoryRow"
            :on-library-mutated="loadCatalogWorldbooks"
            :disabled="busy"
            :runtime-active="runtimeActive"
          />

          <TelemetryPanel
            :key="'tavern-tel:' + tavernScopeKey"
            :summary="state.telemetrySummary || null"
            :refresh-key="mvuTelemetryRefreshKey"
            :isolation="state.isolation || null"
            :provider-capabilities="state.providerCapabilities || null"
            :fetch-telemetry="fetchPromptTelemetry"
            :disabled="busy"
          />

          <div class="ktrp-card-box" data-testid="kt-rp-panel-more-box">
            <div class="ktrp-row-between">
              <strong class="ktrp-box-head" data-testid="kt-rp-panel-more-title">
                {{ t('panelMoreSectionTitle') }}
              </strong>
              <ActionButton
                size="sm"
                variant="ghost"
                :aria-expanded="String(panelMoreExpanded)"
                data-testid="kt-rp-panel-more-toggle-btn"
                @click="panelMoreExpanded = !panelMoreExpanded"
              >
                {{ panelMoreExpanded ? t('panelMoreCollapseBtn') : t('panelMoreExpandBtn') }}
              </ActionButton>
            </div>
          </div>

          <div
            v-show="panelMoreExpanded"
            class="ktrp-stack"
            data-testid="kt-rp-panel-more-body"
          >
          <div
            v-if="sessionCardScripts"
            class="ktrp-card-box"
            data-testid="kt-rp-tavern-scripts"
          >
            <div class="ktrp-row-between">
              <div class="ktrp-box-head">{{ t('cardScriptsSessionTitle') }}</div>
              <div class="ktrp-inline-actions">
                <span
                  class="ktrp-chip"
                  :class="{ 'ktrp-chip--accent': sessionCardScripts.enabled }"
                  data-testid="kt-rp-card-scripts-status"
                >
                  {{
                    sessionCardScripts.enabled
                      ? t('cardScriptsStatusActive')
                      : t('cardScriptsStatusInactive')
                  }}
                </span>
                <ActionButton
                  size="sm"
                  :variant="sessionCardScripts.enabled ? 'danger' : 'primary'"
                  :disabled="busy || scriptBusy || !runtimeActive || (!sessionCardScripts.enabled && !sessionCardScripts.canEnable)"
                  data-testid="kt-rp-card-scripts-toggle-btn"
                  @click="setSessionCardScripts(!sessionCardScripts.enabled)"
                >
                  {{
                    sessionCardScripts.enabled
                      ? t('cardScriptsDisableBtn')
                      : t('cardScriptsEnableBtn')
                  }}
                </ActionButton>
              </div>
            </div>

            <div
              v-if="scriptError"
              class="ktrp-banner ktrp-banner--error"
              role="alert"
              data-testid="kt-rp-card-scripts-error"
            >
              <span>{{ scriptError }}</span>
            </div>

            <div
              v-if="sessionCardScripts.runtimeIssues.length"
              class="ktrp-stack"
              data-testid="kt-rp-card-scripts-runtime-issues"
            >
              <span class="ktrp-label">{{ t('cardScriptsRuntimeIssuesTitle') }}</span>
              <div
                v-for="rtIssue in sessionCardScripts.runtimeIssues"
                :key="rtIssue.key"
                class="ktrp-banner ktrp-banner--error"
                :data-testid="'kt-rp-card-script-runtime-issue-' + rtIssue.key"
              >
                <span><strong>{{ rtIssue.label }}:</strong> {{ rtIssue.message }}</span>
              </div>
            </div>

            <div class="ktrp-stack" data-testid="kt-rp-card-scripts-list">
              <div
                v-for="script in sessionCardScripts.entries"
                :key="script.id"
                class="ktrp-sub-card"
                :data-testid="'kt-rp-card-script-entry-' + script.id"
              >
                <div class="ktrp-row-between">
                  <strong :data-testid="'kt-rp-card-script-name-' + script.id">
                    {{ script.name }}
                  </strong>
                  <div class="ktrp-chip-row">
                    <span class="ktrp-chip">
                      {{
                        script.enabled
                          ? t('cardScriptsEntryEnabledBadge')
                          : t('cardScriptsEntryDisabledBadge')
                      }}
                    </span>
                    <span
                      v-if="script.issue"
                      class="ktrp-chip"
                      :class="{ 'ktrp-chip--info': script.issue === 'builtin_mvu' }"
                      :title="script.issue === 'builtin_mvu' ? t('cardScriptIssueBuiltinMvuHint') : null"
                      :data-testid="'kt-rp-card-script-issue-' + script.id"
                    >
                      {{ cardScriptIssueLabel(script.issue) }}
                    </span>
                    <span
                      v-else-if="script.enabled"
                      class="ktrp-chip ktrp-chip--accent"
                      :data-testid="'kt-rp-card-script-compatible-' + script.id"
                    >
                      {{ t('cardScriptsEntryCompatibleBadge') }}
                    </span>
                  </div>
                </div>

                <p
                  v-if="sessionCardScripts.inactiveEvents[script.id]"
                  class="ktrp-muted"
                  :data-testid="'kt-rp-card-script-inactive-events-' + script.id"
                >
                  {{
                    t('cardScriptsInactiveEventsLabel', {
                      events: sessionCardScripts.inactiveEvents[script.id].join(', '),
                    })
                  }}
                </p>

                <p
                  v-if="sessionCardScripts.enabled && script.enabled && !script.issue && script.buttons.length"
                  class="ktrp-muted"
                  :data-testid="'kt-rp-card-script-buttons-summary-' + script.id"
                >
                  {{
                    t('cardScriptsEntryButtonsSummary', {
                      count: script.buttons.length,
                      buttons: script.buttons.join(', '),
                    })
                  }}
                </p>
              </div>
            </div>
          </div>

          <CardMediaGallery
            :card-id="state.cardId || ''"
            :media="state.media || []"
            :media-issues="state.mediaIssues || null"
            :scene-media-key="state.sceneMediaKey"
            compact
            test-id-prefix="kt-rp-tavern-media"
          />

          <div
            v-if="sessionHeaderSummary"
            class="ktrp-card-box"
            data-testid="kt-rp-header-pins-section"
          >
            <div class="ktrp-row-between">
              <div class="ktrp-box-head">{{ t('headerSummaryTitle') }}</div>
              <span
                class="ktrp-chip"
                :class="{ 'ktrp-chip--accent': headerPinsDraft.length > 0 }"
                data-testid="kt-rp-header-pins-count"
              >
                {{
                  t('headerSummaryCount', {
                    count: headerPinsDraft.length,
                    max: sessionHeaderSummary.maxPins,
                  })
                }}
              </span>
            </div>
            <p class="ktrp-muted">
              {{ t('headerSummaryHint', { max: sessionHeaderSummary.maxPins }) }}
            </p>
            <p
              v-if="headerPinsLimitReached || headerPinsDraft.length >= sessionHeaderSummary.maxPins"
              class="ktrp-muted"
              role="status"
              data-testid="kt-rp-header-pins-limit-hint"
            >
              {{ t('headerSummaryLimitReached', { max: sessionHeaderSummary.maxPins }) }}
            </p>

            <div
              v-if="headerPinsError"
              class="ktrp-banner ktrp-banner--error"
              role="alert"
              data-testid="kt-rp-header-pins-error"
            >
              <span>{{ headerPinsError }}</span>
            </div>

            <p
              v-if="headerPinsSaved"
              class="ktrp-muted"
              role="status"
              data-testid="kt-rp-header-pins-status"
            >
              {{ t('headerSummarySavedToast') }}
            </p>

            <template v-if="sessionHeaderSummary.options.length">
              <div class="ktrp-mvu-option-list" data-testid="kt-rp-header-pins-options">
                <label
                  v-for="opt in sessionHeaderSummary.options"
                  :key="opt.id"
                  class="ktrp-mvu-option"
                >
                  <input
                    type="checkbox"
                    :checked="headerPinsDraft.includes(opt.id)"
                    :disabled="busy || headerPinsBusy"
                    :data-testid="headerPinTestId(opt.id)"
                    :data-pin-id="opt.id"
                    @change="toggleHeaderPinOption(opt.id, $event)"
                  />
                  <span>{{ opt.label }}</span>
                </label>
              </div>
              <div class="ktrp-row-end">
                <ActionButton
                  size="sm"
                  variant="primary"
                  :disabled="busy || headerPinsBusy"
                  data-testid="kt-rp-header-pins-save-btn"
                  @click="saveHeaderSummaryPins"
                >
                  {{ headerPinsBusy ? t('headerSummarySavingBtn') : t('headerSummarySaveBtn') }}
                </ActionButton>
              </div>
            </template>
            <p
              v-else
              class="ktrp-muted"
              data-testid="kt-rp-header-pins-empty"
            >
              {{ t('headerSummaryNoOptions') }}
            </p>
          </div>

          <SessionWorldbookPanel
            :scope-key="tavernScopeKey"
            :card-name="state.name || ''"
            :worldbook-entries-count="state.worldbookEntries ?? null"
            :worldbook-ref="state.worldbookRef || null"
            :worldbook-diagnostics="state.worldbookDiagnostics || null"
            :card-lore-diagnostics="state.cardLoreDiagnostics || null"
            :catalog-worldbooks="catalogWorldbooks"
            :catalog-loading="catalogLoading"
            :busy="busy"
            :worldbook-error="worldbookError"
            :apply-library-book="applySessionLibraryWorldbook"
            :upload-book-json="uploadSessionWorldbook"
            :clear-book="clearSessionWorldbook"
          />

          <div v-if="state.lore" class="ktrp-card-box" data-testid="kt-rp-tavern-lore">
            <div class="ktrp-box-head">{{ t('tavernWorldbookTitle') }}</div>
            <p class="ktrp-muted">
              {{
                t('tavernWorldbookActive', {
                  count: state.lore.totalEntries ?? state.lore.activeCount ?? state.lore.activeTitles?.length ?? 0,
                  used: state.lore.usedTokens ?? 0,
                  budget: state.lore.budgetTokens ?? 0,
                })
              }}
            </p>
            <div v-if="state.lore.activeTitles?.length" class="ktrp-tag-list">
              <span v-for="title in state.lore.activeTitles" :key="title" class="ktrp-tag">{{ title }}</span>
            </div>
          </div>

          <div class="ktrp-field-block">
            <label class="ktrp-label" for="ktrp-tavern-notes">{{ t('tavernNotesLabel') }}</label>
            <textarea
              id="ktrp-tavern-notes"
              v-model="notesDraft"
              rows="4"
              class="ktrp-textarea"
              :placeholder="t('tavernNotesPlaceholder')"
              data-testid="kt-rp-tavern-notes"
              @input="notesDirty = true"
            />
            <div class="ktrp-row-end">
              <ActionButton
                variant="primary"
                size="sm"
                :disabled="busy"
                data-testid="kt-rp-save-notes-btn"
                @click="saveNotes"
              >
                {{ t('saveNotes') }}
              </ActionButton>
            </div>
          </div>
          </div>
        </section>

        <!-- SETUP OR PERSONA MODE -->
        <section v-else class="ktrp-stack">
          <!-- Active persona banner -->
          <div v-if="mode === 'persona' && active" class="ktrp-active-card" data-testid="kt-rp-persona-active">
            <PortraitFrame
              :card-id="state.cardId || ''"
              :name="state.persona?.name || ''"
              :has-portrait="Boolean(state.hasPortrait ?? activeCardSummary?.hasPortrait ?? true)"
              arg-key="id"
              size="md"
            />
            <div class="ktrp-active-meta">
              <span class="ktrp-chip ktrp-chip--accent">{{ t('personaActiveBanner') }}</span>
              <h4>{{ state.persona?.name }}</h4>
              <p v-if="state.persona?.voice" class="ktrp-muted">{{ state.persona.voice }}</p>
            </div>
            <ActionButton
              variant="danger"
              size="sm"
              :disabled="busy"
              data-testid="kt-rp-persona-remove-btn"
              @click="removePersona"
            >
              {{ t('removePersona') }}
            </ActionButton>
          </div>

          <!-- Card selector shared by Persona and Tavern setup -->
          <div class="ktrp-field-block">
            <div class="ktrp-row-between">
              <label class="ktrp-label" for="ktrp-card-select">{{ t('chooseCard') }}</label>
              <ActionButton
                size="sm"
                variant="ghost"
                :disabled="cardsLoading"
                data-testid="kt-rp-refresh-cards-btn"
                @click="loadCards"
              >
                {{ t('refreshCards') }}
              </ActionButton>
            </div>

            <div v-if="cardsError" class="ktrp-banner ktrp-banner--error" role="alert">{{ cardsError }}</div>
            <div v-else-if="cardsLoading && !cards.length" class="ktrp-muted">{{ t('loading') }}</div>
            <div v-else-if="!cards.length" class="ktrp-empty" data-testid="kt-rp-panel-no-cards">
              <p>{{ t('noCardsInPanel') }}</p>
              <ActionButton
                size="sm"
                :disabled="libraryNavUnavailable"
                :title="libraryNavUnavailable ? t('openLibraryUnavailable') : undefined"
                @click="openLibraryTab"
              >
                {{ t('openLibrary') }}
              </ActionButton>
            </div>
            <select
              v-else
              id="ktrp-card-select"
              v-model="selectedCardId"
              class="ktrp-select"
              data-testid="kt-rp-card-select"
            >
              <option v-for="card in cards" :key="card.id" :value="card.id">
                {{ card.name }} (V{{ card.version }})
              </option>
            </select>
          </div>

          <div v-if="detailError" class="ktrp-banner ktrp-banner--error" role="alert">{{ detailError }}</div>
          <div v-else-if="selectedCardSummary" class="ktrp-card-preview">
            <PortraitFrame
              :card-id="selectedCardSummary.id"
              :name="selectedCardSummary.name"
              :has-portrait="selectedCardSummary.hasPortrait"
              arg-key="id"
              size="sm"
            />
            <div class="ktrp-active-meta">
              <strong>{{ selectedCardSummary.name }}</strong>
              <div class="ktrp-chip-row">
                <span class="ktrp-chip">{{ t('versionTag', { version: selectedCardSummary.version }) }}</span>
                <span v-if="selectedDetail?.hasWorldbook" class="ktrp-chip ktrp-chip--accent">
                  {{ t('worldbookTag') }}
                </span>
              </div>
            </div>
          </div>

          <!-- TAVERN SETUP -->
          <div v-if="mode === 'tavern'" class="ktrp-stack" data-testid="kt-rp-tavern-setup">
            <div>
              <h4>{{ t('tavernSetupTitle') }}</h4>
              <p class="ktrp-muted">{{ t('tavernSetupHint') }}</p>
            </div>

            <div class="ktrp-field-block">
              <label class="ktrp-label" for="ktrp-setup-persona-select">{{ t('userPersonaSelectLabel') }}</label>
              <select
                id="ktrp-setup-persona-select"
                v-model="tavernForm.personaMode"
                class="ktrp-select"
                data-testid="kt-rp-setup-persona-select"
              >
                <option value="__default__">
                  {{
                    tavernSetupEffectiveDefaultPersona
                      ? t('sessionPersonaFollowDefault', { name: tavernSetupEffectiveDefaultPersona.name })
                      : t('sessionPersonaFollowDefaultNone')
                  }}
                </option>
                <option value="__custom__">{{ t('sessionPersonaCustomOption') }}</option>
                <option
                  v-for="persona in catalogPersonas"
                  :key="'setup-persona-' + persona.id"
                  :value="persona.id"
                >
                  {{ persona.isDefault ? t('personaDefaultOptionLabel', { name: persona.name }) : persona.name }}
                </option>
              </select>
            </div>

            <div class="ktrp-field-block">
              <label class="ktrp-label" for="ktrp-player-name">{{ t('playerName') }}</label>
              <input
                id="ktrp-player-name"
                v-model="tavernForm.playerName"
                type="text"
                class="ktrp-input"
                data-testid="kt-rp-player-name"
                @input="onTavernSetupPlayerInput"
              />
            </div>

            <div class="ktrp-field-block">
              <label class="ktrp-label" for="ktrp-player-desc">{{ t('playerDescription') }}</label>
              <textarea
                id="ktrp-player-desc"
                v-model="tavernForm.playerDescription"
                rows="3"
                class="ktrp-textarea"
                data-testid="kt-rp-player-desc"
                @input="onTavernSetupPlayerInput"
              />
            </div>

            <div class="ktrp-field-block">
              <span class="ktrp-label">{{ t('presentationStyleLabel') }}</span>
              <div
                class="ktrp-style-switch"
                role="group"
                :aria-label="t('presentationStyleLabel')"
                data-testid="kt-rp-setup-presentation-style"
              >
                <button
                  v-for="styleKey in presentationStyleOptions"
                  :key="styleKey"
                  type="button"
                  class="ktrp-style-btn"
                  :class="{ 'is-active': tavernForm.presentationStyle === styleKey }"
                  :aria-pressed="String(tavernForm.presentationStyle === styleKey)"
                  :data-testid="'kt-rp-setup-style-' + styleKey"
                  @click="tavernForm.presentationStyle = styleKey"
                >
                  {{ presentationStyleLabel(styleKey) }}
                </button>
              </div>
            </div>

            <div v-if="greetings.length" class="ktrp-field-block">
              <label class="ktrp-label" for="ktrp-greeting-select">{{ t('greetingSelect') }}</label>
              <select
                id="ktrp-greeting-select"
                v-model.number="tavernForm.greetingIndex"
                class="ktrp-select"
                data-testid="kt-rp-greeting-select"
              >
                <option v-for="(_, idx) in greetings" :key="idx" :value="idx">
                  {{ idx === 0 ? t('greetingPrimary') : t('greetingAlternate', { index: idx + 1 }) }}
                </option>
              </select>
            </div>

            <div class="ktrp-field-block">
              <label class="ktrp-label" for="ktrp-setup-worldbook-select">
                {{ t('sessionWorldbookLaunchLabel') }}
              </label>
              <select
                id="ktrp-setup-worldbook-select"
                v-model="tavernForm.worldbookMode"
                class="ktrp-select"
                data-testid="kt-rp-setup-worldbook-select"
              >
                <option value="__default__">
                  {{
                    selectedCardDefaultWorldbook
                      ? t('sessionWorldbookFollowDefault', { name: selectedCardDefaultWorldbook.name })
                      : t('sessionWorldbookFollowDefaultNone')
                  }}
                </option>
                <option value="__none__">{{ t('sessionWorldbookExplicitNone') }}</option>
                <option v-for="wb in catalogWorldbooks" :key="wb.id" :value="wb.id">
                  {{ t('sessionWorldbookLibraryPick', { name: wb.name }) }}
                </option>
              </select>
            </div>

            <div class="ktrp-field-block">
              <label class="ktrp-label" for="ktrp-setup-scripts-select">
                {{ t('sessionScriptsLaunchLabel') }}
              </label>
              <select
                id="ktrp-setup-scripts-select"
                v-model="tavernForm.scriptsMode"
                class="ktrp-select"
                data-testid="kt-rp-setup-scripts-select"
              >
                <option value="__default__">
                  {{
                    catalogCardScriptsDefault
                      ? t('sessionScriptsFollowDefaultOn')
                      : t('sessionScriptsFollowDefaultOff')
                  }}
                </option>
                <option value="on">{{ t('sessionScriptsExplicitOn') }}</option>
                <option value="off">{{ t('sessionScriptsExplicitOff') }}</option>
              </select>
            </div>

            <p
              v-if="!runtimeActive"
              class="ktrp-muted"
              data-testid="kt-rp-tavern-start-dormant-hint"
            >
              {{ t('tavernStartDormantHint') }}
            </p>

            <div class="ktrp-row-end">
              <ActionButton
                variant="primary"
                :disabled="busy || !selectedCardId || detailLoading || !runtimeActive"
                data-testid="kt-rp-tavern-start-btn"
                @click="startTavern"
              >
                {{ t('startTavern') }}
              </ActionButton>
            </div>
          </div>

          <!-- PERSONA CONFIRMATION FORM -->
          <div v-else class="ktrp-stack" data-testid="kt-rp-persona-form">
            <div class="ktrp-row-between">
              <div>
                <h4>{{ t('personaSectionTitle') }}</h4>
                <p class="ktrp-muted">{{ t('personaSectionHint') }}</p>
              </div>
            </div>

            <ActionButton
              size="sm"
              :disabled="!selectedDetail || detailLoading || busy"
              data-testid="kt-rp-persona-extract-btn"
              @click="fillSafeDraft"
            >
              {{ t('extractFromCard') }}
            </ActionButton>

            <div class="ktrp-field-block">
              <label class="ktrp-label" for="ktrp-persona-name">{{ t('personaName') }}</label>
              <input
                id="ktrp-persona-name"
                v-model="personaForm.name"
                type="text"
                class="ktrp-input"
                data-testid="kt-rp-persona-name"
                @input="personaDirty = true"
              />
            </div>

            <div class="ktrp-field-block">
              <label class="ktrp-label" for="ktrp-persona-appearance">{{ t('personaAppearance') }}</label>
              <textarea
                id="ktrp-persona-appearance"
                v-model="personaForm.appearance"
                rows="3"
                class="ktrp-textarea"
                data-testid="kt-rp-persona-appearance"
                @input="personaDirty = true"
              />
            </div>

            <div class="ktrp-field-block">
              <label class="ktrp-label" for="ktrp-persona-personality">{{ t('personaPersonality') }}</label>
              <textarea
                id="ktrp-persona-personality"
                v-model="personaForm.personality"
                rows="2"
                class="ktrp-textarea"
                data-testid="kt-rp-persona-personality"
                @input="personaDirty = true"
              />
            </div>

            <div class="ktrp-field-block">
              <label class="ktrp-label" for="ktrp-persona-voice">{{ t('personaVoice') }}</label>
              <textarea
                id="ktrp-persona-voice"
                v-model="personaForm.voice"
                rows="2"
                class="ktrp-textarea"
                data-testid="kt-rp-persona-voice"
                @input="personaDirty = true"
              />
            </div>

            <div class="ktrp-row-end">
              <ActionButton
                variant="primary"
                :disabled="busy || !selectedCardId"
                data-testid="kt-rp-persona-apply-btn"
                @click="applyPersona"
              >
                {{ active ? t('updatePersona') : t('applyPersona') }}
              </ActionButton>
            </div>
          </div>
        </section>
      </template>
      <NovelReaderModalHost :host-id="overlayHostId" />
    </div>
  `,
};
