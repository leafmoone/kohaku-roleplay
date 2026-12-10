import { computed, nextTick, onBeforeUnmount, onMounted, onUnmounted, ref, shallowRef, watch } from "vue";
import {
  ActionButton,
  notify,
  openTab,
  useExtension,
  useOwner,
  useSession,
} from "@kohakuterrarium/ui-sdk";

import {
  DEFAULT_MAX_NOVEL_MEDIA_BYTES,
  PRESENTATION_STYLES,
  buildOffsetParagraphs,
  extractExplicitPresetRevision,
  findPrivilegedRootCreature,
  formatNovelExport,
  isRoleplayRuntimeActive,
  normalizePersonaCatalogSlice,
  normalizePresentationStyle,
  normalizeWorldbookDiagnostics,
  normalizeWorldbookEntries,
  preserveFresherPresetSlice,
  projectNovelView,
  readFileAsImageDataUrl,
  resolveEffectiveStoryChoices,
  resolveSessionPresetRevision,
  sanitizeDownloadFilename,
  shouldApplyPresetStateReply,
  splitNovelProseParagraphs,
  splitParagraphSegments,
  utf16OffsetToCodePoint,
  validateMediaImageFile,
} from "./helpers.js";
import { PortraitFrame } from "./PortraitFrame.js";
import { PresetControls } from "./PresetControls.js";
import { SelectionStudioPanel } from "./SelectionStudioPanel.js";
import { useRoleplayText } from "./strings.js";

const PREF_STORAGE_KEY = "novel-reader-prefs-v1";
const POLL_INTERVAL_MS = 2500;
const MIN_FONT_SIZE = 14;
const MAX_FONT_SIZE = 24;

function clampFontSize(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 17;
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(num)));
}

function readStoredPrefs(kt) {
  if (!kt?.storage || typeof kt.storage.get !== "function") {
    return { viewMode: "single", paperTheme: "parchment", fontFamily: "serif", fontSize: 17 };
  }
  const saved = kt.storage.get(PREF_STORAGE_KEY, null);
  const src = saved && typeof saved === "object" ? saved : {};
  return {
    viewMode: src.viewMode === "continuous" ? "continuous" : "single",
    paperTheme:
      src.paperTheme === "paper" || src.paperTheme === "night" ? src.paperTheme : "parchment",
    fontFamily: src.fontFamily === "sans" ? "sans" : "serif",
    fontSize: clampFontSize(src.fontSize),
  };
}

function resolveArticleSelectionRange(articleEl, range) {
  if (!articleEl || !range || range.collapsed) return null;
  const paraEls = [...articleEl.querySelectorAll("[data-para-start]")];
  if (!paraEls.length) return null;

  let minStart = Infinity;
  let maxEnd = -1;

  for (const paraEl of paraEls) {
    const baseStart = Number(paraEl.getAttribute("data-para-start")) || 0;
    let cursor = baseStart;

    const visit = (node) => {
      if (node.nodeType === 3) {
        const len = node.nodeValue ? node.nodeValue.length : 0;
        const previewMark =
          typeof node.parentElement?.closest === "function"
            ? node.parentElement.closest("mark.is-preview[data-orig-start][data-orig-end]")
            : null;
        if (len > 0) {
          let c0 = 1;
          let c1 = -1;
          try {
            c0 = range.comparePoint(node, 0);
            c1 = range.comparePoint(node, len);
          } catch {
            c0 = 1;
            c1 = -1;
          }
          if (c0 <= 0 && c1 >= 0) {
            const localStart =
              c0 === 0 ? 0 : Math.max(0, Math.min(len, range.startOffset));
            const localEnd =
              c1 === 0 ? len : Math.max(0, Math.min(len, range.endOffset));
            if (localEnd > localStart) {
              let spanStart;
              let spanEnd;
              if (previewMark) {
                const origStart = Number(previewMark.getAttribute("data-orig-start")) || cursor;
                const origEnd = Number(previewMark.getAttribute("data-orig-end")) || origStart;
                spanStart = Math.round(origStart + ((origEnd - origStart) * localStart) / len);
                spanEnd = Math.round(origStart + ((origEnd - origStart) * localEnd) / len);
              } else {
                spanStart = cursor + localStart;
                spanEnd = cursor + localEnd;
              }
              if (spanEnd > spanStart) {
                minStart = Math.min(minStart, spanStart);
                maxEnd = Math.max(maxEnd, spanEnd);
              }
            }
          }
        }
        if (!previewMark) {
          cursor += len;
        }
        return;
      }

      if (node.nodeType === 1) {
        const isPreviewMark =
          typeof node.matches === "function" &&
          node.matches("mark.is-preview[data-orig-start][data-orig-end]");
        for (let i = 0; i < node.childNodes.length; i += 1) {
          visit(node.childNodes[i]);
        }
        if (isPreviewMark) {
          const origEnd = Number(node.getAttribute("data-orig-end"));
          if (Number.isFinite(origEnd)) {
            cursor = origEnd;
          }
        }
      }
    };

    visit(paraEl);
  }

  return maxEnd > minStart ? { start: minStart, end: maxEnd } : null;
}

/**
 * Standalone literary Novel Reader workspace tab (`ext:kohaku-roleplay/novel-reader`)
 * and full-window Teleport reader overlay.
 * Supports both direct `plugin:roleplay` owner binding and live session bridging
 * across custom-named privileged root creatures.
 */
