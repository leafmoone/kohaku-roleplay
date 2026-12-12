import {
  nonNegativeInt,
  normalizeChoicesPayload,
  normalizeOptionalId,
  normalizePresentationStyle,
  normalizeStateFields,
  resolveEffectiveStoryChoices,
} from "./sharedHelpers.js";

/**
 * Normalize a character sheet structure ({ meters, entries, lists }) without mutating input.
 */
export function normalizeSheet(rawSheet) {
  const src = rawSheet && typeof rawSheet === "object" && !Array.isArray(rawSheet) ? rawSheet : {};
  const rawMeters = Array.isArray(src.meters) ? src.meters : [];
  const rawEntries = Array.isArray(src.entries) ? src.entries : [];
  const rawLists = Array.isArray(src.lists) ? src.lists : [];

  const meters = [];
  for (const item of rawMeters) {
    if (!item || typeof item !== "object") continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    const current = Number(item.current);
    if (!key || !Number.isFinite(current)) continue;
    const rawMax = item.max === null || item.max === undefined ? null : Number(item.max);
    meters.push({
      key,
      label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : key,
      current,
      max: rawMax !== null && Number.isFinite(rawMax) ? rawMax : null,
      unit: typeof item.unit === "string" ? item.unit : "",
      visibility: item.visibility === "private" ? "private" : "public",
    });
  }

  const entries = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== "object") continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key) continue;
    entries.push({
      key,
      label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : key,
      value: typeof item.value === "string" ? item.value : String(item.value ?? ""),
      visibility: item.visibility === "private" ? "private" : "public",
    });
  }

  const lists = [];
  for (const item of rawLists) {
    if (!item || typeof item !== "object") continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key) continue;
    const items = Array.isArray(item.items) ? item.items.map((v) => String(v ?? "")).filter(Boolean) : [];
    lists.push({
      key,
      label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : key,
      items,
      visibility: item.visibility === "private" ? "private" : "public",
    });
  }

  return { meters, entries, lists };
}

/**
 * Normalize an actor's layered perspective memory ({ impressions, facts_witnessed, beliefs, summary }).
 */
export function normalizeActorMemory(rawMemory) {
  const src = rawMemory && typeof rawMemory === "object" && !Array.isArray(rawMemory) ? rawMemory : {};
  const rawImpressions =
    src.impressions && typeof src.impressions === "object" && !Array.isArray(src.impressions)
      ? src.impressions
      : {};
  const impressions = {};
  for (const [target, note] of Object.entries(rawImpressions)) {
    const cleanTarget = String(target || "").trim();
    const cleanNote = String(note ?? "").trim();
    if (cleanTarget && cleanNote) {
      impressions[cleanTarget] = cleanNote;
    }
  }
  const factsWitnessed = Array.isArray(src.facts_witnessed)
    ? src.facts_witnessed.map((v) => String(v ?? "").trim()).filter(Boolean)
    : [];
  const beliefs = Array.isArray(src.beliefs)
    ? src.beliefs.map((v) => String(v ?? "").trim()).filter(Boolean)
    : [];
  const summary = typeof src.summary === "string" ? src.summary.trim() : "";
  return {
    impressions,
    facts_witnessed: factsWitnessed,
    beliefs,
    summary,
  };
}

/**
 * Normalize novel chapter choices object ({ prompt, options }) into clickable options.
 */
export function normalizeNovelChoices(rawChoices) {
  return normalizeChoicesPayload(rawChoices);
}

/**
 * Normalize a novel chapter record for the Novel Reader stage and TOC.
 */
export function normalizeNovelChapter(rawChapter, fallbackIndex) {
  const src = rawChapter && typeof rawChapter === "object" ? rawChapter : {};
  const parsedNum = Number(src.number);
  const number = Number.isInteger(parsedNum) && parsedNum >= 0 ? parsedNum : fallbackIndex;
  const prose = typeof src.prose === "string" ? src.prose : "";
  const cleanProse = typeof src.cleanProse === "string" ? src.cleanProse : prose;
  const displayProse = typeof src.displayProse === "string" ? src.displayProse : null;
  const actors = Array.isArray(src.actors)
    ? src.actors.map((a) => String(a ?? "").trim()).filter(Boolean)
    : [];
  return {
    number,
    title: typeof src.title === "string" ? src.title.trim() : "",
    prose,
    cleanProse,
    displayProse,
    actors,
    imageUrl: typeof src.imageUrl === "string" && src.imageUrl.trim() ? src.imageUrl.trim() : "",
    imageCaption: typeof src.imageCaption === "string" ? src.imageCaption.trim() : "",
    choices: normalizeNovelChoices(src.choices),
  };
}

/**
 * Split literary prose into non-empty paragraph blocks while preserving exact
 * JS UTF-16 [start, end) offsets inside cleanProse (cleanProse.slice(start, end) === text).
 */
export function buildOffsetParagraphs(cleanProse) {
  const src = typeof cleanProse === "string" ? cleanProse : "";
  if (!src) return [];
  const paragraphs = [];
  const sepRe = /\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*/g;
  let cursor = 0;

  const pushSlice = (rawStart, rawEnd) => {
    let start = rawStart;
    let end = rawEnd;
    while (
      start < end &&
      (src[start] === "\r" || src[start] === "\n" || src[start] === " " || src[start] === "\t")
    ) {
      start += 1;
    }
    while (
      end > start &&
      (src[end - 1] === "\r" || src[end - 1] === "\n" || src[end - 1] === " " || src[end - 1] === "\t")
    ) {
      end -= 1;
    }
    if (end > start) {
      paragraphs.push({
        start,
        end,
        text: src.slice(start, end),
      });
    }
  };

  let match;
  while ((match = sepRe.exec(src)) !== null) {
    pushSlice(cursor, match.index);
    cursor = match.index + match[0].length;
  }
  pushSlice(cursor, src.length);
  return paragraphs;
}

/**
 * Convert a JS UTF-16 string offset into a Python Unicode code-point index.
 */
export function utf16OffsetToCodePoint(text, utf16Offset) {
  const src = typeof text === "string" ? text : "";
  const clamped = Math.max(0, Math.min(src.length, Math.floor(Number(utf16Offset) || 0)));
  return [...src.slice(0, clamped)].length;
}

/**
 * Split one paragraph into plain text and highlighted/preview <mark> segments.
 */
export function splitParagraphSegments(
  paragraph,
  selectionLock,
  previewText,
  chapterNumber,
  firstTouchedStart,
) {
  const text = typeof paragraph?.text === "string" ? paragraph.text : "";
  const pStart = Number(paragraph?.start) || 0;
  const pEnd = Number(paragraph?.end) || 0;
  if (
    !selectionLock ||
    selectionLock.number !== chapterNumber ||
    selectionLock.end <= pStart ||
    selectionLock.start >= pEnd
  ) {
    return [{ kind: "text", text, isPreview: false, origStart: pStart, origEnd: pEnd }];
  }

  const localStart = Math.max(0, selectionLock.start - pStart);
  const localEnd = Math.min(text.length, selectionLock.end - pStart);
  if (localEnd <= localStart) {
    return [{ kind: "text", text, isPreview: false, origStart: pStart, origEnd: pEnd }];
  }

  const segments = [];
  if (localStart > 0) {
    segments.push({
      kind: "text",
      text: text.slice(0, localStart),
      isPreview: false,
      origStart: pStart,
      origEnd: pStart + localStart,
    });
  }

  const hasPreview = typeof previewText === "string";
  const isFirst = firstTouchedStart === pStart;
  if (hasPreview) {
    if (isFirst) {
      segments.push({
        kind: "mark",
        text: previewText,
        isPreview: true,
        origStart: pStart + localStart,
        origEnd: pStart + localEnd,
      });
    }
  } else {
    segments.push({
      kind: "mark",
      text: text.slice(localStart, localEnd),
      isPreview: false,
      origStart: pStart + localStart,
      origEnd: pStart + localEnd,
    });
  }

  if (localEnd < text.length) {
    segments.push({
      kind: "text",
      text: text.slice(localEnd),
      isPreview: false,
      origStart: pStart + localEnd,
      origEnd: pEnd,
    });
  }

  return segments;
}

/**
 * Normalize novel latest-scene revision & variant switcher state.
 */