export const NovelReaderView = {
  name: "RoleplayNovelReaderView",
  components: {
    ActionButton,
    PortraitFrame,
    PresetControls,
    SelectionStudioPanel,
  },
  props: {
    fullscreen: { type: Boolean, default: false },
    initialSessionId: { type: String, default: "" },
    initialCreatureId: { type: String, default: "" },
  },
  emits: ["close-fullscreen"],
  setup(props, { emit }) {
    const owner = useOwner("plugin:roleplay");
    const session = useSession();
    const t = useRoleplayText();
    let kt = null;
    try {
      kt = useExtension();
    } catch {
      kt = null;
    }

    const initialPrefs = readStoredPrefs(kt);
    const tocOpen = ref(true);
    const viewMode = ref(initialPrefs.viewMode);
    const paperTheme = ref(initialPrefs.paperTheme);
    const fontFamily = ref(initialPrefs.fontFamily);
    const fontSize = ref(initialPrefs.fontSize);

    // Live session bridge state when mounted as a package-owned tab or NPC-focused overlay.
    const discoveredSessions = ref([]);
    const activeSessionId = ref(String(props.initialSessionId || ""));
    const activeCreatureId = ref(String(props.initialCreatureId || ""));
    const bridgedState = ref(null);
    const discovering = ref(false);
    const bridgeError = ref("");

    // Chapter navigation & composer state.
    const selectedChapterNumber = ref(null);
    const composerDraft = ref("");
    const composerInputEl = ref(null);
    const choicesCollapsed = ref(false);
    const storyChoicesBusy = ref(false);
    const sendingInput = ref(false);
    const continuingChapter = ref(false);
    const resumingScene = ref(false);
    const uploadingCg = ref(false);
    const actionError = ref("");
    const cgInput = ref(null);
    const uploadTargetChapter = ref(null);
    const stageEl = ref(null);

    // Worldbook snapshot detail, live preset popover, presentation style & persona switcher state.
    const inspectedWorldbook = ref(null);
    const worldbookLoading = ref(false);
    const worldbookError = ref("");
    const presetPopoverOpen = ref(false);
    const personaPopoverOpen = ref(false);
    const catalogPersonas = ref([]);
    const readerPersonaMode = ref("__custom__");
    const readerPersonaNameDraft = ref("");
    const readerPersonaDescDraft = ref("");
    const readerPersonaDirty = ref(false);
    const readerPersonaBusy = ref(false);
    const presentationStyleBusy = ref(false);
    const rawEditMode = ref(false);
    const displayRegexBusy = ref(false);

    // Mode 1 Selection Studio & Latest-Scene Rewrite/Variant state.
    const selectionLock = ref(null);
    const selectionPreviewText = ref(null);
    const rewriteDrawerOpen = ref(false);
    const rewriteMode = ref("director_only");
    const rewriteInstruction = ref("");
    const rewritePlayerInput = ref("");
    const mutatingRevision = ref(false);
    const rewriteError = ref("");

    let unmounted = false;
    let discoverSeq = 0;
    let stateFetchSeq = 0;
    let stateMutationSeq = 0;
    let confirmedStateSeq = 0;
    let livePushSeq = 0;
    let directLiveOrMutSeq = 0;
    let latestDirectLiveOrMutState = null;
    let bridgedLivePushSeq = 0;
    let bridgedLiveOrMutSeq = 0;
    let reconcilingDirectState = false;
    let guardedRefreshDepth = 0;
    let overflowRefreshQueued = false;
    let actionSeq = 0;
    let continueChapterSeq = 0;
    let worldbookSeq = 0;
    let revisionSeq = 0;
    let choicesToggleSeq = 0;
    let presentationStyleSeq = 0;
    let personaPopoverSeq = 0;
    let personasFetchSeq = 0;
    let displayRegexToggleSeq = 0;
    let ownerSocket = null;
    let socketSessionId = "";
    let socketCreatureId = "";
    let bridgedScopeSessionId = "";
    let bridgedScopeCreatureId = "";
    let pollTimer = null;
    let selectionDebounceTimer = null;

    const directAuthoritativeState = shallowRef(owner.state.value || null);
    const currentScopeSessionId = computed(() => session.value?.id || "");
    const targetOverrideMismatch = computed(
      () =>
        Boolean(props.initialSessionId) &&
        Boolean(currentScopeSessionId.value) &&
        props.initialSessionId !== currentScopeSessionId.value,
    );
    const isDirectNovelOwner = computed(
      () =>
        !targetOverrideMismatch.value &&
        (directAuthoritativeState.value?.mode === "novel" ||
          owner.state.value?.mode === "novel"),
    );
    const isPackageOwner = computed(
      () =>
        !isDirectNovelOwner.value &&
        (String(owner.owner || "").startsWith("package:") ||
          Array.isArray(owner.state.value?.cards) ||
          owner.state.value?.mode === "npc" ||
          Boolean(props.initialSessionId)),
    );

    const activeRawState = computed(() => {
      if (isDirectNovelOwner.value) return directAuthoritativeState.value;
      if (bridgedState.value?.mode === "novel") return bridgedState.value;
      return null;
    });

    function commitDirectNovelState(nextState, allowInactiveReset) {
      if (!nextState || typeof nextState !== "object" || nextState.mode !== "novel") {
        return false;
      }
      if (
        !shouldApplyPresetStateReply(
          directAuthoritativeState.value,
          nextState,
          allowInactiveReset === true,
        )
      ) {
        return false;
      }
      const merged = preserveFresherPresetSlice(
        directAuthoritativeState.value,
        nextState,
        allowInactiveReset === true,
      );
      confirmedStateSeq += 1;
      stateFetchSeq += 1;
      directAuthoritativeState.value = merged;
      if (owner.state.value !== merged) {
        reconcilingDirectState = true;
        try {
          owner.state.value = merged;
        } finally {
          reconcilingDirectState = false;
        }
      }
      return true;
    }

    function commitDirectLiveOrMutationState(nextState, allowInactiveReset) {
      if (commitDirectNovelState(nextState, allowInactiveReset)) {
        directLiveOrMutSeq += 1;
        latestDirectLiveOrMutState = directAuthoritativeState.value;
        return true;
      }
      return false;
    }

    function commitDirectMutationStateReply(nextState, allowInactiveReset, pushSnap) {
      if (unmounted || livePushSeq !== pushSnap) return false;
      return commitDirectLiveOrMutationState(nextState, allowInactiveReset);
    }

    function scheduleDirectRecoveryRefresh() {
      if (
        overflowRefreshQueued ||
        guardedRefreshDepth > 0 ||
        unmounted ||
        !isDirectNovelOwner.value
      ) {
        return;
      }
      const pushSnap = livePushSeq;
      const sidSnap = currentScopeSessionId.value;
      overflowRefreshQueued = true;
      queueMicrotask(() => {
        overflowRefreshQueued = false;
        if (
          unmounted ||
          guardedRefreshDepth > 0 ||
          !isDirectNovelOwner.value ||
          livePushSeq !== pushSnap ||
          currentScopeSessionId.value !== sidSnap
        ) {
          return;
        }
        void refreshDirectorSession();
      });
    }

    watch(
      currentScopeSessionId,
      (nextSid, prevSid) => {
        if (nextSid === prevSid) return;
        livePushSeq = 0;
        overflowRefreshQueued = false;
        directLiveOrMutSeq += 1;
        latestDirectLiveOrMutState = null;
        confirmedStateSeq += 1;
        stateFetchSeq += 1;
        stateMutationSeq += 1;
        rawEditMode.value = false;
        directAuthoritativeState.value =
          !targetOverrideMismatch.value && owner.state.value?.mode === "novel"
            ? owner.state.value
            : null;
      },
      { flush: "sync" },
    );

    if (typeof owner.on === "function") {
      owner.on("state", (liveState) => {
        if (!unmounted && !targetOverrideMismatch.value && liveState?.mode === "novel") {
          livePushSeq += 1;
          commitDirectLiveOrMutationState(liveState, true);
        }
      });
    }

    watch(
      () => owner.state.value,
      (nextVal) => {
        if (reconcilingDirectState || unmounted) return;
        if (!nextVal || typeof nextVal !== "object") {
          if (livePushSeq > 0 && directAuthoritativeState.value && owner.status.value === "ready") {
            if (owner.state.value !== directAuthoritativeState.value) {
              reconcilingDirectState = true;
              try {
                owner.state.value = directAuthoritativeState.value;
              } finally {
                reconcilingDirectState = false;
              }
            }
            return;
          }
          directAuthoritativeState.value = null;
          confirmedStateSeq += 1;
          stateFetchSeq += 1;
          directLiveOrMutSeq += 1;
          latestDirectLiveOrMutState = null;
          return;
        }
        if (!targetOverrideMismatch.value && nextVal.mode === "novel") {
          // Discard unguarded SDK auto-refresh (initial mount / overflow) writes when this
          // direct scope has already received a WS state push. When the discarded snapshot
          // diverges in runtimeActive / active / presetRevision, schedule a guarded
          // refreshDirectorSession() so missed WS wakeups via overflow recover cleanly.
          if (livePushSeq > 0 && directAuthoritativeState.value) {
            const cur = directAuthoritativeState.value;
            const curRev = extractExplicitPresetRevision(cur);
            const nextRev = extractExplicitPresetRevision(nextVal);
            const runtimeConflicts =
              isRoleplayRuntimeActive(nextVal) !== isRoleplayRuntimeActive(cur);
            const activeConflicts = Boolean(nextVal.active) !== Boolean(cur.active);
            const revConflicts = (curRev ?? null) !== (nextRev ?? null);
            const isSameModeStaleOrEqualRev =
              cur.mode === nextVal.mode &&
              (curRev === null || nextRev === null || nextRev <= curRev);
            if (runtimeConflicts || isSameModeStaleOrEqualRev || activeConflicts) {
              if (owner.state.value !== cur) {
                reconcilingDirectState = true;
                try {
                  owner.state.value = cur;
                } finally {
                  reconcilingDirectState = false;
                }
              }
              if (
                (runtimeConflicts || activeConflicts || revConflicts) &&
                guardedRefreshDepth === 0
              ) {
                scheduleDirectRecoveryRefresh();
              }
              return;
            }
          }
          commitDirectNovelState(nextVal, false);
        }
      },
      { flush: "sync" },
    );
    const sessionPresetRevision = computed(() => resolveSessionPresetRevision(activeRawState.value));

    const novelView = computed(() => projectNovelView(activeRawState.value));
    const runtimeActive = computed(() => isRoleplayRuntimeActive(activeRawState.value));
    const chapters = computed(() => novelView.value.chapters);
    const applyDisplayRegex = computed(() => novelView.value.applyDisplayRegex !== false);
    const displayRegexCount = computed(() => novelView.value.displayRegexCount || 0);
    const hasFormattedChapter = computed(() =>
      chapters.value.some((ch) => typeof ch.displayProse === "string"),
    );
    const revision = computed(() => novelView.value.revision);
    const latestChapter = computed(() =>
      chapters.value.length ? chapters.value[chapters.value.length - 1] : null,
    );

    const activeChapterNumber = computed(() => {
      if (!chapters.value.length) return null;
      if (
        selectedChapterNumber.value !== null &&
        chapters.value.some((ch) => ch.number === selectedChapterNumber.value)
      ) {
        return selectedChapterNumber.value;
      }
      return chapters.value[chapters.value.length - 1].number;
    });

    const activeChapterIndex = computed(() => {
      if (activeChapterNumber.value === null) return -1;
      return chapters.value.findIndex((ch) => ch.number === activeChapterNumber.value);
    });

    const activeChapter = computed(() =>
      activeChapterIndex.value >= 0 ? chapters.value[activeChapterIndex.value] : null,
    );

    const displayedChapters = computed(() => {
      if (viewMode.value === "continuous") return chapters.value;
      return activeChapter.value ? [activeChapter.value] : [];
    });

    const actorNameMap = computed(() => {
      const map = new Map();
      if (novelView.value.player) {
        map.set(novelView.value.player.actor, novelView.value.player.name);
      }
      for (const actor of novelView.value.cast) {
        map.set(actor.actor, actor.name);
      }
      return map;
    });

    const latestChoices = computed(() => latestChapter.value?.choices || null);
    const enableStoryChoices = computed(() => novelView.value.enableStoryChoices !== false);
    const presentationStyle = computed(() => novelView.value.presentationStyle || "interactive");
    const effectiveStoryChoices = computed(() =>
      resolveEffectiveStoryChoices({
        enableStoryChoices: enableStoryChoices.value,
        presentationStyle: presentationStyle.value,
        effectiveStoryChoices: novelView.value.effectiveStoryChoices,
      }),
    );
    const canSwitchReaderPersona = computed(
      () => novelView.value.active && novelView.value.playerMode === "protagonist",
    );
    const readerPlayerPersonaId = computed(() => novelView.value.playerPersonaId || null);
    const readerPlayerName = computed(
      () => novelView.value.playerName || novelView.value.player?.name || "Player",
    );
    const readerPlayerDescription = computed(
      () => novelView.value.playerPersona || novelView.value.player?.persona || "",
    );
    const matchedReaderPersona = computed(() =>
      readerPlayerPersonaId.value
        ? catalogPersonas.value.find((persona) => persona.id === readerPlayerPersonaId.value) || null
        : null,
    );
    const composerLocked = computed(
      () =>
        Boolean(novelView.value.isProcessing) ||
        Boolean(novelView.value.pendingScene),
    );
    const canContinueChapter = computed(() =>
      Boolean(novelView.value.active && novelView.value.canContinueChapter),
    );
    const composerPlaceholder = computed(() => {
      if (novelView.value.playerMode === "director") {
        return t("novelReaderInputDirectorPlaceholder");
      }
      return t("novelReaderInputProtagonistPlaceholder", {
        name: novelView.value.player?.name || "Player",
      });
    });

    const maxMediaMiB = computed(
      () => Math.round((DEFAULT_MAX_NOVEL_MEDIA_BYTES / (1024 * 1024)) * 10) / 10,
    );

    const inspectedEntries = computed(() =>
      normalizeWorldbookEntries(inspectedWorldbook.value?.entries),
    );
    const inspectedDiagnostics = computed(() =>
      normalizeWorldbookDiagnostics(inspectedWorldbook.value?.diagnostics),
    );

    function persistPrefs() {
      if (!kt?.storage || typeof kt.storage.set !== "function") return;
      kt.storage.set(PREF_STORAGE_KEY, {
        viewMode: viewMode.value,
        paperTheme: paperTheme.value,
        fontFamily: fontFamily.value,
        fontSize: fontSize.value,
      });
    }

    watch([viewMode, paperTheme, fontFamily, fontSize], persistPrefs);

    watch(
      () => chapters.value.map((ch) => ch.number).join(","),
      (nextList, prevList) => {
        if (!chapters.value.length) {
          selectedChapterNumber.value = null;
          return;
        }
        const prevNumbers = prevList ? prevList.split(",").map(Number) : [];
        const prevLast = prevNumbers.length ? prevNumbers[prevNumbers.length - 1] : null;
        const latest = chapters.value[chapters.value.length - 1].number;
        if (selectedChapterNumber.value === null || selectedChapterNumber.value === prevLast) {
          selectedChapterNumber.value = latest;
        } else if (!chapters.value.some((ch) => ch.number === selectedChapterNumber.value)) {
          selectedChapterNumber.value = latest;
        }
      },
      { immediate: true },
    );

    function activeVariantIdForChapter(chapterNumber) {
      const rev = revision.value;
      if (!rev || rev.sceneNumber !== chapterNumber || !Array.isArray(rev.variants)) {
        return null;
      }
      const active =
        rev.variants.find((v) => v.index === rev.activeIndex) || rev.variants[rev.activeIndex];
      return typeof active?.id === "string" && active.id ? active.id : null;
    }

    const activeRevisionVariantId = computed(() => {
      const rev = revision.value;
      return rev ? activeVariantIdForChapter(rev.sceneNumber) : null;
    });

    watch(
      () => chapters.value.map((c) => `${c.number}:${c.cleanProse || c.prose}`).join("\u0000"),
      () => {
        const lock = selectionLock.value;
        if (!lock) return;
        const target = chapters.value.find((c) => c.number === lock.number);
        const clean = target ? target.cleanProse || target.prose || "" : "";
        if (!target || clean.slice(lock.start, lock.end) !== lock.selectedText) {
          clearSelectionStudio();
        }
      },
    );

    watch(
      () => [
        revision.value?.sceneNumber ?? null,
        revision.value?.activeIndex ?? null,
        activeRevisionVariantId.value,
      ],
      () => {
        const lock = selectionLock.value;
        if (!lock) return;
        const currentVarId = activeVariantIdForChapter(lock.number);
        if ((lock.variantId ?? null) !== currentVarId) {
          clearSelectionStudio();
        }
      },
    );

    watch(
      () => [latestChapter.value?.number ?? null, revision.value?.activeIndex ?? null],
      () => {
        choicesCollapsed.value = false;
      },
    );

    watch(
      () => revision.value?.sceneNumber || null,
      () => {
        rewriteDrawerOpen.value = false;
        rewriteError.value = "";
      },
    );

    watch(rewriteMode, (nextMode) => {
      if (nextMode === "full_rerun" && !rewritePlayerInput.value && revision.value?.lastPlayerInput) {
        rewritePlayerInput.value = revision.value.lastPlayerInput;
      }
    });

    watch(runtimeActive, (isActive) => {
      if (!isActive) {
        rewriteDrawerOpen.value = false;
        clearSelectionStudio();
      }
    });

    watch(
      () => [rawEditMode.value, applyDisplayRegex.value],
      () => {
        const lock = selectionLock.value;
        if (!lock) return;
        const lockedChapter = chapters.value.find((c) => c.number === lock.number);
        if (!lockedChapter || isChapterFormatted(lockedChapter)) {
          clearSelectionStudio();
        }
      },
    );

    function isChapterFormatted(chapter) {
      return Boolean(
        chapter &&
          applyDisplayRegex.value &&
          !rawEditMode.value &&
          typeof chapter.displayProse === "string",
      );
    }

    function formattedChapterParagraphs(chapter) {
      if (!chapter || typeof chapter.displayProse !== "string") return [];
      const paras = splitNovelProseParagraphs(chapter.displayProse);
      if (paras.length) return paras;
      return chapter.displayProse.trim() ? [chapter.displayProse] : [];
    }

    function setRawEditMode(nextRaw) {
      rawEditMode.value = Boolean(nextRaw);
    }

    function chapterParagraphs(chapter) {
      return buildOffsetParagraphs(chapter.cleanProse || chapter.prose || "");
    }

    function firstTouchedParaStart(paragraphs, lock, chapterNumber) {
      if (!lock || lock.number !== chapterNumber) return -1;
      const found = paragraphs.find((p) => p.end > lock.start && p.start < lock.end);
      return found ? found.start : -1;
    }

    function paragraphSegments(chapter, paragraph) {
      const paragraphs = chapterParagraphs(chapter);
      const firstStart = firstTouchedParaStart(paragraphs, selectionLock.value, chapter.number);
      return splitParagraphSegments(
        paragraph,
        selectionLock.value,
        selectionPreviewText.value,
        chapter.number,
        firstStart,
      );
    }

    function isRevisionChapter(chapter) {
      const rev = revision.value;
      return Boolean(rev && chapter.number === rev.sceneNumber && chapter.number >= 1);
    }

    function variantModeLabel(mode) {
      if (mode === "director_rewrite") return t("variantModeDirectorRewrite");
      if (mode === "full_rerun") return t("variantModeFullRerun");
      if (mode === "inline_edit") return t("variantModeInlineEdit");
      return t("variantModeInitial");
    }

    function activeVariantLabel(rev) {
      if (!rev) return "";
      const active = rev.variants.find((v) => v.index === rev.activeIndex);
      return variantModeLabel(active?.mode || "initial");
    }

    const branchOverviewEntries = computed(() => {
      const fromOverview = Array.isArray(novelView.value.branchOverview)
        ? novelView.value.branchOverview.filter(
            (entry) => Array.isArray(entry.variants) && entry.variants.length > 1,
          )
        : [];
      if (fromOverview.length > 0) {
        return fromOverview;
      }
      const rev = revision.value;
      if (rev && rev.variantCount > 1 && Array.isArray(rev.variants) && rev.variants.length > 1) {
        return [
          {
            sceneNumber: rev.sceneNumber,
            activeVariantId: activeRevisionVariantId.value || "",
            activeIndex: rev.activeIndex,
            canSwitch: !composerLocked.value && runtimeActive.value,
            variants: rev.variants.map((v, idx) => {
              const index = Number.isInteger(v.index) ? v.index : idx;
              return {
                index,
                id: v.id || String(index),
                label: variantModeLabel(v.mode),
                mode: v.mode || "initial",
                active: index === rev.activeIndex,
                summary: v.instruction || "",
                createdAt: "",
              };
            }),
          },
        ];
      }
      return [];
    });

    function lockSelectionSpan(chapterNumber, start, end) {
      if (composerLocked.value || !runtimeActive.value) return false;
      const chapter = chapters.value.find((c) => c.number === chapterNumber);
      if (!chapter || isChapterFormatted(chapter)) return false;
      const cleanProse = chapter.cleanProse || chapter.prose || "";
      const lo = Math.max(0, Math.min(start, end));
      const hi = Math.min(cleanProse.length, Math.max(start, end));
      const selectedText = cleanProse.slice(lo, hi);
      if (hi - lo < 2 || selectedText.trim().length < 2) return false;
      selectionLock.value = {
        number: chapterNumber,
        start: lo,
        end: hi,
        cpStart: utf16OffsetToCodePoint(cleanProse, lo),
        cpEnd: utf16OffsetToCodePoint(cleanProse, hi),
        selectedText,
        variantId: activeVariantIdForChapter(chapterNumber),
      };
      selectionPreviewText.value = null;
      return true;
    }

    function handleStageSelection() {
      if (composerLocked.value || !runtimeActive.value || !stageEl.value) return;
      const sel =
        typeof window !== "undefined" && typeof window.getSelection === "function"
          ? window.getSelection()
          : null;
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
      const range = sel.getRangeAt(0);
      const articles = [...stageEl.value.querySelectorAll("article[data-chapter-number]")];
      const matches = [];
      for (const articleEl of articles) {
        const chNum = Number(articleEl.getAttribute("data-chapter-number"));
        if (!Number.isInteger(chNum)) continue;
        const targetChapter = chapters.value.find((c) => c.number === chNum);
        if (isChapterFormatted(targetChapter)) continue;
        const span = resolveArticleSelectionRange(articleEl, range);
        if (span) {
          matches.push({ chNum, start: span.start, end: span.end, articleEl });
        }
      }
      if (!matches.length) return;
      let target = matches[0];
      if (matches.length > 1) {
        const startInArticle = matches.find((m) => m.articleEl.contains(range.startContainer));
        if (!startInArticle) return;
        target = startInArticle;
      }
      lockSelectionSpan(target.chNum, target.start, target.end);
    }

    function onDocumentMouseUp(event) {
      const target = event?.target;
      if (
        target &&
        typeof target.closest === "function" &&
        target.closest('[data-testid="kt-rp-selection-studio"]')
      ) {
        return;
      }
      if (selectionDebounceTimer !== null) {
        clearTimeout(selectionDebounceTimer);
      }
      selectionDebounceTimer = setTimeout(() => {
        selectionDebounceTimer = null;
        if (!unmounted) {
          handleStageSelection();
        }
      }, 0);
    }

    function onDocumentKeyUp(event) {
      const target = event?.target;
      if (
        target &&
        typeof target.closest === "function" &&
        target.closest('[data-testid="kt-rp-selection-studio"]')
      ) {
        return;
      }
      if (event?.key === "Shift" || String(event?.key || "").startsWith("Arrow")) {
        handleStageSelection();
      }
    }

    function onDocumentKeyDown(event) {
      if (!props.fullscreen || event?.key !== "Escape") return;
      if (selectionLock.value) {
        clearSelectionStudio();
        return;
      }
      if (rewriteDrawerOpen.value) {
        rewriteDrawerOpen.value = false;
        return;
      }
      if (inspectedWorldbook.value || worldbookError.value) {
        closeWorldbookInspector();
        return;
      }
      emit("close-fullscreen");
    }

    function closeFullscreen() {
      emit("close-fullscreen");
    }

    function clearSelectionStudio() {
      selectionLock.value = null;
      selectionPreviewText.value = null;
    }

    function updateSelectionPreview(nextText) {
      selectionPreviewText.value = typeof nextText === "string" ? nextText : null;
    }

    function selectionLockSignature(lock) {
      if (!lock) return "";
      return JSON.stringify([
        lock.number,
        lock.start,
        lock.end,
        lock.selectedText,
        lock.variantId || "",
      ]);
    }

    function currentReaderScopeKey() {
      const sid = isDirectNovelOwner.value
        ? String(currentScopeSessionId.value || "")
        : String(activeSessionId.value || "");
      const cid = isDirectNovelOwner.value ? "" : String(activeCreatureId.value || "root");
      const rev = revision.value;
      const revVarId = rev ? activeVariantIdForChapter(rev.sceneNumber) : null;
      return JSON.stringify([
        isDirectNovelOwner.value ? "direct" : "bridge",
        sid,
        cid,
        rev?.sceneNumber ?? null,
        revVarId || "",
      ]);
    }

    let readerVariantEpoch = 0;
    watch(
      currentReaderScopeKey,
      () => {
        readerVariantEpoch += 1;
      },
      { flush: "sync" },
    );

    function canApplySpanStateReply(res, args, snap) {
      if (
        unmounted ||
        readerVariantEpoch !== snap.epoch ||
        currentReaderScopeKey() !== snap.scopeKey
      ) {
        return false;
      }
      if (
        typeof args?.variantId === "string" &&
        args.variantId &&
        activeVariantIdForChapter(args.number) !== args.variantId
      ) {
        return false;
      }
      if (res && typeof res === "object" && res.mode === "novel") {
        const replyRev = projectNovelView(res).revision;
        const replyVarId =
          replyRev && Array.isArray(replyRev.variants)
            ? (
                replyRev.variants.find((v) => v.index === replyRev.activeIndex) ||
                replyRev.variants[replyRev.activeIndex]
              )?.id || null
            : null;
        const curRev = revision.value;
        const curVarId = curRev ? activeVariantIdForChapter(curRev.sceneNumber) : null;
        if (
          (replyRev?.sceneNumber ?? null) !== (curRev?.sceneNumber ?? null) ||
          (replyVarId || "") !== (curVarId || "")
        ) {
          return false;
        }
      }
      return true;
    }

    async function handleSuggestSpan(payload) {
      if (!runtimeActive.value) {
        return Promise.reject(new Error(t("dormantActionBlocked")));
      }
      return await callNovelOwner("suggest_span_rewrite", payload);
    }

    async function handleApplySpanEdit(payload) {
      if (!runtimeActive.value) {
        return Promise.reject(new Error(t("dormantActionBlocked")));
      }
      const epochSnap = readerVariantEpoch;
      const scopeSnap = currentReaderScopeKey();
      const lockSnap = selectionLock.value;
      const lockSigSnap = selectionLockSignature(lockSnap);
      const snap = { epoch: epochSnap, scopeKey: scopeSnap };

      const res = await callNovelOwner("apply_span_edit", payload);
      if (!canApplySpanStateReply(res, payload, snap)) {
        return res;
      }

      // Only clear the selection studio if the active lock is still the exact one applied
      // (avoid clearing a new selection the user made after our edit was already flushed).
      if (
        lockSnap &&
        selectionLock.value === lockSnap &&
        selectionLockSignature(selectionLock.value) === lockSigSnap
      ) {
        clearSelectionStudio();
      }
      // Notify success whenever we remain in the exact same scope/epoch and the reply was
      // accepted—even if Vue's chapter-prose watcher already cleared selectionLock to null
      // in an earlier microtask after owner.state / bridgedState updated.
      notify(t("selectionStudioAppliedToast"), "success");
      return res;
    }

    function toggleRewriteDrawer() {
      const rev = revision.value;
      if (!rev || composerLocked.value || mutatingRevision.value) return;
      if (!rewriteDrawerOpen.value && !runtimeActive.value) return;
      if (!rewriteDrawerOpen.value) {
        rewriteError.value = "";
        rewriteMode.value = rev.canDirectorRewrite ? "director_only" : "full_rerun";
        rewritePlayerInput.value = rev.lastPlayerInput || "";
        rewriteInstruction.value = "";
      }
      rewriteDrawerOpen.value = !rewriteDrawerOpen.value;
    }

    async function selectSceneVariant(index) {
      const rev = revision.value;
      const branchEntry = branchOverviewEntries.value[0] || null;
      const variantCount = rev ? rev.variantCount : branchEntry?.variants.length || 0;
      const activeIdx = rev ? rev.activeIndex : branchEntry?.activeIndex ?? -1;
      const switchAllowed = branchEntry ? branchEntry.canSwitch !== false : true;
      if (
        unmounted ||
        (!rev && !branchEntry) ||
        !switchAllowed ||
        composerLocked.value ||
        mutatingRevision.value ||
        !runtimeActive.value ||
        index < 0 ||
        index >= variantCount ||
        index === activeIdx
      ) {
        return;
      }
      const seq = ++revisionSeq;
      const scopeSnap = currentReaderScopeKey();
      mutatingRevision.value = true;
      rewriteError.value = "";
      actionError.value = "";
      try {
        await callNovelOwner("select_scene_variant", { index });
        if (!unmounted && seq === revisionSeq && currentReaderScopeKey() === scopeSnap) {
          clearSelectionStudio();
          if (rewriteDrawerOpen.value && revision.value) {
            rewritePlayerInput.value = revision.value.lastPlayerInput || "";
          }
        }
      } catch (err) {
        if (!unmounted && seq === revisionSeq && currentReaderScopeKey() === scopeSnap) {
          rewriteError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === revisionSeq) {
          mutatingRevision.value = false;
        }
      }
    }

    async function submitSceneRewrite() {
      const rev = revision.value;
      if (unmounted || !rev || composerLocked.value || mutatingRevision.value || !runtimeActive.value) return;
      const modeVal = rewriteMode.value === "full_rerun" ? "full_rerun" : "director_only";
      const seq = ++revisionSeq;
      mutatingRevision.value = true;
      rewriteError.value = "";
      actionError.value = "";
      try {
        await callNovelOwner("rewrite_latest_scene", {
          mode: modeVal,
          instruction: rewriteInstruction.value.trim(),
          playerInput: modeVal === "full_rerun" ? rewritePlayerInput.value.trim() : "",
        });
        if (!unmounted && seq === revisionSeq) {
          rewriteDrawerOpen.value = false;
          clearSelectionStudio();
          notify(t("sceneRewriteSubmittedToast"), "success");
        }
      } catch (err) {
        if (!unmounted && seq === revisionSeq) {
          rewriteError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === revisionSeq) {
          mutatingRevision.value = false;
        }
      }
    }

    function actorDisplayName(actorId) {
      return actorNameMap.value.get(actorId) || actorId;
    }

    function formatActorsList(actorIds) {
      return (Array.isArray(actorIds) ? actorIds : []).map(actorDisplayName).join(", ");
    }

    function chapterHeadingLabel(chapter) {
      if (chapter.title) return chapter.title;
      if (chapter.number === 0) return t("novelReaderPrologueLabel");
      return t("novelReaderChapterLabel", { number: chapter.number });
    }

    function selectChapter(number) {
      selectedChapterNumber.value = number;
      if (viewMode.value === "continuous" && stageEl.value) {
        nextTick(() => {
          const target = stageEl.value?.querySelector(`[data-chapter-number="${number}"]`);
          if (target && typeof target.scrollIntoView === "function") {
            target.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        });
      }
    }

    function stepChapter(delta) {
      const idx = activeChapterIndex.value;
      if (idx < 0) return;
      const target = chapters.value[idx + delta];
      if (target) selectChapter(target.number);
    }

    function adjustFontSize(delta) {
      fontSize.value = clampFontSize(fontSize.value + delta);
    }

    function closeSocket() {
      if (ownerSocket) {
        try {
          ownerSocket.close();
        } catch {
          // Ignore close errors.
        }
        ownerSocket = null;
      }
      socketSessionId = "";
      socketCreatureId = "";
    }

    function stopPolling() {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    function resolveCanonicalRootCreatureId(sessionId) {
      const sid = typeof sessionId === "string" ? sessionId : activeSessionId.value;
      if (!sid) return "";
      const raw = activeRawState.value;
      if (
        raw &&
        raw.mode === "novel" &&
        typeof raw.rootCreatureId === "string" &&
        raw.rootCreatureId &&
        (activeSessionId.value === sid || isDirectNovelOwner.value)
      ) {
        return raw.rootCreatureId;
      }
      const hit = discoveredSessions.value.find((item) => item && item.sessionId === sid);
      if (hit) {
        const hitRoot =
          (typeof hit.state?.rootCreatureId === "string" && hit.state.rootCreatureId) ||
          (typeof hit.creatureId === "string" && hit.creatureId) ||
          "";
        if (hitRoot) return hitRoot;
      }
      if (
        props.initialSessionId === sid &&
        typeof props.initialCreatureId === "string" &&
        props.initialCreatureId
      ) {
        return props.initialCreatureId;
      }
      if (activeSessionId.value === sid && typeof activeCreatureId.value === "string") {
        return activeCreatureId.value;
      }
      return "";
    }

    function applyBridgedNovelState(
      nextState,
      targetSid,
      targetCid,
      forceResetScope,
      allowInactiveReset,
    ) {
      if (unmounted || !nextState || typeof nextState !== "object" || nextState.mode !== "novel") {
        return false;
      }
      if (targetSid && activeSessionId.value && activeSessionId.value !== targetSid) {
        return false;
      }
      const canonicalCid =
        (typeof nextState.rootCreatureId === "string" && nextState.rootCreatureId) ||
        targetCid ||
        "";
      const sameScope =
        !forceResetScope &&
        bridgedScopeSessionId === (targetSid || "") &&
        (!canonicalCid ||
          !bridgedScopeCreatureId ||
          bridgedScopeCreatureId === canonicalCid);
      if (
        sameScope &&
        !shouldApplyPresetStateReply(
          bridgedState.value,
          nextState,
          allowInactiveReset === true,
        )
      ) {
        return false;
      }
      bridgedScopeSessionId = targetSid || "";
      bridgedScopeCreatureId = canonicalCid;
      confirmedStateSeq += 1;
      stateFetchSeq += 1;
      bridgedState.value = sameScope
        ? preserveFresherPresetSlice(
            bridgedState.value,
            nextState,
            allowInactiveReset === true,
          )
        : nextState;
      if (canonicalCid && activeCreatureId.value !== canonicalCid) {
        activeCreatureId.value = canonicalCid;
        if (targetSid) {
          connectOwnerSocket(targetSid, canonicalCid);
        }
      }
      return true;
    }

    async function fetchBridgedRootState(sessionId, creatureId) {
      if (!kt?.api?.request || !sessionId || !creatureId) return null;
      const resp = await kt.api.request({
        method: "POST",
        url: "../../extensions/owner/state",
        data: {
          owner: "plugin:roleplay",
          session_id: sessionId,
          creature_id: creatureId,
        },
      });
      return resp?.data?.state || null;
    }

    async function refreshBridgedState() {
      const sid = activeSessionId.value;
      const cid = resolveCanonicalRootCreatureId(sid);
      if (unmounted || !sid || isDirectNovelOwner.value || !kt?.api?.request) return;
      if (!cid) {
        await discoverNovelSessions();
        return;
      }
      const seq = ++stateFetchSeq;
      const confirmedSnap = confirmedStateSeq;
      const pushSnap = bridgedLivePushSeq;
      try {
        const nextState = await fetchBridgedRootState(sid, cid);
        if (
          unmounted ||
          seq !== stateFetchSeq ||
          confirmedSnap !== confirmedStateSeq ||
          bridgedLivePushSeq !== pushSnap ||
          activeSessionId.value !== sid
        ) {
          return;
        }
        if (nextState?.mode === "novel") {
          if (applyBridgedNovelState(nextState, sid, cid, false, true)) {
            bridgedLiveOrMutSeq += 1;
          }
          bridgeError.value = "";
        }
      } catch (err) {
        if (!unmounted && seq === stateFetchSeq && activeSessionId.value === sid) {
          bridgeError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      }
    }

    function connectOwnerSocket(sessionId, creatureId) {
      if (
        ownerSocket &&
        socketSessionId === sessionId &&
        socketCreatureId === creatureId
      ) {
        return;
      }
      closeSocket();
      if (
        unmounted ||
        !sessionId ||
        !creatureId ||
        isDirectNovelOwner.value ||
        typeof WebSocket !== "function" ||
        typeof window === "undefined" ||
        !window.location?.host
      ) {
        return;
      }
      const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
      let ws;
      try {
        ws = new WebSocket(`${scheme}//${window.location.host}/ws/extensions/owner`);
      } catch {
        return;
      }
      ownerSocket = ws;
      socketSessionId = sessionId;
      socketCreatureId = creatureId;
      ws.onopen = () => {
        if (ownerSocket !== ws || unmounted || activeSessionId.value !== sessionId) return;
        try {
          ws.send(
            JSON.stringify({
              op: "subscribe",
              id: "kt-rp-reader",
              owner: "plugin:roleplay",
              session_id: sessionId,
              creature_id: creatureId,
            }),
          );
        } catch {
          // Ignore send errors; polling covers fallback.
        }
      };
      ws.onmessage = (ev) => {
        if (ownerSocket !== ws || unmounted || activeSessionId.value !== sessionId) return;
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg?.type === "event" && msg.event === "state" && msg.data?.mode === "novel") {
          stateFetchSeq += 1;
          bridgedLivePushSeq += 1;
          if (applyBridgedNovelState(msg.data, sessionId, creatureId, false, true)) {
            bridgedLiveOrMutSeq += 1;
            bridgeError.value = "";
          }
        } else if (msg?.type === "overflow") {
          void refreshBridgedState();
        }
      };
      ws.onclose = () => {
        if (ownerSocket === ws) {
          ownerSocket = null;
          socketSessionId = "";
          socketCreatureId = "";
        }
      };
    }

    async function fetchFullSessionDetail(listing) {
      if (!listing || typeof listing !== "object" || !listing.session_id) return null;
      if (Array.isArray(listing.creatures)) return listing;
      try {
        const resp = await kt.api.request({
          method: "GET",
          url: `../../sessions/active/${encodeURIComponent(listing.session_id)}`,
        });
        if (resp?.data && typeof resp.data === "object") {
          return resp.data;
        }
      } catch {
        // Ignore unavailable session details.
      }
      return null;
    }

    async function discoverNovelSessions() {
      if (unmounted || isDirectNovelOwner.value || !kt?.api?.request) return;
      const seq = ++discoverSeq;
      discovering.value = true;
      bridgeError.value = "";
      try {
        let novelList = [];
        const initialSidSnap = String(props.initialSessionId || "");
        const initialCidSnap = String(props.initialCreatureId || "");
        const targetSid = String(initialSidSnap || activeSessionId.value || "");
        const targetCid = String(initialCidSnap || activeCreatureId.value || "");
        const preDiscoverLiveSeq = bridgedLiveOrMutSeq;
        const preDiscoverPushSeq = bridgedLivePushSeq;
        const preDiscoverConfirmed = confirmedStateSeq;
        const preDiscoverFetchSeq = stateFetchSeq;

        if (targetSid && targetCid) {
          try {
            const directState = await fetchBridgedRootState(targetSid, targetCid);
            if (unmounted || seq !== discoverSeq) return;
            if (
              String(props.initialSessionId || "") !== initialSidSnap ||
              String(props.initialCreatureId || "") !== initialCidSnap
            ) {
              return;
            }
            if (!initialSidSnap && activeSessionId.value && activeSessionId.value !== targetSid) {
              return;
            }
            if (directState?.mode === "novel" && directState?.active) {
              const resolvedCid =
                (typeof directState.rootCreatureId === "string" && directState.rootCreatureId) ||
                targetCid;
              const directChanged =
                activeSessionId.value !== targetSid ||
                activeCreatureId.value !== resolvedCid;
              activeSessionId.value = targetSid;
              activeCreatureId.value = resolvedCid;
              if (
                directChanged ||
                (bridgedLivePushSeq === preDiscoverPushSeq &&
                  bridgedLiveOrMutSeq === preDiscoverLiveSeq &&
                  confirmedStateSeq === preDiscoverConfirmed &&
                  stateFetchSeq === preDiscoverFetchSeq)
              ) {
                if (applyBridgedNovelState(directState, targetSid, resolvedCid, directChanged, false)) {
                  bridgedLiveOrMutSeq += 1;
                }
              }
              connectOwnerSocket(targetSid, resolvedCid);
            }
          } catch {
            if (unmounted || seq !== discoverSeq) return;
            // Continue with active session list discovery below.
          }
        }

        const preProbeLiveSeq = bridgedLiveOrMutSeq;
        const preProbePushSeq = bridgedLivePushSeq;
        const preProbeConfirmed = confirmedStateSeq;
        const preProbeFetchSeq = stateFetchSeq;
        try {
          const resp = await kt.api.request({
            method: "GET",
            url: "../../sessions/active",
          });
          if (unmounted || seq !== discoverSeq) return;
          const rows = Array.isArray(resp?.data) ? resp.data : [];
          const details = await Promise.all(rows.map((sess) => fetchFullSessionDetail(sess)));
          if (unmounted || seq !== discoverSeq) return;

          const candidates = details.filter(
            (sess) =>
              sess &&
              typeof sess === "object" &&
              Boolean(sess.session_id) &&
              Array.isArray(sess.creatures) &&
              sess.creatures.length > 0,
          );

          const probed = await Promise.all(
            candidates.map(async (sess) => {
              const rootInfo = findPrivilegedRootCreature(sess.creatures);
              const candidateCid = rootInfo.creatureId;
              if (!candidateCid) return null;
              try {
                const st = await fetchBridgedRootState(sess.session_id, candidateCid);
                if (st?.mode === "novel" && st?.active) {
                  const resolvedCid =
                    (typeof st.rootCreatureId === "string" && st.rootCreatureId) ||
                    candidateCid;
                  return {
                    sessionId: sess.session_id,
                    creatureId: resolvedCid,
                    label: st.title || sess.name || sess.session_id,
                    state: st,
                  };
                }
              } catch {
                // Ignore non-novel or unloaded root creatures.
              }
              return null;
            }),
          );
          if (unmounted || seq !== discoverSeq) return;
          novelList = probed.filter(Boolean);
        } catch (listErr) {
          if (unmounted || seq !== discoverSeq) return;
          if (!bridgedState.value) {
            throw listErr;
          }
        }

        if (unmounted || seq !== discoverSeq) return;
        if (novelList.length) {
          discoveredSessions.value = novelList;
          const preferredSid = String(props.initialSessionId || activeSessionId.value || "");
          const existing = novelList.find((item) => item.sessionId === preferredSid);
          const chosen = existing || novelList[0];
          const changed =
            activeSessionId.value !== chosen.sessionId ||
            activeCreatureId.value !== chosen.creatureId;
          activeSessionId.value = chosen.sessionId;
          activeCreatureId.value = chosen.creatureId;
          if (
            changed ||
            (bridgedLivePushSeq === preProbePushSeq &&
              bridgedLiveOrMutSeq === preProbeLiveSeq &&
              confirmedStateSeq === preProbeConfirmed &&
              stateFetchSeq === preProbeFetchSeq)
          ) {
            if (applyBridgedNovelState(chosen.state, chosen.sessionId, chosen.creatureId, changed, false)) {
              bridgedLiveOrMutSeq += 1;
            }
          }
          if (changed || !ownerSocket) {
            connectOwnerSocket(chosen.sessionId, chosen.creatureId);
          }
        } else if (!bridgedState.value) {
          discoveredSessions.value = [];
          activeSessionId.value = "";
          activeCreatureId.value = "";
          bridgedScopeSessionId = "";
          bridgedScopeCreatureId = "";
          bridgedState.value = null;
          closeSocket();
        }
      } catch (err) {
        if (!unmounted && seq === discoverSeq) {
          bridgeError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === discoverSeq) {
          discovering.value = false;
        }
      }
    }

    function onSessionSelectChange(event) {
      const nextId = String(event?.target?.value || "");
      if (!nextId) return;
      discoverSeq += 1;
      stateFetchSeq += 1;
      stateMutationSeq += 1;
      confirmedStateSeq += 1;
      bridgedLivePushSeq = 0;
      bridgedScopeSessionId = "";
      bridgedScopeCreatureId = "";
      bridgedState.value = null;
      activeSessionId.value = nextId;
      const hit = discoveredSessions.value.find((item) => item.sessionId === nextId);
      const nextCid =
        (typeof hit?.state?.rootCreatureId === "string" && hit.state.rootCreatureId) ||
        hit?.creatureId ||
        "";
      activeCreatureId.value = nextCid;
      if (hit) {
        applyBridgedNovelState(hit.state, nextId, nextCid, true, true);
      }
      inspectedWorldbook.value = null;
      worldbookError.value = "";
      selectionLock.value = null;
      selectionPreviewText.value = null;
      rewriteDrawerOpen.value = false;
      rewriteError.value = "";
      presetPopoverOpen.value = false;
      personaPopoverOpen.value = false;
      readerPersonaDirty.value = false;
      readerPersonaBusy.value = false;
      presentationStyleBusy.value = false;
      rawEditMode.value = false;
      sendingInput.value = false;
      continuingChapter.value = false;
      actionSeq += 1;
      continueChapterSeq += 1;
      presentationStyleSeq += 1;
      personaPopoverSeq += 1;
      if (nextCid) {
        connectOwnerSocket(nextId, nextCid);
      } else {
        closeSocket();
      }
      void refreshBridgedState();
    }

    async function callNovelOwner(action, args) {
      const isSpanApply = action === "apply_span_edit";
      const snap = {
        epoch: readerVariantEpoch,
        scopeKey: currentReaderScopeKey(),
      };
      const mutSnap = ++stateMutationSeq;
      const confirmedSnap = confirmedStateSeq;
      const directPushSnap = livePushSeq;
      const bridgedPushSnap = bridgedLivePushSeq;
      if (isDirectNovelOwner.value) {
        const directSid = currentScopeSessionId.value;
        const directCid =
          directAuthoritativeState.value?.rootCreatureId || activeCreatureId.value || "";
        const res = await owner.call(action, args);
        const curSid = currentScopeSessionId.value;
        const curCid =
          directAuthoritativeState.value?.rootCreatureId || activeCreatureId.value || "";
        const sameDirectScope =
          !unmounted &&
          isDirectNovelOwner.value &&
          curSid === directSid &&
          (!directCid || !curCid || curCid === directCid);
        if (
          sameDirectScope &&
          res &&
          typeof res === "object" &&
          res.mode === "novel" &&
          (!isSpanApply || canApplySpanStateReply(res, args, snap))
        ) {
          const isCurrentGen =
            mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq;
          commitDirectMutationStateReply(res, isCurrentGen, directPushSnap);
        }
        return res;
      }
      const sid = activeSessionId.value;
      const cid = resolveCanonicalRootCreatureId(sid);
      if (!kt?.api?.request || !sid || !cid) {
        throw new Error(t("novelPendingIntegration"));
      }
      if (activeCreatureId.value !== cid) {
        activeCreatureId.value = cid;
        connectOwnerSocket(sid, cid);
      }
      const resp = await kt.api.request({
        method: "POST",
        url: "../../extensions/owner/call",
        data: {
          owner: "plugin:roleplay",
          session_id: sid,
          creature_id: cid,
          action,
          args,
        },
      });
      const result = resp?.data?.result ?? null;
      if (
        result &&
        typeof result === "object" &&
        result.mode === "novel" &&
        activeSessionId.value === sid &&
        resolveCanonicalRootCreatureId(sid) === cid &&
        (!isSpanApply || canApplySpanStateReply(result, args, snap))
      ) {
        const isCurrentGen =
          mutSnap === stateMutationSeq && confirmedSnap === confirmedStateSeq;
        stateFetchSeq += 1;
        if (
          bridgedLivePushSeq === bridgedPushSnap &&
          applyBridgedNovelState(result, sid, cid, false, isCurrentGen)
        ) {
          bridgedLiveOrMutSeq += 1;
        }
      }
      return result;
    }

    async function callDirectorPresetAction(action, args) {
      if (!isDirectNovelOwner.value) {
        const sid = activeSessionId.value;
        const cid = resolveCanonicalRootCreatureId(sid);
        if (!sid || !cid) {
          throw new Error(t("novelPendingIntegration"));
        }
      }
      return await callNovelOwner(action, args);
    }

    async function refreshDirectorSession() {
      if (isDirectNovelOwner.value) {
        const seq = ++stateFetchSeq;
        const confirmedSnap = confirmedStateSeq;
        const pushSnap = livePushSeq;
        const liveMutSnap = directLiveOrMutSeq;
        guardedRefreshDepth += 1;
        try {
          const res = await owner.refresh();
          if (unmounted || !isDirectNovelOwner.value) {
            return null;
          }
          if (livePushSeq !== pushSnap) {
            return directAuthoritativeState.value;
          }
          if (directLiveOrMutSeq !== liveMutSnap && latestDirectLiveOrMutState) {
            const resRev = extractExplicitPresetRevision(res);
            const liveRev = extractExplicitPresetRevision(latestDirectLiveOrMutState);
            const refreshHasNewerRev =
              latestDirectLiveOrMutState.active !== false &&
              resRev !== null &&
              liveRev !== null &&
              resRev > liveRev;
            if (!refreshHasNewerRev && directAuthoritativeState.value !== latestDirectLiveOrMutState) {
              commitDirectNovelState(latestDirectLiveOrMutState, true);
            }
            return directAuthoritativeState.value;
          }
          if (seq !== stateFetchSeq || confirmedSnap !== confirmedStateSeq) {
            return null;
          }
          if (res && typeof res === "object" && res.mode === "novel") {
            commitDirectNovelState(res, true);
          }
          return directAuthoritativeState.value;
        } finally {
          guardedRefreshDepth = Math.max(0, guardedRefreshDepth - 1);
        }
      }
      if (activeSessionId.value) {
        await refreshBridgedState();
        return activeRawState.value;
      }
      await discoverNovelSessions();
      return activeRawState.value;
    }

    watch(
      () => [props.initialSessionId, props.initialCreatureId],
      ([nextSid, nextCid], [prevSid]) => {
        const sidChanged = Boolean(nextSid && nextSid !== prevSid);
        if (sidChanged) {
          discoverSeq += 1;
          stateFetchSeq += 1;
          stateMutationSeq += 1;
          confirmedStateSeq += 1;
          actionSeq += 1;
          continueChapterSeq += 1;
          sendingInput.value = false;
          continuingChapter.value = false;
        }
        if (nextSid) {
          activeSessionId.value = nextSid;
        }
        if (sidChanged) {
          presetPopoverOpen.value = false;
          personaPopoverOpen.value = false;
          readerPersonaDirty.value = false;
        }
        if (nextCid) {
          activeCreatureId.value = nextCid;
        } else if (sidChanged) {
          activeCreatureId.value = "";
        }
        if (sidChanged && !isDirectNovelOwner.value) {
          bridgedScopeSessionId = "";
          bridgedScopeCreatureId = "";
          bridgedState.value = null;
        }
        if (!isDirectNovelOwner.value && (nextSid || isPackageOwner.value)) {
          void discoverNovelSessions();
        }
      },
    );

    watch(
      () => [isDirectNovelOwner.value, owner.status.value],
      ([direct, status]) => {
        if (direct) {
          closeSocket();
          stopPolling();
          return;
        }
        if (status === "ready" || isPackageOwner.value) {
          void discoverNovelSessions();
        }
      },
      { immediate: true },
    );

    watch(
      () =>
        Boolean(
          !isDirectNovelOwner.value &&
            activeSessionId.value &&
            novelView.value.active &&
            (novelView.value.isProcessing || novelView.value.pendingScene),
        ),
      (shouldPoll) => {
        stopPolling();
        if (shouldPoll) {
          pollTimer = setInterval(() => {
            void refreshBridgedState();
          }, POLL_INTERVAL_MS);
        }
      },
      { immediate: true },
    );

    function onVisibilityFocus() {
      if (typeof document !== "undefined" && document.hidden) return;
      if (!isDirectNovelOwner.value && activeSessionId.value) {
        void refreshBridgedState();
      }
    }

    if (typeof window !== "undefined") {
      window.addEventListener("focus", onVisibilityFocus);
    }

    onMounted(() => {
      if (typeof document !== "undefined") {
        document.addEventListener("mouseup", onDocumentMouseUp);
        document.addEventListener("keyup", onDocumentKeyUp);
        document.addEventListener("keydown", onDocumentKeyDown);
      }
    });

    onBeforeUnmount(() => {
      if (selectionDebounceTimer !== null) {
        clearTimeout(selectionDebounceTimer);
        selectionDebounceTimer = null;
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("mouseup", onDocumentMouseUp);
        document.removeEventListener("keyup", onDocumentKeyUp);
        document.removeEventListener("keydown", onDocumentKeyDown);
      }
    });

    onUnmounted(() => {
      unmounted = true;
      livePushSeq += 1;
      bridgedLivePushSeq += 1;
      overflowRefreshQueued = false;
      closeSocket();
      stopPolling();
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onVisibilityFocus);
      }
    });

    async function submitNovelText(rawText) {
      const text = String(rawText ?? "").trim();
      if (
        unmounted ||
        !text ||
        sendingInput.value ||
        continuingChapter.value ||
        composerLocked.value ||
        !runtimeActive.value
      ) {
        return;
      }
      const seq = ++actionSeq;
      const clearedComposer = text === composerDraft.value.trim();
      sendingInput.value = true;
      actionError.value = "";
      try {
        await callNovelOwner("submit_novel_input", { text });
        if (unmounted || seq !== actionSeq) return;
        if (clearedComposer) {
          composerDraft.value = "";
        }
      } catch (err) {
        if (!unmounted && seq === actionSeq) {
          actionError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === actionSeq) {
          sendingInput.value = false;
        }
      }
    }

    async function continueNovelChapter() {
      if (
        unmounted ||
        !canContinueChapter.value ||
        sendingInput.value ||
        continuingChapter.value ||
        composerLocked.value ||
        !runtimeActive.value
      ) {
        return;
      }
      const seq = ++continueChapterSeq;
      const sidSnap = activeSessionId.value;
      const cidSnap = activeCreatureId.value;
      const guidance = composerDraft.value.trim();
      const clearedComposer = Boolean(guidance);
      continuingChapter.value = true;
      actionError.value = "";
      try {
        const payload = guidance ? { guidance } : {};
        await callNovelOwner("continue_novel_chapter", payload);
        if (
          unmounted ||
          seq !== continueChapterSeq ||
          activeSessionId.value !== sidSnap ||
          activeCreatureId.value !== cidSnap
        ) {
          return;
        }
        if (clearedComposer) {
          composerDraft.value = "";
        }
      } catch (err) {
        if (
          !unmounted &&
          seq === continueChapterSeq &&
          activeSessionId.value === sidSnap &&
          activeCreatureId.value === cidSnap
        ) {
          actionError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === continueChapterSeq) {
          continuingChapter.value = false;
        }
      }
    }

    async function chooseOption(option) {
      if (
        !enableStoryChoices.value ||
        !option?.text ||
        sendingInput.value ||
        composerLocked.value ||
        !runtimeActive.value
      ) {
        return;
      }
      await submitNovelText(option.text);
    }

    function choicePreviewText(option) {
      if (!option || typeof option !== "object") return "";
      if (option.summary) return option.summary;
      return option.text && option.text !== option.label ? option.text : "";
    }

    watch(
      [
        () => activeSessionId.value,
        () => novelView.value.active,
        readerPlayerPersonaId,
        readerPlayerName,
        readerPlayerDescription,
      ],
      ([, isActive, personaId, pName, pDesc]) => {
        if (!isActive || readerPersonaDirty.value) return;
        readerPersonaMode.value = personaId || "__custom__";
        readerPersonaNameDraft.value = pName || "Player";
        readerPersonaDescDraft.value = pDesc || "";
      },
      { immediate: true },
    );

    watch(
      () => [activeSessionId.value, novelView.value.active],
      ([, isActive]) => {
        if (isActive) {
          void loadReaderPersonas();
        }
      },
      { immediate: true },
    );

    function presentationStyleLabel(styleKey) {
      if (styleKey === "prose") return t("presentationStyleProse");
      if (styleKey === "game") return t("presentationStyleGame");
      return t("presentationStyleInteractive");
    }

    async function loadReaderPersonas() {
      if (unmounted || !novelView.value.active) return;
      const seq = ++personasFetchSeq;
      try {
        const result = await callNovelOwner("list_personas", {});
        if (unmounted || seq !== personasFetchSeq) return;
        if (result && typeof result === "object") {
          catalogPersonas.value = normalizePersonaCatalogSlice(result).personas;
          return;
        }
      } catch {
        // Fall through to package catalog state when session list_personas is unavailable.
      }
      if (unmounted || seq !== personasFetchSeq || !kt?.api?.request) return;
      try {
        const resp = await kt.api.request({
          method: "POST",
          url: "../../extensions/owner/state",
          data: {
            owner: "package:kohaku-roleplay",
            session_id: "",
            creature_id: "",
          },
        });
        if (!unmounted && seq === personasFetchSeq && resp?.data?.state) {
          catalogPersonas.value = normalizePersonaCatalogSlice(resp.data.state).personas;
        }
      } catch {
        // Non-fatal: quick-switcher falls back to custom inline entry.
      }
    }

    function toggleReaderPersonaPopover() {
      personaPopoverOpen.value = !personaPopoverOpen.value;
      if (personaPopoverOpen.value) {
        presetPopoverOpen.value = false;
        void loadReaderPersonas();
      }
    }

    async function setPresentationStyle(nextStyle) {
      const normalized = normalizePresentationStyle(nextStyle);
      if (unmounted || presentationStyleBusy.value || !novelView.value.active) return;
      if (normalized === presentationStyle.value) return;
      const seq = ++presentationStyleSeq;
      const sidSnap = activeSessionId.value;
      presentationStyleBusy.value = true;
      actionError.value = "";
      try {
        await callNovelOwner("set_presentation_style", {
          style: normalized,
        });
      } catch (err) {
        if (!unmounted && seq === presentationStyleSeq && activeSessionId.value === sidSnap) {
          actionError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === presentationStyleSeq) {
          presentationStyleBusy.value = false;
        }
      }
    }

    async function applyReaderPersona(args) {
      if (unmounted || readerPersonaBusy.value || !canSwitchReaderPersona.value) return;
      const seq = ++personaPopoverSeq;
      const sidSnap = activeSessionId.value;
      readerPersonaBusy.value = true;
      actionError.value = "";
      try {
        await callNovelOwner("set_player_persona", args);
        if (!unmounted && seq === personaPopoverSeq && activeSessionId.value === sidSnap) {
          readerPersonaDirty.value = false;
          notify(t("sessionPersonaSavedToast"), "success");
        }
      } catch (err) {
        if (!unmounted && seq === personaPopoverSeq && activeSessionId.value === sidSnap) {
          actionError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === personaPopoverSeq) {
          readerPersonaBusy.value = false;
        }
      }
    }

    function onReaderPersonaSelectChange() {
      const selected = readerPersonaMode.value;
      if (selected === "__custom__") {
        readerPersonaDirty.value = true;
        return;
      }
      readerPersonaDirty.value = false;
      void applyReaderPersona({ personaId: selected });
    }

    function onReaderPersonaTextInput() {
      readerPersonaDirty.value = true;
      if (readerPersonaMode.value !== "__custom__") {
        readerPersonaMode.value = "__custom__";
      }
    }

    function saveCustomReaderPersona() {
      void applyReaderPersona({
        personaId: null,
        name: readerPersonaNameDraft.value.trim() || "Player",
        description: readerPersonaDescDraft.value.trim(),
      });
    }

    function prefillChoice(option) {
      if (
        !effectiveStoryChoices.value ||
        !option?.text ||
        sendingInput.value ||
        composerLocked.value ||
        !runtimeActive.value
      ) {
        return;
      }
      composerDraft.value = option.text;
      nextTick(() => {
        composerInputEl.value?.focus?.();
      });
    }

    async function toggleStoryChoices() {
      if (unmounted || storyChoicesBusy.value || !novelView.value.active) return;
      const seq = ++choicesToggleSeq;
      storyChoicesBusy.value = true;
      actionError.value = "";
      try {
        await callNovelOwner("set_story_choices", {
          enabled: !enableStoryChoices.value,
        });
      } catch (err) {
        if (!unmounted && seq === choicesToggleSeq) {
          actionError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === choicesToggleSeq) {
          storyChoicesBusy.value = false;
        }
      }
    }

    async function toggleDisplayRegex() {
      if (unmounted || displayRegexBusy.value || !novelView.value.active) return;
      const seq = ++displayRegexToggleSeq;
      displayRegexBusy.value = true;
      actionError.value = "";
      try {
        await callNovelOwner("set_display_regex", {
          enabled: !applyDisplayRegex.value,
        });
      } catch (err) {
        if (!unmounted && seq === displayRegexToggleSeq) {
          actionError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === displayRegexToggleSeq) {
          displayRegexBusy.value = false;
        }
      }
    }

    async function resumePendingScene() {
      const pending = novelView.value.pendingScene;
      if (unmounted || !pending || resumingScene.value) return;
      const sceneNum = pending.number;
      const seq = ++actionSeq;
      resumingScene.value = true;
      actionError.value = "";
      try {
        await callNovelOwner("resume_scene", { scene: sceneNum });
        if (unmounted || seq !== actionSeq) return;
        notify(t("novelResumeSentToast", { number: sceneNum }), "info");
      } catch (err) {
        if (!unmounted && seq === actionSeq) {
          actionError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === actionSeq) {
          resumingScene.value = false;
        }
      }
    }

    function triggerChapterCgUpload(chapterNumber) {
      if (uploadingCg.value || sendingInput.value || !runtimeActive.value) return;
      actionError.value = "";
      uploadTargetChapter.value = chapterNumber;
      cgInput.value?.click();
    }

    async function handleCgFileChange(event) {
      const file = event.target?.files?.[0];
      if (event.target) event.target.value = "";
      const targetNum = uploadTargetChapter.value;
      uploadTargetChapter.value = null;
      if (!file || targetNum === null || uploadingCg.value || !runtimeActive.value) return;

      const check = validateMediaImageFile(file, DEFAULT_MAX_NOVEL_MEDIA_BYTES);
      if (!check.ok) {
        actionError.value = t("sheetInvalidImageError", { mb: maxMediaMiB.value });
        return;
      }
      const seq = ++actionSeq;
      uploadingCg.value = true;
      actionError.value = "";
      try {
        const dataUrl = await readFileAsImageDataUrl(file, DEFAULT_MAX_NOVEL_MEDIA_BYTES);
        await callNovelOwner("upload_novel_media", {
          target: "chapter",
          number: targetNum,
          dataUrl,
          name: file.name || `chapter-${targetNum}`,
        });
        if (unmounted || seq !== actionSeq) return;
        notify(t("novelReaderCgUploadedToast"), "success");
      } catch (err) {
        if (!unmounted && seq === actionSeq) {
          actionError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === actionSeq) {
          uploadingCg.value = false;
        }
      }
    }

    async function inspectWorldbook(index) {
      if (worldbookLoading.value) return;
      const seq = ++worldbookSeq;
      worldbookLoading.value = true;
      worldbookError.value = "";
      try {
        const res = await callNovelOwner("novel_worldbook_detail", { index });
        if (unmounted || seq !== worldbookSeq) return;
        inspectedWorldbook.value = res || null;
      } catch (err) {
        if (!unmounted && seq === worldbookSeq) {
          worldbookError.value = err?.response?.data?.detail?.message || err?.message || String(err);
        }
      } finally {
        if (!unmounted && seq === worldbookSeq) {
          worldbookLoading.value = false;
        }
      }
    }

    function closeWorldbookInspector() {
      worldbookSeq += 1;
      inspectedWorldbook.value = null;
      worldbookError.value = "";
      worldbookLoading.value = false;
    }

    function exportNovelDocument(format) {
      if (!novelView.value.active || !chapters.value.length) return;
      const outFormat = format === "txt" ? "txt" : "md";
      const useFormatted = applyDisplayRegex.value && !rawEditMode.value;
      const exportView = {
        ...novelView.value,
        title: novelView.value.title || t("novelDefaultTitle"),
        chapters: chapters.value.map((ch) => ({
          ...ch,
          title: chapterHeadingLabel(ch),
        })),
      };
      const content = formatNovelExport(exportView, outFormat, useFormatted);
      const ext = outFormat === "txt" ? ".txt" : ".md";
      const baseName = sanitizeDownloadFilename(exportView.title, "json").replace(
        /\.json$/i,
        ext,
      );
      const mimeType =
        outFormat === "txt"
          ? "text/plain;charset=utf-8"
          : "text/markdown;charset=utf-8";
      const blob = new Blob([content], { type: mimeType });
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
      notify(t("novelReaderExportedToast", { filename: baseName }), "success");
    }

    function exportMarkdown() {
      exportNovelDocument("md");
    }

    function exportText() {
      exportNovelDocument("txt");
    }

    function openLibraryTab() {
      try {
        openTab("kohaku-roleplay/studio");
      } catch {
        // Ignore when tab navigation is unavailable.
      }
    }

    function refreshAll() {
      if (isDirectNovelOwner.value) {
        void refreshDirectorSession();
      } else {
        void discoverNovelSessions();
      }
    }

    return {
      props,
      owner,
      t,
      tocOpen,
      viewMode,
      paperTheme,
      fontFamily,
      fontSize,
      minFontSize: MIN_FONT_SIZE,
      maxFontSize: MAX_FONT_SIZE,
      discoveredSessions,
      activeSessionId,
      discovering,
      bridgeError,
      isDirectNovelOwner,
      isPackageOwner,
      novelState: activeRawState,
      novelView,
      runtimeActive,
      chapters,
      activeChapterNumber,
      activeChapterIndex,
      displayedChapters,
      latestChoices,
      enableStoryChoices,
      effectiveStoryChoices,
      presentationStyle,
      presentationStyleOptions: PRESENTATION_STYLES,
      presentationStyleLabel,
      presentationStyleBusy,
      setPresentationStyle,
      canSwitchReaderPersona,
      catalogPersonas,
      personaPopoverOpen,
      readerPersonaMode,
      readerPersonaNameDraft,
      readerPersonaDescDraft,
      readerPersonaBusy,
      readerPlayerName,
      matchedReaderPersona,
      toggleReaderPersonaPopover,
      onReaderPersonaSelectChange,
      onReaderPersonaTextInput,
      saveCustomReaderPersona,
      applyDisplayRegex,
      displayRegexCount,
      hasFormattedChapter,
      rawEditMode,
      displayRegexBusy,
      choicesCollapsed,
      storyChoicesBusy,
      composerLocked,
      canContinueChapter,
      continuingChapter,
      composerDraft,
      composerInputEl,
      composerPlaceholder,
      sendingInput,
      resumingScene,
      uploadingCg,
      actionError,
      cgInput,
      stageEl,
      inspectedWorldbook,
      inspectedEntries,
      inspectedDiagnostics,
      worldbookLoading,
      worldbookError,
      presetPopoverOpen,
      sessionPresetRevision,
      callDirectorPresetAction,
      refreshDirectorSession,
      revision,
      branchOverviewEntries,
      selectionLock,
      selectionPreviewText,
      rewriteDrawerOpen,
      rewriteMode,
      rewriteInstruction,
      rewritePlayerInput,
      mutatingRevision,
      rewriteError,
      chapterParagraphs,
      isChapterFormatted,
      formattedChapterParagraphs,
      setRawEditMode,
      paragraphSegments,
      isRevisionChapter,
      activeVariantIdForChapter,
      variantModeLabel,
      activeVariantLabel,
      lockSelectionSpan,
      handleStageSelection,
      clearSelectionStudio,
      updateSelectionPreview,
      handleSuggestSpan,
      handleApplySpanEdit,
      toggleRewriteDrawer,
      selectSceneVariant,
      submitSceneRewrite,
      closeFullscreen,
      actorDisplayName,
      formatActorsList,
      chapterHeadingLabel,
      selectChapter,
      stepChapter,
      adjustFontSize,
      onSessionSelectChange,
      submitNovelText,
      continueNovelChapter,
      chooseOption,
      choicePreviewText,
      prefillChoice,
      toggleStoryChoices,
      toggleDisplayRegex,
      resumePendingScene,
      triggerChapterCgUpload,
      handleCgFileChange,
      inspectWorldbook,
      closeWorldbookInspector,
      exportMarkdown,
      exportText,
      openLibraryTab,
      refreshAll,
    };
  },
  template: `
    <section
      class="ktrp-reader-root"
      :data-theme="paperTheme"
      :data-font="fontFamily"
      :data-view-mode="viewMode"
      data-testid="kt-rp-novel-reader"
    >
      <!-- Literary Reader Toolbar -->
      <header class="ktrp-reader-toolbar" data-testid="kt-rp-reader-toolbar">
        <div class="ktrp-reader-toolbar-left">
          <ActionButton
            size="sm"
            variant="ghost"
            :aria-expanded="String(tocOpen)"
            data-testid="kt-rp-reader-toc-toggle"
            @click="tocOpen = !tocOpen"
          >
            {{ t('novelReaderTocToggle') }}
          </ActionButton>

          <strong class="ktrp-reader-book-title" data-testid="kt-rp-reader-title">
            {{ novelView.title || t('novelReaderTitle') }}
          </strong>

          <select
            v-if="discoveredSessions.length > 1"
            :value="activeSessionId"
            class="ktrp-select ktrp-reader-session-select"
            :aria-label="t('novelReaderSessionLabel')"
            data-testid="kt-rp-reader-session-select"
            @change="onSessionSelectChange"
          >
            <option
              v-for="sess in discoveredSessions"
              :key="sess.sessionId"
              :value="sess.sessionId"
            >
              {{ sess.label }}
            </option>
          </select>
        </div>

        <div class="ktrp-reader-toolbar-controls">
          <div class="ktrp-reader-seg" role="group" data-testid="kt-rp-reader-view-mode">
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :class="{ 'is-active': viewMode === 'single' }"
              :aria-pressed="viewMode === 'single'"
              data-testid="kt-rp-reader-view-single"
              @click="viewMode = 'single'"
            >
              {{ t('novelReaderViewSingle') }}
            </button>
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :class="{ 'is-active': viewMode === 'continuous' }"
              :aria-pressed="viewMode === 'continuous'"
              data-testid="kt-rp-reader-view-continuous"
              @click="viewMode = 'continuous'"
            >
              {{ t('novelReaderViewContinuous') }}
            </button>
          </div>

          <div class="ktrp-reader-seg" role="group" data-testid="kt-rp-reader-theme">
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :class="{ 'is-active': paperTheme === 'parchment' }"
              :aria-pressed="paperTheme === 'parchment'"
              data-testid="kt-rp-reader-theme-parchment"
              @click="paperTheme = 'parchment'"
            >
              {{ t('novelReaderThemeParchment') }}
            </button>
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :class="{ 'is-active': paperTheme === 'paper' }"
              :aria-pressed="paperTheme === 'paper'"
              data-testid="kt-rp-reader-theme-paper"
              @click="paperTheme = 'paper'"
            >
              {{ t('novelReaderThemePaper') }}
            </button>
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :class="{ 'is-active': paperTheme === 'night' }"
              :aria-pressed="paperTheme === 'night'"
              data-testid="kt-rp-reader-theme-night"
              @click="paperTheme = 'night'"
            >
              {{ t('novelReaderThemeNight') }}
            </button>
          </div>

          <div class="ktrp-reader-seg" role="group" data-testid="kt-rp-reader-font-family">
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :class="{ 'is-active': fontFamily === 'serif' }"
              :aria-pressed="fontFamily === 'serif'"
              data-testid="kt-rp-reader-font-serif"
              @click="fontFamily = 'serif'"
            >
              {{ t('novelReaderFontSerif') }}
            </button>
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :class="{ 'is-active': fontFamily === 'sans' }"
              :aria-pressed="fontFamily === 'sans'"
              data-testid="kt-rp-reader-font-sans"
              @click="fontFamily = 'sans'"
            >
              {{ t('novelReaderFontSans') }}
            </button>
          </div>

          <div class="ktrp-reader-seg" role="group" data-testid="kt-rp-reader-font-size">
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :disabled="fontSize <= minFontSize"
              data-testid="kt-rp-reader-font-dec"
              @click="adjustFontSize(-1)"
            >
              {{ t('novelReaderFontDec') }}
            </button>
            <span class="ktrp-reader-font-readout" data-testid="kt-rp-reader-font-readout">
              {{ fontSize }}px
            </span>
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :disabled="fontSize >= maxFontSize"
              data-testid="kt-rp-reader-font-inc"
              @click="adjustFontSize(1)"
            >
              {{ t('novelReaderFontInc') }}
            </button>
          </div>

          <div
            v-if="novelView.active && ((applyDisplayRegex && hasFormattedChapter) || rawEditMode)"
            class="ktrp-reader-seg"
            role="group"
            :aria-label="t('novelReaderDisplayModeLabel')"
            data-testid="kt-rp-reader-display-mode"
          >
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :class="{ 'is-active': !rawEditMode }"
              :aria-pressed="String(!rawEditMode)"
              data-testid="kt-rp-reader-mode-formatted"
              @click="setRawEditMode(false)"
            >
              {{ t('novelReaderModeFormatted') }}
            </button>
            <button
              type="button"
              class="ktrp-reader-seg-btn"
              :class="{ 'is-active': rawEditMode }"
              :aria-pressed="String(rawEditMode)"
              data-testid="kt-rp-reader-mode-raw"
              @click="setRawEditMode(true)"
            >
              {{ t('novelReaderModeRawEdit') }}
            </button>
          </div>

          <ActionButton
            v-if="displayRegexCount > 0"
            size="sm"
            :variant="applyDisplayRegex ? 'secondary' : 'ghost'"
            :aria-pressed="String(applyDisplayRegex)"
            :disabled="!novelView.active || displayRegexBusy"
            data-testid="kt-rp-reader-display-regex-toggle"
            @click="toggleDisplayRegex"
          >
            {{
              applyDisplayRegex
                ? t('displayRegexStatusOn', { count: displayRegexCount })
                : t('displayRegexStatusOff', { count: displayRegexCount })
            }}
          </ActionButton>

          <ActionButton
            v-if="canSwitchReaderPersona"
            size="sm"
            :variant="personaPopoverOpen ? 'primary' : 'ghost'"
            :aria-expanded="String(personaPopoverOpen)"
            data-testid="kt-rp-reader-persona-toggle"
            @click="toggleReaderPersonaPopover"
          >
            {{ t('readerPersonaToolbarBtn', { name: readerPlayerName }) }}
          </ActionButton>

          <ActionButton
            size="sm"
            :variant="presetPopoverOpen ? 'primary' : 'ghost'"
            :aria-expanded="String(presetPopoverOpen)"
            :disabled="!novelView.active"
            data-testid="kt-rp-reader-preset-toggle"
            @click="presetPopoverOpen = !presetPopoverOpen"
          >
            {{ t('presetReaderToolbarBtn') }}
          </ActionButton>

          <div
            v-if="novelView.active"
            class="ktrp-reader-seg ktrp-reader-style-seg"
            role="group"
            :aria-label="t('presentationStyleLabel')"
            data-testid="kt-rp-reader-presentation-style"
          >
            <button
              v-for="styleKey in presentationStyleOptions"
              :key="styleKey"
              type="button"
              class="ktrp-reader-seg-btn"
              :class="{ 'is-active': presentationStyle === styleKey }"
              :aria-pressed="String(presentationStyle === styleKey)"
              :disabled="presentationStyleBusy"
              :data-testid="'kt-rp-reader-style-' + styleKey"
              @click="setPresentationStyle(styleKey)"
            >
              {{ presentationStyleLabel(styleKey) }}
            </button>
          </div>

          <ActionButton
            size="sm"
            :variant="enableStoryChoices ? 'secondary' : 'ghost'"
            :aria-pressed="String(enableStoryChoices)"
            :disabled="!novelView.active || storyChoicesBusy"
            :title="
              enableStoryChoices && presentationStyle === 'prose'
                ? t('presentationStyleProseChoicesPaused')
                : ''
            "
            data-testid="kt-rp-reader-story-choices-toggle"
            @click="toggleStoryChoices"
          >
            {{
              enableStoryChoices && presentationStyle === 'prose'
                ? t('storyChoicesPausedStatus')
                : enableStoryChoices
                  ? t('storyChoicesStatusOn')
                  : t('storyChoicesStatusOff')
            }}
          </ActionButton>

          <ActionButton
            size="sm"
            variant="ghost"
            icon="i-carbon-renew"
            :disabled="discovering"
            data-testid="kt-rp-reader-refresh-btn"
            @click="refreshAll"
          >
            {{ t('refresh') }}
          </ActionButton>

          <ActionButton
            size="sm"
            :disabled="!novelView.active || !chapters.length"
            data-testid="kt-rp-novel-export-md-btn"
            @click="exportMarkdown"
          >
            {{ t('novelReaderExportMd') }}
          </ActionButton>

          <ActionButton
            size="sm"
            variant="ghost"
            :disabled="!novelView.active || !chapters.length"
            data-testid="kt-rp-novel-export-txt-btn"
            @click="exportText"
          >
            {{ t('novelReaderExportTxt') }}
          </ActionButton>

          <ActionButton
            v-if="props.fullscreen"
            size="sm"
            variant="primary"
            data-testid="kt-rp-reader-close-fullscreen"
            @click="closeFullscreen"
          >
            {{ t('novelReaderCloseFullscreenBtn') }}
          </ActionButton>
        </div>
      </header>

      <div
        v-if="novelState && !runtimeActive"
        class="ktrp-banner ktrp-banner--warn ktrp-dormant-banner ktrp-reader-dormant-banner"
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

      <!-- Connection / Loading States -->
      <div
        v-if="!isDirectNovelOwner && !isPackageOwner && (owner.status.value === 'error' || owner.status.value === 'absent')"
        class="ktrp-banner ktrp-banner--error"
        role="alert"
        data-testid="kt-rp-reader-error"
      >
        <span>{{ t('loadFailed') }} <small v-if="owner.error.value">{{ owner.error.value }}</small></span>
        <ActionButton size="sm" @click="refreshAll">{{ t('retry') }}</ActionButton>
      </div>

      <div
        v-else-if="bridgeError"
        class="ktrp-banner ktrp-banner--error"
        role="alert"
        data-testid="kt-rp-reader-bridge-error"
      >
        <span>{{ bridgeError }}</span>
        <ActionButton size="sm" @click="refreshAll">{{ t('retry') }}</ActionButton>
      </div>

      <p
        v-else-if="!novelView.active && (discovering || (!isPackageOwner && owner.status.value !== 'ready'))"
        class="ktrp-muted ktrp-reader-status-msg"
        role="status"
        data-testid="kt-rp-reader-loading"
      >
        {{ t('loading') }}
      </p>

      <div
        v-else-if="!novelView.active"
        class="ktrp-empty ktrp-reader-empty-state"
        data-testid="kt-rp-reader-empty"
      >
        <p>{{ t('novelReaderNoActiveSessions') }}</p>
        <div class="ktrp-inline-actions" style="justify-content: center; margin-top: 0.5rem;">
          <ActionButton size="sm" variant="primary" @click="openLibraryTab">
            {{ t('openCardLibraryBtn') }}
          </ActionButton>
          <ActionButton size="sm" @click="refreshAll">
            {{ t('refresh') }}
          </ActionButton>
        </div>
      </div>

      <!-- Active Novel Reader Body -->
      <div v-else class="ktrp-reader-workspace">
        <!-- Collapsible TOC Sidebar -->
        <aside
          v-show="tocOpen"
          class="ktrp-reader-toc"
          data-testid="kt-rp-reader-toc"
        >
          <div class="ktrp-reader-toc-section">
            <div class="ktrp-box-head">{{ t('novelReaderChaptersTitle', { count: chapters.length }) }}</div>
            <div v-if="!chapters.length" class="ktrp-muted">{{ t('novelNoFacts') }}</div>
            <nav v-else class="ktrp-reader-toc-list" :aria-label="t('novelReaderChaptersTitle', { count: chapters.length })">
              <button
                v-for="ch in chapters"
                :key="ch.number"
                type="button"
                class="ktrp-reader-toc-item"
                :class="{ 'is-active': ch.number === activeChapterNumber }"
                :aria-current="ch.number === activeChapterNumber ? 'page' : undefined"
                :data-testid="'kt-rp-reader-toc-chapter-' + ch.number"
                @click="selectChapter(ch.number)"
              >
                <span class="ktrp-reader-toc-num">#{{ ch.number }}</span>
                <span class="ktrp-reader-toc-name">{{ chapterHeadingLabel(ch) }}</span>
              </button>
            </nav>
          </div>

          <div v-if="novelView.premise || novelView.narrator || novelView.style || novelView.sheetHint" class="ktrp-reader-toc-section" data-testid="kt-rp-reader-premise">
            <div class="ktrp-box-head">{{ t('novelPremiseTitle') }}</div>
            <div class="ktrp-chip-row">
              <span class="ktrp-chip">
                {{
                  novelView.playerMode === 'director'
                    ? t('novelModeDirectorBadge')
                    : t('novelModeProtagonistBadge')
                }}
              </span>
              <span v-if="novelView.narrator" class="ktrp-chip ktrp-chip--accent" data-testid="kt-rp-reader-narrator-badge">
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
              <span v-else class="ktrp-chip" data-testid="kt-rp-reader-narrator-badge">
                {{ t('novelNoNarratorBadge') }}
              </span>
              <span v-if="novelView.style" class="ktrp-chip ktrp-chip--accent" data-testid="kt-rp-reader-style-badge">
                {{ t('novelStyleCardBadge', { name: novelView.style.name }) }}
              </span>
            </div>
            <p v-if="novelView.premise" class="ktrp-muted ktrp-pre">{{ novelView.premise }}</p>
            <p v-if="novelView.sheetHint" class="ktrp-muted ktrp-pre">{{ novelView.sheetHint }}</p>
          </div>

          <div class="ktrp-reader-toc-section" data-testid="kt-rp-reader-worldbooks">
            <div class="ktrp-box-head">
              {{ t('novelWorldbooksTitle', { count: novelView.worldbooks.length }) }}
            </div>
            <p v-if="!novelView.worldbooks.length" class="ktrp-muted">{{ t('novelNoWorldbooks') }}</p>
            <div v-else class="ktrp-reader-toc-list">
              <button
                v-for="(wb, wbIdx) in novelView.worldbooks"
                :key="wb.id"
                type="button"
                class="ktrp-reader-toc-item"
                :data-testid="'kt-rp-reader-toc-worldbook-' + wbIdx"
                @click="inspectWorldbook(wbIdx)"
              >
                <span class="ktrp-reader-toc-name">{{ wb.name }}</span>
                <span class="ktrp-chip">{{ wb.entries }}</span>
              </button>
            </div>
          </div>

          <div v-if="novelView.cast.length" class="ktrp-reader-toc-section" data-testid="kt-rp-reader-toc-cast">
            <div class="ktrp-box-head">
              {{ t('novelReaderCastTitle', { count: novelView.cast.length }) }}
            </div>
            <div class="ktrp-reader-cast-chips">
              <div
                v-for="actor in novelView.cast"
                :key="actor.actor"
                class="ktrp-reader-cast-pill"
                :data-testid="'kt-rp-reader-cast-' + actor.actor"
              >
                <PortraitFrame
                  :card-id="actor.cardId"
                  :name="actor.name"
                  :has-portrait="actor.hasPortrait"
                  :variant="actor.portraitKey"
                  :custom-portrait-url="actor.customPortraitUrl"
                  arg-key="id"
                  size="sm"
                />
                <span>{{ actor.name }}</span>
                <span
                  v-if="actor.retired"
                  class="ktrp-chip"
                  data-testid="kt-rp-novel-cast-retired-badge"
                >
                  {{ t('novelCastRetiredBadge') }}
                </span>
              </div>
            </div>
          </div>
        </aside>

        <!-- Book Reading Stage + Interactive Bar -->
        <div class="ktrp-reader-main">
          <!-- Optional Live Style Preset Popover Drawer -->
          <div
            v-if="personaPopoverOpen && canSwitchReaderPersona"
            class="ktrp-card-box ktrp-reader-preset-popover ktrp-reader-persona-popover"
            data-testid="kt-rp-reader-persona-popover"
          >
            <div class="ktrp-row-between ktrp-reader-preset-popover-head">
              <div class="ktrp-inline-actions">
                <strong>{{ t('sessionPersonaSwitcherTitle') }}</strong>
                <span class="ktrp-chip ktrp-chip--accent" data-testid="kt-rp-reader-persona-active-name">
                  {{ readerPlayerName }}
                </span>
                <span v-if="matchedReaderPersona" class="ktrp-chip">
                  {{ matchedReaderPersona.name }}
                </span>
                <span v-else class="ktrp-chip">
                  {{ t('sessionPersonaCustomTag') }}
                </span>
              </div>
              <ActionButton
                size="sm"
                variant="ghost"
                data-testid="kt-rp-reader-persona-close-btn"
                @click="personaPopoverOpen = false"
              >
                {{ t('dismissBtn') }}
              </ActionButton>
            </div>
            <div class="ktrp-stack">
              <div class="ktrp-field-block">
                <label class="ktrp-label" for="ktrp-reader-persona-select">{{ t('userPersonaSelectLabel') }}</label>
                <select
                  id="ktrp-reader-persona-select"
                  v-model="readerPersonaMode"
                  class="ktrp-select"
                  :disabled="readerPersonaBusy"
                  data-testid="kt-rp-reader-persona-select"
                  @change="onReaderPersonaSelectChange"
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
              <div class="ktrp-form-grid">
                <div class="ktrp-field-block">
                  <label class="ktrp-label" for="ktrp-reader-persona-name-input">{{ t('playerName') }}</label>
                  <input
                    id="ktrp-reader-persona-name-input"
                    v-model="readerPersonaNameDraft"
                    type="text"
                    class="ktrp-input"
                    maxlength="80"
                    :disabled="readerPersonaBusy"
                    data-testid="kt-rp-reader-persona-name-input"
                    @input="onReaderPersonaTextInput"
                  />
                </div>
                <div class="ktrp-field-block">
                  <label class="ktrp-label" for="ktrp-reader-persona-desc-input">{{ t('playerDescription') }}</label>
                  <textarea
                    id="ktrp-reader-persona-desc-input"
                    v-model="readerPersonaDescDraft"
                    rows="2"
                    class="ktrp-textarea"
                    maxlength="4000"
                    :disabled="readerPersonaBusy"
                    data-testid="kt-rp-reader-persona-desc-input"
                    @input="onReaderPersonaTextInput"
                  />
                </div>
              </div>
              <div class="ktrp-row-end">
                <ActionButton
                  size="sm"
                  variant="primary"
                  :disabled="readerPersonaBusy || !readerPersonaNameDraft.trim()"
                  data-testid="kt-rp-reader-persona-apply-btn"
                  @click="saveCustomReaderPersona"
                >
                  {{ t('sessionPersonaApplyCustomBtn') }}
                </ActionButton>
              </div>
            </div>
          </div>

          <div
            v-if="presetPopoverOpen"
            class="ktrp-card-box ktrp-reader-preset-popover"
            data-testid="kt-rp-reader-preset-popover"
          >
            <div class="ktrp-row-between ktrp-reader-preset-popover-head">
              <strong>{{ t('presetControlsTitle') }}</strong>
              <ActionButton
                size="sm"
                variant="ghost"
                data-testid="kt-rp-reader-preset-close-btn"
                @click="presetPopoverOpen = false"
              >
                {{ t('dismissBtn') }}
              </ActionButton>
            </div>
            <PresetControls
              :key="'reader-preset:' + activeSessionId"
              :preset="novelState?.preset || null"
              :preset-revision="sessionPresetRevision"
              :isolation="novelState?.isolation || null"
              :provider-capabilities="novelState?.providerCapabilities || null"
              :call-action="callDirectorPresetAction"
              :refresh-session="refreshDirectorSession"
              :disabled="false"
              compact
            />
          </div>

          <!-- Optional Read-Only Worldbook Inspector Banner -->
          <div
            v-if="worldbookLoading || worldbookError || inspectedWorldbook"
            class="ktrp-card-box ktrp-reader-wb-drawer"
            data-testid="kt-rp-reader-worldbook-drawer"
          >
            <div class="ktrp-row-between">
              <strong>
                {{
                  inspectedWorldbook
                    ? t('novelReaderWorldbookInspectTitle', { name: inspectedWorldbook.name })
                    : t('loading')
                }}
              </strong>
              <ActionButton
                size="sm"
                variant="ghost"
                data-testid="kt-rp-reader-worldbook-close-btn"
                @click="closeWorldbookInspector"
              >
                {{ t('novelReaderCloseWorldbookBtn') }}
              </ActionButton>
            </div>
            <p v-if="worldbookLoading" class="ktrp-muted">{{ t('loading') }}</p>
            <p v-else-if="worldbookError" class="ktrp-error-inline">{{ worldbookError }}</p>
            <div v-else-if="inspectedWorldbook" class="ktrp-stack">
              <span v-if="inspectedDiagnostics" class="ktrp-muted">
                {{
                  t('worldbookDiagSummary', {
                    supported: inspectedDiagnostics.supportedEntries,
                    total: inspectedDiagnostics.totalEntries,
                    skipped: inspectedDiagnostics.skippedEntries,
                  })
                }}
              </span>
              <div class="ktrp-reader-wb-entries">
                <div
                  v-for="entry in inspectedEntries"
                  :key="entry.index"
                  class="ktrp-sub-card"
                >
                  <strong>{{ entry.name || t('worldbookEntryUntitled', { index: entry.index + 1 }) }}</strong>
                  <p class="ktrp-muted ktrp-pre">{{ entry.content || t('worldbookEntryEmptyContent') }}</p>
                </div>
              </div>
            </div>
          </div>

          <!-- Compact Novel Latest-Scene Branch Switcher -->
          <details
            v-if="branchOverviewEntries.length"
            open
            class="ktrp-card-box ktrp-diag-details ktrp-reader-wb-drawer"
            data-testid="kt-rp-novel-branches-panel"
          >
            <summary class="ktrp-diag-summary">
              <span class="ktrp-inline-actions">
                <strong class="ktrp-box-head">{{ t('novelBranchesTitle') }}</strong>
                <span class="ktrp-chip">
                  {{ t('novelReaderChapterLabel', { number: branchOverviewEntries[0].sceneNumber }) }}
                </span>
                <span class="ktrp-chip ktrp-chip--accent">
                  {{ branchOverviewEntries[0].variants.length }}
                </span>
              </span>
            </summary>
            <div class="ktrp-diag-body ktrp-stack">
              <div
                v-for="branchEntry in branchOverviewEntries"
                :key="'branch-' + branchEntry.sceneNumber"
                class="ktrp-stack"
              >
                <div
                  v-for="(variant, vIdx) in branchEntry.variants"
                  :key="variant.id || vIdx"
                  class="ktrp-inline-actions"
                >
                  <ActionButton
                    size="sm"
                    :variant="variant.active ? 'primary' : 'ghost'"
                    :aria-pressed="String(variant.active)"
                    :disabled="
                      composerLocked ||
                      mutatingRevision ||
                      !runtimeActive ||
                      branchEntry.canSwitch === false ||
                      variant.active
                    "
                    :data-testid="'kt-rp-novel-branch-variant-' + variant.index"
                    @click="selectSceneVariant(variant.index)"
                  >
                    {{ variant.label || variantModeLabel(variant.mode) }}
                  </ActionButton>
                  <span v-if="variant.summary" class="ktrp-muted ktrp-director-hint">
                    {{ variant.summary }}
                  </span>
                </div>
              </div>
            </div>
          </details>

          <input
            ref="cgInput"
            type="file"
            accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
            hidden
            tabindex="-1"
            :disabled="uploadingCg || !runtimeActive"
            data-testid="kt-rp-reader-upload-cg-input"
            @change="handleCgFileChange"
          />

          <div
            ref="stageEl"
            class="ktrp-reader-stage"
            :style="{ '--ktrp-reader-font-size': fontSize + 'px' }"
            data-testid="kt-rp-reader-stage"
          >
            <div class="ktrp-reader-page">
              <div
                v-if="!displayedChapters.length"
                class="ktrp-empty ktrp-reader-no-chapters"
                data-testid="kt-rp-reader-no-chapters"
              >
                {{ t('novelReaderNoChapters') }}
              </div>

              <article
                v-for="ch in displayedChapters"
                :key="ch.number"
                class="ktrp-reader-chapter"
                :data-chapter-number="ch.number"
                :data-testid="'kt-rp-reader-chapter-' + ch.number"
              >
                <header class="ktrp-reader-chapter-head">
                  <div class="ktrp-row-between">
                    <div>
                      <span class="ktrp-reader-chapter-eyebrow">
                        {{
                          ch.number === 0
                            ? t('novelReaderPrologueLabel')
                            : t('novelReaderChapterLabel', { number: ch.number })
                        }}
                      </span>
                      <h2 class="ktrp-reader-chapter-title">{{ chapterHeadingLabel(ch) }}</h2>
                    </div>
                    <div class="ktrp-inline-actions">
                      <span
                        v-if="isChapterFormatted(ch)"
                        class="ktrp-chip"
                        data-testid="kt-rp-reader-formatted-badge"
                      >
                        {{ t('novelReaderModeFormatted') }}
                      </span>
                      <div
                        v-if="isRevisionChapter(ch) && revision.variantCount > 1"
                        class="ktrp-reader-variant-switcher"
                        data-testid="kt-rp-variant-switcher"
                      >
                        <button
                          type="button"
                          class="ktrp-reader-seg-btn"
                          :aria-label="t('variantPrevLabel')"
                          :disabled="composerLocked || mutatingRevision || !runtimeActive || revision.activeIndex <= 0"
                          data-testid="kt-rp-variant-prev"
                          @click="selectSceneVariant(revision.activeIndex - 1)"
                        >
                          &lt;
                        </button>
                        <span class="ktrp-reader-variant-status">
                          {{ revision.activeIndex + 1 }} / {{ revision.variantCount }}
                          <span class="ktrp-chip">{{ activeVariantLabel(revision) }}</span>
                        </span>
                        <button
                          type="button"
                          class="ktrp-reader-seg-btn"
                          :aria-label="t('variantNextLabel')"
                          :disabled="composerLocked || mutatingRevision || !runtimeActive || revision.activeIndex >= revision.variantCount - 1"
                          data-testid="kt-rp-variant-next"
                          @click="selectSceneVariant(revision.activeIndex + 1)"
                        >
                          &gt;
                        </button>
                      </div>

                      <ActionButton
                        v-if="isRevisionChapter(ch)"
                        size="sm"
                        :variant="rewriteDrawerOpen ? 'primary' : 'ghost'"
                        :disabled="composerLocked || mutatingRevision || !runtimeActive || (!revision.canDirectorRewrite && !revision.canFullRerun)"
                        data-testid="kt-rp-scene-rewrite-toggle"
                        @click="toggleRewriteDrawer"
                      >
                        {{ rewriteDrawerOpen ? t('sceneRewriteCloseBtn') : t('sceneRewriteToggleBtn') }}
                      </ActionButton>

                      <ActionButton
                        size="sm"
                        variant="ghost"
                        :disabled="uploadingCg || sendingInput || !runtimeActive"
                        :data-testid="
                          ch.number === activeChapterNumber
                            ? 'kt-rp-reader-upload-cg'
                            : 'kt-rp-reader-upload-cg-' + ch.number
                        "
                        @click="triggerChapterCgUpload(ch.number)"
                      >
                        {{ uploadingCg ? t('novelReaderUploadingCg') : t('novelReaderUploadCgBtn') }}
                      </ActionButton>
                    </div>
                  </div>

                  <div
                    v-if="isRevisionChapter(ch) && rewriteDrawerOpen"
                    class="ktrp-card-box ktrp-reader-rewrite-drawer"
                    data-testid="kt-rp-scene-rewrite-panel"
                  >
                    <div class="ktrp-field-block">
                      <label class="ktrp-label" for="ktrp-rewrite-mode">{{ t('sceneRewriteModeLabel') }}</label>
                      <select
                        id="ktrp-rewrite-mode"
                        v-model="rewriteMode"
                        class="ktrp-select"
                        :disabled="mutatingRevision || !runtimeActive"
                        data-testid="kt-rp-rewrite-mode"
                      >
                        <option value="director_only" :disabled="!revision.canDirectorRewrite">
                          {{ t('sceneRewriteDirectorOnly') }}
                        </option>
                        <option value="full_rerun" :disabled="!revision.canFullRerun">
                          {{ t('sceneRewriteFullRerun') }}
                        </option>
                      </select>
                    </div>

                    <div v-if="rewriteMode === 'director_only'" class="ktrp-inline-actions">
                      <span class="ktrp-muted">{{ t('sceneRewriteDirectorNote') }}</span>
                      <span v-if="revision.hasCachedReports" class="ktrp-chip ktrp-chip--accent">
                        {{ t('sceneRewriteCachedReportsBadge') }}
                      </span>
                    </div>
                    <p v-else class="ktrp-muted">{{ t('sceneRewriteFullRerunNote') }}</p>

                    <div v-if="rewriteMode === 'full_rerun'" class="ktrp-field-block">
                      <label class="ktrp-label" for="ktrp-rewrite-player-input">
                        {{ t('sceneRewritePlayerInputLabel') }}
                      </label>
                      <textarea
                        id="ktrp-rewrite-player-input"
                        v-model="rewritePlayerInput"
                        rows="2"
                        class="ktrp-textarea"
                        :disabled="mutatingRevision || !runtimeActive"
                        :placeholder="t('sceneRewritePlayerInputPlaceholder')"
                        data-testid="kt-rp-rewrite-player-input"
                      />
                    </div>

                    <div class="ktrp-field-block">
                      <label class="ktrp-label" for="ktrp-rewrite-instruction">
                        {{ t('sceneRewriteInstructionLabel') }}
                      </label>
                      <textarea
                        id="ktrp-rewrite-instruction"
                        v-model="rewriteInstruction"
                        rows="2"
                        class="ktrp-textarea"
                        :disabled="mutatingRevision || !runtimeActive"
                        :placeholder="t('sceneRewriteInstructionPlaceholder')"
                        data-testid="kt-rp-rewrite-instruction"
                      />
                    </div>

                    <div
                      v-if="rewriteError"
                      class="ktrp-banner ktrp-banner--error"
                      role="alert"
                      data-testid="kt-rp-rewrite-error"
                    >
                      <span>{{ rewriteError }}</span>
                    </div>

                    <div class="ktrp-row-end">
                      <ActionButton
                        size="sm"
                        variant="primary"
                        :disabled="composerLocked || mutatingRevision || !runtimeActive"
                        data-testid="kt-rp-rewrite-submit"
                        @click="submitSceneRewrite"
                      >
                        {{ mutatingRevision ? t('sceneRewriteSubmittingBtn') : t('sceneRewriteSubmitBtn') }}
                      </ActionButton>
                    </div>
                  </div>

                  <div v-if="ch.actors.length" class="ktrp-chip-row" data-testid="kt-rp-reader-chapter-actors">
                    <span
                      v-for="actorId in ch.actors"
                      :key="actorId"
                      class="ktrp-chip"
                    >
                      {{ actorDisplayName(actorId) }}
                    </span>
                  </div>
                </header>

                <figure
                  v-if="ch.imageUrl"
                  class="ktrp-reader-figure"
                  :data-testid="'kt-rp-reader-chapter-image-' + ch.number"
                >
                  <img
                    :src="ch.imageUrl"
                    :alt="ch.imageCaption || chapterHeadingLabel(ch)"
                    class="ktrp-reader-cg"
                  />
                  <figcaption v-if="ch.imageCaption" class="ktrp-reader-caption">
                    {{ ch.imageCaption }}
                  </figcaption>
                </figure>

                <div
                  v-if="isChapterFormatted(ch)"
                  class="ktrp-reader-prose is-formatted"
                  data-testid="kt-rp-reader-formatted-prose"
                >
                  <div
                    v-if="!formattedChapterParagraphs(ch).length"
                    class="ktrp-reader-para-row"
                    data-testid="kt-rp-reader-formatted-empty"
                  >
                    <p class="ktrp-reader-paragraph ktrp-reader-para ktrp-muted">
                      {{ t('displayRegexEmptyOutput') }}
                    </p>
                  </div>
                  <template v-else>
                    <div
                      v-for="(para, pIdx) in formattedChapterParagraphs(ch)"
                      :key="'fmt-' + ch.number + '-' + pIdx"
                      class="ktrp-reader-para-row"
                    >
                      <p class="ktrp-reader-paragraph ktrp-reader-para">{{ para }}</p>
                    </div>
                  </template>
                </div>
                <div
                  v-else
                  class="ktrp-reader-prose"
                  data-testid="kt-rp-reader-raw-prose"
                >
                  <div
                    v-for="(para, pIdx) in chapterParagraphs(ch)"
                    :key="ch.number + '-' + para.start + '-' + pIdx"
                    class="ktrp-reader-para-row"
                  >
                    <p
                      class="ktrp-reader-paragraph ktrp-reader-para"
                      :data-chapter-number="ch.number"
                      :data-para-start="para.start"
                      :data-para-end="para.end"
                    ><template v-for="(seg, sIdx) in paragraphSegments(ch, para)" :key="sIdx"><mark
                      v-if="seg.kind === 'mark'"
                      class="ktrp-reader-selection-mark"
                      :class="{ 'is-preview': seg.isPreview }"
                      :data-orig-start="seg.origStart"
                      :data-orig-end="seg.origEnd"
                      data-testid="kt-rp-reader-selection-mark"
                    >{{ seg.text }}</mark><template v-else>{{ seg.text }}</template></template></p>
                    <button
                      v-if="!composerLocked && runtimeActive"
                      type="button"
                      class="ktrp-para-quick-select"
                      data-testid="kt-rp-para-quick-select"
                      @click.stop="lockSelectionSpan(ch.number, para.start, para.end)"
                    >
                      {{ t('novelParaQuickSelectBtn') }}
                    </button>
                  </div>
                </div>
              </article>

              <!-- Single-chapter pagination controls -->
              <div
                v-if="viewMode === 'single' && chapters.length > 1"
                class="ktrp-reader-pagination"
                data-testid="kt-rp-reader-pagination"
              >
                <ActionButton
                  size="sm"
                  variant="ghost"
                  :disabled="activeChapterIndex <= 0"
                  data-testid="kt-rp-reader-prev-btn"
                  @click="stepChapter(-1)"
                >
                  {{ t('novelReaderPrevChapter') }}
                </ActionButton>
                <span class="ktrp-muted">
                  {{ activeChapterIndex + 1 }} / {{ chapters.length }}
                </span>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  :disabled="activeChapterIndex < 0 || activeChapterIndex >= chapters.length - 1"
                  data-testid="kt-rp-reader-next-btn"
                  @click="stepChapter(1)"
                >
                  {{ t('novelReaderNextChapter') }}
                </ActionButton>
              </div>

              <!-- Live Rehearsal Footer -->
              <div
                v-if="novelView.pendingScene || novelView.isProcessing"
                class="ktrp-reader-rehearsal"
                role="status"
                data-testid="kt-rp-reader-rehearsal-footer"
              >
                <div class="ktrp-row-between">
                  <div class="ktrp-inline-actions">
                    <strong v-if="novelView.isProcessing">
                      {{ t('novelReaderRehearsalProcessing') }}
                    </strong>
                    <span v-if="novelView.pendingScene" class="ktrp-chip ktrp-chip--accent">
                      {{ t('novelScenePending', { number: novelView.pendingScene.number }) }}
                    </span>
                  </div>
                  <ActionButton
                    v-if="novelView.pendingScene"
                    size="sm"
                    :disabled="resumingScene || novelView.isProcessing"
                    data-testid="kt-rp-reader-resume-btn"
                    @click="resumePendingScene"
                  >
                    {{ resumingScene ? t('novelResumingBtn') : t('novelResumeBtn') }}
                  </ActionButton>
                </div>
                <div v-if="novelView.pendingScene" class="ktrp-chip-row">
                  <span v-if="novelView.pendingScene.waiting.length" class="ktrp-chip">
                    {{ t('novelWaitingActors', { actors: formatActorsList(novelView.pendingScene.waiting) }) }}
                  </span>
                  <span v-if="novelView.pendingScene.reported.length" class="ktrp-chip">
                    {{ t('novelReportedActors', { actors: formatActorsList(novelView.pendingScene.reported) }) }}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <!-- Bottom Interactive Bar -->
          <footer class="ktrp-reader-composer" data-testid="kt-rp-reader-composer">
            <div
              v-if="actionError"
              class="ktrp-banner ktrp-banner--error"
              role="alert"
              data-testid="kt-rp-reader-action-error"
            >
              <span>{{ actionError }}</span>
            </div>

            <div
              v-if="effectiveStoryChoices && latestChoices && latestChoices.options.length"
              class="ktrp-reader-choices"
              data-testid="kt-rp-reader-choices"
            >
              <div class="ktrp-choices-head">
                <span class="ktrp-choices-prompt">
                  {{ latestChoices.prompt || t('choicesPromptDefault') }}
                </span>
                <ActionButton
                  size="sm"
                  variant="ghost"
                  :aria-expanded="String(!choicesCollapsed)"
                  data-testid="kt-rp-reader-choices-collapse"
                  @click="choicesCollapsed = !choicesCollapsed"
                >
                  {{ choicesCollapsed ? t('storyChoicesExpandBtn') : t('storyChoicesCollapseBtn') }}
                </ActionButton>
              </div>
              <div v-show="!choicesCollapsed" class="ktrp-branch-grid">
                <div
                  v-for="(opt, idx) in latestChoices.options"
                  :key="idx"
                  class="ktrp-branch-card"
                  data-testid="kt-rp-reader-choice-card"
                  :data-choice-index="idx"
                >
                  <div class="ktrp-branch-head">
                    <span v-if="opt.tag" class="ktrp-branch-tag">{{ opt.tag }}</span>
                    <strong class="ktrp-branch-label">{{ opt.label }}</strong>
                  </div>
                  <p v-if="choicePreviewText(opt)" class="ktrp-branch-preview">
                    {{ choicePreviewText(opt) }}
                  </p>
                  <div class="ktrp-branch-actions">
                    <ActionButton
                      size="sm"
                      :disabled="sendingInput || composerLocked || !runtimeActive"
                      data-testid="kt-rp-reader-choice-btn"
                      :data-choice-index="idx"
                      @click="chooseOption(opt)"
                    >
                      {{ t('storyChoicesSendBtn') }}
                    </ActionButton>
                    <ActionButton
                      size="sm"
                      variant="ghost"
                      :disabled="sendingInput || composerLocked || !runtimeActive"
                      data-testid="kt-rp-reader-choice-edit-btn"
                      :data-choice-index="idx"
                      @click.stop="prefillChoice(opt)"
                    >
                      {{ t('storyChoicesEditBtn') }}
                    </ActionButton>
                  </div>
                </div>
              </div>
            </div>

            <p
              v-if="!runtimeActive"
              class="ktrp-muted"
              data-testid="kt-rp-reader-composer-dormant-hint"
            >
              {{ t('novelReaderDormantComposerHint') }}
            </p>

            <div class="ktrp-reader-input-row">
              <textarea
                ref="composerInputEl"
                v-model="composerDraft"
                rows="2"
                class="ktrp-textarea ktrp-reader-textarea"
                :disabled="sendingInput || continuingChapter || composerLocked || !runtimeActive"
                :placeholder="!runtimeActive ? t('novelReaderInputDormantPlaceholder') : composerPlaceholder"
                data-testid="kt-rp-reader-input"
                @keydown.ctrl.enter.prevent="submitNovelText(composerDraft)"
                @keydown.meta.enter.prevent="submitNovelText(composerDraft)"
              />
              <div class="ktrp-inline-actions">
                <ActionButton
                  v-if="canContinueChapter"
                  variant="secondary"
                  :disabled="sendingInput || continuingChapter || composerLocked || !runtimeActive"
                  :title="!runtimeActive ? t('dormantActionBlocked') : t('novelReaderContinueChapterHint')"
                  data-testid="kt-rp-novel-continue-btn"
                  @click="continueNovelChapter"
                >
                  {{ continuingChapter ? t('novelReaderContinuingBtn') : t('novelReaderContinueBtn') }}
                </ActionButton>
                <ActionButton
                  variant="primary"
                  :disabled="sendingInput || continuingChapter || composerLocked || !runtimeActive || !composerDraft.trim()"
                  data-testid="kt-rp-reader-send-btn"
                  @click="submitNovelText(composerDraft)"
                >
                  {{ sendingInput ? t('novelReaderSendingBtn') : t('novelReaderSendBtn') }}
                </ActionButton>
              </div>
            </div>
          </footer>
        </div>

        <!-- Mode 1 Docked Selection Studio Side/Bottom Panel -->
        <SelectionStudioPanel
          v-if="selectionLock"
          :selection-lock="selectionLock"
          :locked="composerLocked || mutatingRevision || !runtimeActive"
          :on-suggest="handleSuggestSpan"
          :on-apply="handleApplySpanEdit"
          @preview="updateSelectionPreview"
          @close="clearSelectionStudio"
        />
      </div>
    </section>
  `,
};