export function normalizeNovelRevision(rawRevision) {
  if (!rawRevision || typeof rawRevision !== "object" || Array.isArray(rawRevision)) {
    return null;
  }
  const sceneNumber = Number(rawRevision.sceneNumber);
  if (!Number.isInteger(sceneNumber) || sceneNumber < 1) {
    return null;
  }
  const variants = Array.isArray(rawRevision.variants)
    ? rawRevision.variants
        .filter((v) => v && typeof v === "object")
        .map((v, idx) => ({
          index: Number.isInteger(Number(v.index)) ? Number(v.index) : idx,
          id: typeof v.id === "string" ? v.id : String(idx),
          mode: typeof v.mode === "string" ? v.mode : "initial",
          instruction: typeof v.instruction === "string" ? v.instruction : "",
        }))
    : [];
  const rawCount = Number(rawRevision.variantCount);
  const variantCount = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : variants.length;
  const rawActive = Number(rawRevision.activeIndex);
  const activeIndex =
    Number.isInteger(rawActive) && rawActive >= 0
      ? Math.min(rawActive, Math.max(0, variantCount - 1))
      : 0;
  return {
    sceneNumber,
    canDirectorRewrite: Boolean(rawRevision.canDirectorRewrite),
    canFullRerun: Boolean(rawRevision.canFullRerun),
    hasCachedReports: Boolean(rawRevision.hasCachedReports),
    lastPlayerInput:
      typeof rawRevision.lastPlayerInput === "string" ? rawRevision.lastPlayerInput : "",
    activeIndex,
    variantCount,
    variants,
  };
}

/**
 * Normalize latest-scene or branch-overview records projected by Novel ui_state().
 */
export function normalizeNovelBranchOverview(rawOverview) {
  if (!Array.isArray(rawOverview)) return [];
  const entries = [];
  for (const rawEntry of rawOverview) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      continue;
    }
    const sceneNumber = Number(rawEntry.sceneNumber);
    if (!Number.isInteger(sceneNumber) || sceneNumber < 1) {
      continue;
    }
    const rawVariants = Array.isArray(rawEntry.variants) ? rawEntry.variants : [];
    const variants = rawVariants
      .filter((v) => v && typeof v === "object" && !Array.isArray(v))
      .map((v, idx) => {
        const parsedIdx = Number(v.index);
        const index = Number.isInteger(parsedIdx) && parsedIdx >= 0 ? parsedIdx : idx;
        return {
          index,
          id: typeof v.id === "string" && v.id ? v.id : String(index),
          label: typeof v.label === "string" ? v.label : "",
          mode: typeof v.mode === "string" && v.mode ? v.mode : "initial",
          active: Boolean(v.active),
          summary: typeof v.summary === "string" ? v.summary : "",
          createdAt: typeof v.createdAt === "string" ? v.createdAt : "",
        };
      });
    const activeFromVariant = variants.find((v) => v.active) || null;
    const activeVariantId =
      typeof rawEntry.activeVariantId === "string" && rawEntry.activeVariantId
        ? rawEntry.activeVariantId
        : activeFromVariant?.id || "";
    const parsedActiveIdx = Number(rawEntry.activeIndex);
    const fallbackActiveIdx = variants.findIndex(
      (v) => v.active || (activeVariantId && v.id === activeVariantId),
    );
    const activeIndex =
      Number.isInteger(parsedActiveIdx) && parsedActiveIdx >= 0
        ? Math.min(parsedActiveIdx, Math.max(0, variants.length - 1))
        : Math.max(0, fallbackActiveIdx);
    const normalizedVariants = variants.map((v, idx) => ({
      ...v,
      active:
        Boolean(v.active) ||
        (activeVariantId ? v.id === activeVariantId : idx === activeIndex),
    }));
    entries.push({
      sceneNumber,
      activeVariantId,
      activeIndex,
      canSwitch:
        rawEntry.canSwitch !== undefined
          ? Boolean(rawEntry.canSwitch)
          : normalizedVariants.length > 1,
      variants: normalizedVariants,
    });
  }
  return entries;
}

/**
 * Split literary prose into non-empty paragraph blocks for clean reader typography.
 */
export function splitNovelProseParagraphs(text) {
  return buildOffsetParagraphs(text).map((p) => p.text);
}

/**
 * Project novel root ui_state() into a normalized, safe frontend model.
 */
export function projectNovelView(state) {
  const src = state && typeof state === "object" ? state : {};
  const pendingRaw = src.pendingScene && typeof src.pendingScene === "object" ? src.pendingScene : null;
  const pendingNumber = pendingRaw ? Number(pendingRaw.number) : NaN;
  const pendingScene =
    Number.isInteger(pendingNumber) && pendingNumber > 0
      ? {
          number: pendingNumber,
          waiting: Array.isArray(pendingRaw.waiting)
            ? pendingRaw.waiting.map((a) => String(a ?? "").trim()).filter(Boolean)
            : [],
          reported: Array.isArray(pendingRaw.reported)
            ? pendingRaw.reported.map((a) => String(a ?? "").trim()).filter(Boolean)
            : [],
        }
      : null;

  const rawCast = Array.isArray(src.cast) ? src.cast : [];
  const cast = rawCast
    .filter((entry) => entry && typeof entry === "object")
    .map((entry, idx) => {
      const visible = {};
      const rawStatus =
        entry.visibleStatus && typeof entry.visibleStatus === "object" ? entry.visibleStatus : {};
      for (const [k, v] of Object.entries(rawStatus)) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          visible[k] = v;
        }
      }
      const actorId =
        typeof entry.actor === "string" && entry.actor.trim()
          ? entry.actor.trim()
          : `npc_${idx + 1}`;
      const name = String(entry.name || actorId);
      const cardId = typeof entry.cardId === "string" ? entry.cardId : "";
      const customPortraitUrl =
        typeof entry.customPortraitUrl === "string" && entry.customPortraitUrl.trim()
          ? entry.customPortraitUrl.trim()
          : "";
      return {
        actor: actorId,
        name,
        cardId,
        ephemeral: entry.ephemeral !== undefined ? Boolean(entry.ephemeral) : !cardId,
        retired: Boolean(entry.retired),
        hasPortrait: Boolean(entry.hasPortrait || customPortraitUrl),
        portraitKey: typeof entry.portraitKey === "string" ? entry.portraitKey : "",
        customPortraitUrl,
        visibleStatus: visible,
        stateFields: normalizeStateFields(entry.stateFields),
        sheet: normalizeSheet(entry.sheet),
        privateSheet: normalizeSheet(entry.privateSheet),
        memory: normalizeActorMemory(entry.memory),
      };
    })
    .filter((entry) => entry.name);

  const playerMode = src.playerMode === "director" ? "director" : "protagonist";
  const rawPlayer = src.player && typeof src.player === "object" ? src.player : null;
  const player =
    playerMode === "protagonist" && rawPlayer
      ? {
          actor: typeof rawPlayer.actor === "string" && rawPlayer.actor ? rawPlayer.actor : "__player__",
          name: typeof rawPlayer.name === "string" && rawPlayer.name.trim() ? rawPlayer.name.trim() : "Player",
          persona: typeof rawPlayer.persona === "string" ? rawPlayer.persona : "",
          sheet: normalizeSheet(rawPlayer.sheet),
        }
      : null;

  const rawWorldbooks = Array.isArray(src.worldbooks) ? src.worldbooks : [];
  const worldbooks = rawWorldbooks
    .filter((wb) => wb && typeof wb === "object")
    .map((wb, idx) => ({
      id: typeof wb.id === "string" ? wb.id : `wb_${idx}`,
      name: typeof wb.name === "string" && wb.name.trim() ? wb.name.trim() : `Worldbook ${idx + 1}`,
      entries: Math.max(0, Number(wb.entries) || 0),
    }));

  const rawNarrator = src.narrator && typeof src.narrator === "object" ? src.narrator : null;
  const narratorName =
    rawNarrator && typeof rawNarrator.name === "string" ? rawNarrator.name.trim() : "";
  const narrator =
    rawNarrator && narratorName
      ? {
          cardId: typeof rawNarrator.cardId === "string" ? rawNarrator.cardId : "",
          name: narratorName,
          isDefault: Boolean(rawNarrator.isDefault),
          portraitUrl:
            typeof rawNarrator.portraitUrl === "string" && rawNarrator.portraitUrl.trim()
              ? rawNarrator.portraitUrl.trim()
              : "",
        }
      : null;

  const rawStyle = src.style && typeof src.style === "object" ? src.style : null;
  const styleName = rawStyle && typeof rawStyle.name === "string" ? rawStyle.name.trim() : "";
  const style =
    rawStyle && styleName
      ? {
          cardId: typeof rawStyle.cardId === "string" ? rawStyle.cardId : "",
          name: styleName,
        }
      : null;

  const rawChapters = Array.isArray(src.chapters) ? src.chapters : [];
  const chapters = rawChapters
    .filter((ch) => ch && typeof ch === "object")
    .map((ch, idx) => normalizeNovelChapter(ch, idx))
    .sort((a, b) => a.number - b.number);

  const rawPool = Array.isArray(src.mediaPool) ? src.mediaPool : [];
  const mediaPool = rawPool
    .filter((item) => item && typeof item === "object" && typeof item.url === "string" && item.url)
    .map((item) => ({
      key: typeof item.key === "string" ? item.key : "",
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : String(item.key || ""),
      url: item.url,
      actor: typeof item.actor === "string" ? item.actor : "",
      cardId: typeof item.cardId === "string" ? item.cardId : "",
    }));

  return {
    active: Boolean(src.active),
    runtimeActive: src.runtimeActive !== false,
    title: typeof src.title === "string" && src.title.trim() ? src.title.trim() : "",
    rootCreatureId: typeof src.rootCreatureId === "string" ? src.rootCreatureId : "",
    rootName: typeof src.rootName === "string" ? src.rootName : "",
    enableStoryChoices: src.enableStoryChoices !== false,
    effectiveStoryChoices: resolveEffectiveStoryChoices(src),
    presentationStyle: normalizePresentationStyle(src.presentationStyle),
    playerPersonaId: normalizeOptionalId(src.playerPersonaId),
    playerMode,
    playerName: typeof src.playerName === "string" ? src.playerName : player?.name || "",
    playerPersona: typeof src.playerPersona === "string" ? src.playerPersona : player?.persona || "",
    player,
    premise: typeof src.premise === "string" ? src.premise.trim() : "",
    sheetHint: typeof src.sheetHint === "string" ? src.sheetHint.trim() : "",
    narrator,
    style,
    worldbooks,
    sceneNumber: Number.isInteger(src.sceneNumber) ? src.sceneNumber : Number(src.completed || 0),
    pendingScene,
    isProcessing: Boolean(src.isProcessing),
    canContinueChapter: Boolean(src.canContinueChapter),
    branchOverview: normalizeNovelBranchOverview(src.branchOverview),
    cast,
    chapters,
    mediaPool,
    revision: normalizeNovelRevision(src.revision),
    applyDisplayRegex:
      src.applyDisplayRegex !== undefined
        ? Boolean(src.applyDisplayRegex)
        : src.preset?.runtimeOptions?.applyDisplayRegex !== undefined
          ? Boolean(src.preset.runtimeOptions.applyDisplayRegex)
          : true,
    displayRegexCount:
      src.displayRegexCount !== undefined && src.displayRegexCount !== null
        ? nonNegativeInt(src.displayRegexCount)
        : nonNegativeInt(src.preset?.displayRegexCount),
    latestProse: typeof src.latestProse === "string" ? src.latestProse : "",
    blockedReason: typeof src.blockedReason === "string" ? src.blockedReason : "",
  };
}

/**
 * Normalize the built-in default narrator descriptor exposed by CardCatalog ui_state().
 */
export function normalizeDefaultNarrator(rawDefault) {
  const src =
    rawDefault && typeof rawDefault === "object" && !Array.isArray(rawDefault) ? rawDefault : null;
  if (!src) return null;
  const name = typeof src.name === "string" && src.name.trim() ? src.name.trim() : "";
  const portraitUrl =
    typeof src.portraitUrl === "string" && src.portraitUrl.trim()
      ? src.portraitUrl.trim()
      : "/api/ext/kohaku-roleplay/default-narrator.png";
  if (!name && !src.description && !src.personality && !src.examples) {
    return null;
  }
  return {
    id: typeof src.id === "string" && src.id ? src.id : "__default__",
    name: name || "Immersive Novel Narrator",
    portraitUrl,
    description: typeof src.description === "string" ? src.description : "",
    personality: typeof src.personality === "string" ? src.personality : "",
    examples: typeof src.examples === "string" ? src.examples : "",
  };
}
