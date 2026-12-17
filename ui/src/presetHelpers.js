import {
  nonNegativeInt,
  normalizeDisplayPreview,
  normalizeOptionalId,
  normalizePresentationStyle,
  normalizeStringList,
  normalizeTavernGreetingCount,
  normalizeTavernGuests,
  normalizeTavernQuickReplies,
  resolveEffectiveStoryChoices,
} from "./sharedHelpers.js";

export const DEFAULT_MAX_PRESET_BYTES = 4 * 1024 * 1024;

/**
 * Validate a selected preset file without rejecting unexpected filename extensions.
 */
export function validatePresetFile(file, maxBytes) {
  if (!file || typeof file.size !== "number" || file.size <= 0) {
    return { ok: false, code: "size" };
  }
  const limit = Number(maxBytes);
  if (Number.isFinite(limit) && limit > 0 && file.size > limit) {
    return { ok: false, code: "size" };
  }
  return { ok: true };
}

/**
 * Strip a trailing .json extension from an uploaded preset filename.
 */
export function stripPresetExtension(filename) {
  const raw = String(filename || "").trim();
  const stripped = raw.toLowerCase().endsWith(".json") ? raw.slice(0, -5).trim() : raw;
  return (stripped || "Preset").slice(0, 120);
}

const SAMPLING_FIELD_SPECS = Object.freeze([
  { key: "temperature", snakeKey: "temperature", label: "temp", integer: false },
  { key: "topP", snakeKey: "top_p", label: "top_p", integer: false },
  { key: "topK", snakeKey: "top_k", label: "top_k", integer: true },
  { key: "frequencyPenalty", snakeKey: "frequency_penalty", label: "freq_pen", integer: false },
  { key: "presencePenalty", snakeKey: "presence_penalty", label: "pres_pen", integer: false },
  { key: "repetitionPenalty", snakeKey: "repetition_penalty", label: "rep_pen", integer: false },
  { key: "maxTokens", snakeKey: "max_tokens", label: "max_tokens", integer: true },
]);

function normalizePresetSlot(rawSlot) {
  if (rawSlot === "head" || rawSlot === "at_depth" || rawSlot === "tail") {
    return rawSlot;
  }
  return "tail";
}

function normalizePresetDepth(rawDepth) {
  if (rawDepth === null || rawDepth === undefined || typeof rawDepth === "boolean") {
    return 0;
  }
  if (typeof rawDepth === "string" && !rawDepth.trim()) {
    return 0;
  }
  const num = Number(rawDepth);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(999, Math.round(num));
}

function normalizePresetRole(rawRole) {
  const role = typeof rawRole === "string" ? rawRole.trim().toLowerCase() : "";
  if (role === "system" || role === "assistant" || role === "user") {
    return role;
  }
  return "user";
}

function normalizeOptionalDepthBound(rawDepth) {
  if (rawDepth === null || rawDepth === undefined || typeof rawDepth === "boolean") {
    return null;
  }
  if (typeof rawDepth === "string" && !rawDepth.trim()) {
    return null;
  }
  const num = Number(rawDepth);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.trunc(num);
}

function formatStopStringText(rawStop) {
  return JSON.stringify(rawStop);
}

/**
 * Normalize PresetSampling payloads from PresetDocument, SessionPreset, or telemetry.
 */
export function normalizePresetSampling(rawSampling) {
  const src =
    rawSampling && typeof rawSampling === "object" && !Array.isArray(rawSampling)
      ? rawSampling
      : {};
  const out = {};
  for (const spec of SAMPLING_FIELD_SPECS) {
    const rawVal = src[spec.key] !== undefined ? src[spec.key] : src[spec.snakeKey];
    if (
      rawVal === null ||
      rawVal === undefined ||
      typeof rawVal === "boolean" ||
      (typeof rawVal === "string" && !rawVal.trim())
    ) {
      out[spec.key] = null;
      continue;
    }
    const num = Number(rawVal);
    if (!Number.isFinite(num)) {
      out[spec.key] = null;
      continue;
    }
    out[spec.key] = spec.integer ? Math.round(num) : num;
  }
  const rawStops = src.stopStrings !== undefined ? src.stopStrings : src.stop_strings;
  out.stopStrings = Array.isArray(rawStops)
    ? rawStops.filter((item) => typeof item === "string" && item.length > 0)
    : [];
  return out;
}

/**
 * Return ordered display entries for non-null preset sampling parameters and stop strings.
 */
export function formatSamplingEntries(sampling) {
  const normalized = normalizePresetSampling(sampling);
  const entries = [];
  for (const spec of SAMPLING_FIELD_SPECS) {
    const value = normalized[spec.key];
    if (value === null) continue;
    entries.push({
      key: spec.key,
      label: spec.label,
      value,
      text: `${spec.label} ${value}`,
    });
  }
  normalized.stopStrings.forEach((stopVal, idx) => {
    entries.push({
      key: `stop_${idx}`,
      label: "stop",
      value: stopVal,
      text: `stop ${formatStopStringText(stopVal)}`,
    });
  });
  return entries;
}

/**
 * Normalize PresetRegexRule records without trimming opaque IDs.
 */
export function normalizePresetRegexRules(rawRules) {
  if (!Array.isArray(rawRules)) return [];
  const out = [];
  for (const item of rawRules) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id : "";
    if (!id.length) continue;
    const pattern = typeof item.pattern === "string" ? item.pattern : "";
    if (!pattern.length) continue;
    const rawPlacement = Array.isArray(item.placement) ? item.placement : [];
    const placement = [];
    for (const place of rawPlacement) {
      if ((place === "user" || place === "assistant") && !placement.includes(place)) {
        placement.push(place);
      }
    }
    const markdownOnly = item.markdownOnly === true;
    const promptOnly =
      item.promptOnly !== undefined ? Boolean(item.promptOnly) : !markdownOnly;
    out.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
      pattern,
      replacement: typeof item.replacement === "string" ? item.replacement : "",
      placement: placement.length ? placement : ["assistant"],
      minDepth: normalizeOptionalDepthBound(item.minDepth),
      maxDepth: normalizeOptionalDepthBound(item.maxDepth),
      promptOnly,
      markdownOnly,
      enabled: item.enabled !== undefined ? Boolean(item.enabled) : true,
    });
  }
  return out;
}

/**
 * Resolve prompt-only, display-only, and total regex rule counts consistently across
 * SessionPresetView, PresetDetail, preview_preset, and legacy preset payloads.
 */
export function resolvePresetRegexCounts(rawSource, regexRules) {
  const rules = Array.isArray(regexRules) ? regexRules : [];
  const rulesPromptCount = rules.filter((rule) => rule.enabled && rule.promptOnly).length;
  const rulesDisplayCount = rules.filter((rule) => rule.enabled && rule.markdownOnly).length;
  const diag =
    rawSource &&
    typeof rawSource === "object" &&
    rawSource.diagnostics &&
    typeof rawSource.diagnostics === "object" &&
    !Array.isArray(rawSource.diagnostics)
      ? rawSource.diagnostics
      : null;
  const promptRegexCount =
    rawSource?.promptRegexCount !== undefined
      ? nonNegativeInt(rawSource.promptRegexCount)
      : rules.length > 0
        ? rulesPromptCount
        : diag?.promptRegexCount !== undefined
          ? nonNegativeInt(diag.promptRegexCount)
          : 0;
  const displayRegexCount =
    rawSource?.displayRegexCount !== undefined
      ? nonNegativeInt(rawSource.displayRegexCount)
      : rules.length > 0
        ? rulesDisplayCount
        : diag?.displayRegexCount !== undefined
          ? nonNegativeInt(diag.displayRegexCount)
          : 0;
  const regexRuleCount =
    rawSource?.regexRuleCount !== undefined
      ? nonNegativeInt(rawSource.regexRuleCount)
      : rules.length > 0
        ? rules.length
        : diag?.regexRuleCount !== undefined
          ? nonNegativeInt(diag.regexRuleCount)
          : promptRegexCount + displayRegexCount;
  return {
    promptRegexCount,
    displayRegexCount,
    regexRuleCount,
  };
}

/**
 * Normalize PresetRuntimeOptions flags (applyDisplayRegex defaults to true; others default to false).
 */
export function normalizePresetRuntimeOptions(rawOptions) {
  const src =
    rawOptions && typeof rawOptions === "object" && !Array.isArray(rawOptions)
      ? rawOptions
      : {};
  return {
    applySampling: Boolean(src.applySampling),
    applyPromptRegex: Boolean(src.applyPromptRegex),
    applyDisplayRegex:
      src.applyDisplayRegex !== undefined ? Boolean(src.applyDisplayRegex) : true,
    allowPrefill: Boolean(src.allowPrefill),
    allowSystemRole: Boolean(src.allowSystemRole),
    squashMessages: Boolean(src.squashMessages),
  };
}

/**
 * Normalize PresetDiagnostics payloads from preview_preset, preset_detail, or SessionPresetView.
 */
export function normalizePresetDiagnostics(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawIssueCounts =
    raw.issueCounts && typeof raw.issueCounts === "object" && !Array.isArray(raw.issueCounts)
      ? raw.issueCounts
      : {};
  const issueCounts = {};
  for (const [code, count] of Object.entries(rawIssueCounts)) {
    const cleanCode = typeof code === "string" ? code.trim() : "";
    const cleanCount = nonNegativeInt(count);
    if (cleanCode && cleanCount > 0) {
      issueCounts[cleanCode] = cleanCount;
    }
  }
  const ignoredExtensions = normalizeStringList(raw.ignoredExtensions);
  const parsedSamplingFields = normalizeStringList(raw.parsedSamplingFields);
  return {
    format: raw.format === "native" ? "native" : raw.format === "sillytavern" ? "sillytavern" : String(raw.format || ""),
    totalEntries: nonNegativeInt(raw.totalEntries),
    importedBlocks: nonNegativeInt(raw.importedBlocks),
    skippedMarkers: nonNegativeInt(raw.skippedMarkers),
    skippedEmpty: nonNegativeInt(raw.skippedEmpty),
    flaggedBlocks: nonNegativeInt(raw.flaggedBlocks),
    skippedFlagged: nonNegativeInt(raw.skippedFlagged),
    cleanedMacroBlocks: nonNegativeInt(raw.cleanedMacroBlocks),
    parsedSamplingFields,
    importedRegexRules: nonNegativeInt(raw.importedRegexRules),
    skippedRegexRules: nonNegativeInt(raw.skippedRegexRules),
    promptRegexCount:
      raw.promptRegexCount !== undefined ? nonNegativeInt(raw.promptRegexCount) : null,
    displayRegexCount:
      raw.displayRegexCount !== undefined ? nonNegativeInt(raw.displayRegexCount) : null,
    issueCounts,
    ignoredExtensions,
    ignoredSamplingParams: Boolean(raw.ignoredSamplingParams),
  };
}

/**
 * Normalize PresetSummary items without trimming opaque IDs.
 */
export function normalizePresetSummary(rawSummary) {
  if (!rawSummary || typeof rawSummary !== "object" || Array.isArray(rawSummary)) {
    return null;
  }
  const id = typeof rawSummary.id === "string" ? rawSummary.id : "";
  if (!id.length) return null;
  const promptRegexCount =
    rawSummary.promptRegexCount !== undefined
      ? nonNegativeInt(rawSummary.promptRegexCount)
      : nonNegativeInt(rawSummary.regexRuleCount);
  const displayRegexCount = nonNegativeInt(rawSummary.displayRegexCount);
  const regexRuleCount =
    rawSummary.regexRuleCount !== undefined
      ? nonNegativeInt(rawSummary.regexRuleCount)
      : promptRegexCount + displayRegexCount;
  return {
    id,
    name: typeof rawSummary.name === "string" && rawSummary.name.trim() ? rawSummary.name.trim() : id,
    description: typeof rawSummary.description === "string" ? rawSummary.description : "",
    builtIn: Boolean(rawSummary.builtIn),
    format:
      rawSummary.format === "native"
        ? "native"
        : rawSummary.format === "sillytavern"
          ? "sillytavern"
          : String(rawSummary.format || "native"),
    totalBlocks: nonNegativeInt(rawSummary.totalBlocks),
    headBlocks: nonNegativeInt(rawSummary.headBlocks),
    tailBlocks: nonNegativeInt(rawSummary.tailBlocks),
    depthBlocks: nonNegativeInt(rawSummary.depthBlocks),
    hasSampling: Boolean(rawSummary.hasSampling),
    stopStringCount: nonNegativeInt(rawSummary.stopStringCount),
    regexRuleCount,
    promptRegexCount,
    displayRegexCount,
    hasPrefill: Boolean(rawSummary.hasPrefill),
    flaggedBlocks: nonNegativeInt(rawSummary.flaggedBlocks),
  };
}

/**
 * Normalize PresetGroup records into explicit UI descriptors without trimming opaque IDs.
 */
export function normalizePresetGroups(rawGroups) {
  if (!Array.isArray(rawGroups)) return [];
  const out = [];
  for (const item of rawGroups) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id : "";
    if (!id.length) continue;
    out.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
      selectionMode: item.selectionMode === "single" ? "single" : "multi",
      slot: normalizePresetSlot(item.slot),
    });
  }
  return out;
}

/**
 * Normalize PresetBlock records sorted stably by order without trimming opaque IDs.
 */
export function normalizePresetBlocks(rawBlocks) {
  if (!Array.isArray(rawBlocks)) return [];
  const out = [];
  rawBlocks.forEach((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const id = typeof item.id === "string" ? item.id : "";
    if (!id.length) return;
    const issues = normalizeStringList(item.issues);
    const orderNum = Number(item.order);
    out.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
      content: typeof item.content === "string" ? item.content : "",
      enabled: Boolean(item.enabled),
      defaultEnabled: typeof item.defaultEnabled === "boolean" ? item.defaultEnabled : undefined,
      slot: normalizePresetSlot(item.slot),
      groupId: typeof item.groupId === "string" ? item.groupId : "",
      depth: normalizePresetDepth(item.depth),
      order: Number.isFinite(orderNum) ? orderNum : idx,
      sourceRole: normalizePresetRole(item.sourceRole),
      issues,
    });
  });
  out.sort((a, b) => a.order - b.order);
  return out;
}

/**
 * Group normalized preset blocks for a target slot ('head', 'at_depth', or 'tail'),
 * or across all slots when targetSlot is omitted, preserving group and block order.
 */
export function groupPresetBlocksBySlot(groups, blocks, targetSlot) {
  const filterSlot = targetSlot ? normalizePresetSlot(targetSlot) : null;
  const slotBlocks = (Array.isArray(blocks) ? blocks : []).filter(
    (blk) => !filterSlot || blk.slot === filterSlot,
  );
  if (!slotBlocks.length) return [];

  const buckets = new Map();
  const orderedGroups = [];
  for (const grp of Array.isArray(groups) ? groups : []) {
    if (filterSlot && grp.slot !== filterSlot) continue;
    if (!buckets.has(grp.id)) {
      const entry = { ...grp, ungrouped: false, blocks: [] };
      buckets.set(grp.id, entry);
      orderedGroups.push(entry);
    }
  }

  const ungroupedBlocks = [];
  for (const blk of slotBlocks) {
    const targetBucket = blk.groupId ? buckets.get(blk.groupId) : null;
    if (targetBucket) {
      targetBucket.blocks.push(blk);
    } else {
      ungroupedBlocks.push(blk);
    }
  }

  const result = orderedGroups.filter((grp) => grp.blocks.length > 0);
  if (ungroupedBlocks.length) {
    result.push({
      id: `__ungrouped_${filterSlot || "all"}`,
      name: "",
      selectionMode: "multi",
      slot: filterSlot || "head",
      ungrouped: true,
      blocks: ungroupedBlocks,
    });
  }
  return result;
}

/**
 * Normalize a SessionPresetView object from plugin:roleplay ui_state without trimming opaque IDs.
 */
export function normalizeSessionPreset(rawPreset) {
  if (!rawPreset || typeof rawPreset !== "object" || Array.isArray(rawPreset)) return null;
  const presetId = typeof rawPreset.presetId === "string" ? rawPreset.presetId : "";
  if (!presetId.length) return null;
  const groups = normalizePresetGroups(rawPreset.groups);
  const blocks = normalizePresetBlocks(rawPreset.blocks);
  const activeHeadCount = Number.isInteger(rawPreset.activeHeadCount)
    ? Math.max(0, rawPreset.activeHeadCount)
    : blocks.filter((blk) => blk.slot === "head" && blk.enabled).length;
  const activeDepthCount = Number.isInteger(rawPreset.activeDepthCount)
    ? Math.max(0, rawPreset.activeDepthCount)
    : blocks.filter((blk) => blk.slot === "at_depth" && blk.enabled).length;
  const activeTailCount = Number.isInteger(rawPreset.activeTailCount)
    ? Math.max(0, rawPreset.activeTailCount)
    : blocks.filter((blk) => blk.slot === "tail" && blk.enabled).length;
  const activeCount = Number.isInteger(rawPreset.activeCount)
    ? Math.max(0, rawPreset.activeCount)
    : activeHeadCount + activeDepthCount + activeTailCount;
  const defaultEnabled =
    rawPreset.defaultEnabled && typeof rawPreset.defaultEnabled === "object" && !Array.isArray(rawPreset.defaultEnabled)
      ? { ...rawPreset.defaultEnabled }
      : null;
  const regexRules = normalizePresetRegexRules(rawPreset.regexRules);
  const { promptRegexCount, displayRegexCount, regexRuleCount } = resolvePresetRegexCounts(
    rawPreset,
    regexRules,
  );
  return {
    presetId,
    name: typeof rawPreset.name === "string" && rawPreset.name.trim() ? rawPreset.name.trim() : presetId,
    revision: Number.isInteger(rawPreset.revision) ? rawPreset.revision : 1,
    builtinVersion:
      Number.isInteger(rawPreset.builtinVersion) && rawPreset.builtinVersion > 0
        ? rawPreset.builtinVersion
        : null,
    latestVersion:
      Number.isInteger(rawPreset.latestVersion) && rawPreset.latestVersion > 0
        ? rawPreset.latestVersion
        : null,
    updateAvailable: rawPreset.updateAvailable === true,
    groups,
    blocks,
    sampling: normalizePresetSampling(rawPreset.sampling),
    regexRules,
    promptRegexCount,
    displayRegexCount,
    regexRuleCount,
    prefill: typeof rawPreset.prefill === "string" ? rawPreset.prefill : "",
    runtimeOptions: normalizePresetRuntimeOptions(rawPreset.runtimeOptions),
    defaultEnabled,
    diagnostics: normalizePresetDiagnostics(rawPreset.diagnostics),
    activeHeadCount,
    activeDepthCount,
    activeTailCount,
    activeCount,
  };
}

function normalizeExplicitCapabilityState(rawVal) {
  if (typeof rawVal !== "string") return "";
  const s = rawVal.trim().toLowerCase().replace(/-/g, "_");
  if (s === "forwardable" || s === "supported") return "forwardable";
  if (
    s === "endpoint_dependent" ||
    s === "endpoint" ||
    s === "conditional" ||
    s === "opt_in"
  ) {
    return "endpoint_dependent";
  }
  if (s === "unmapped" || s === "unknown") return "unmapped";
  if (s === "unsupported" || s === "disabled" || s === "none") return "unsupported";
  return "";
}

function inferCapabilitySupportState(rawState, rawFlag, tier, transport, capKey, notes) {
  const explicit = normalizeExplicitCapabilityState(rawState);
  if (explicit) return explicit;
  const fromFlagString = normalizeExplicitCapabilityState(rawFlag);
  if (fromFlagString) return fromFlagString;
  const noteText = Array.isArray(notes) ? notes.join(" ").toLowerCase() : "";
  if (rawFlag === true) {
    if (
      capKey === "assistantPrefill" &&
      (tier === "full" ||
        transport === "chat_completions" ||
        transport === "litellm" ||
        noteText.includes("endpoint"))
    ) {
      return "endpoint_dependent";
    }
    return "forwardable";
  }
  if (
    transport === "unknown" ||
    tier === "unknown" ||
    noteText.includes("unmapped") ||
    noteText.includes("on the unknown transport")
  ) {
    return "unmapped";
  }
  if (
    (capKey === "samplingParams" && noteText.includes("sampling overrides are unavailable")) ||
    (capKey === "assistantPrefill" && noteText.includes("assistant prefill is unavailable"))
  ) {
    return "unsupported";
  }
  if (tier === "antigravity" || tier === "codex" || transport === "responses_ws") {
    return "unsupported";
  }
  if (rawFlag === false) {
    return noteText.includes("endpoint") ? "endpoint_dependent" : "unsupported";
  }
  if (tier === "full" || tier === "anthropic") {
    return "endpoint_dependent";
  }
  return "unmapped";
}

function capabilityToneClass(capState) {
  if (capState === "forwardable") return "is-ok";
  if (capState === "endpoint_dependent") return "is-info";
  if (capState === "unmapped") return "is-warn";
  return "is-muted";
}

function capabilityStateText(t, capState) {
  if (capState === "forwardable") return t("presetCapStateForwardable");
  if (capState === "endpoint_dependent") return t("presetCapStateEndpoint");
  if (capState === "unmapped") return t("presetCapStateUnmapped");
  return t("presetCapStateUnsupported");
}

/**
 * Build localized transport capability chips for PresetControls and TelemetryPanel.
 */
export function buildProviderCapabilityChips(t, caps) {
  if (!caps) return [];
  const samplingState = caps.samplingState || (caps.samplingParams ? "forwardable" : "unsupported");
  const prefillState = caps.prefillState || (caps.assistantPrefill ? "forwardable" : "unsupported");
  return [
    {
      key: "multiSystem",
      label: t("presetCapMultiSystem"),
      supported: Boolean(caps.multiSystem),
      state: caps.multiSystem ? "forwardable" : "unsupported",
      toneClass: caps.multiSystem ? "is-ok" : "is-muted",
      title: t("presetCapMultiSystem"),
    },
    {
      key: "depthInjection",
      label: t("presetCapDepth"),
      supported: Boolean(caps.depthInjection),
      state: caps.depthInjection ? "forwardable" : "unsupported",
      toneClass: caps.depthInjection ? "is-ok" : "is-muted",
      title: t("presetCapDepth"),
    },
    {
      key: "samplingParams",
      label: `${t("presetCapSampling")} · ${capabilityStateText(t, samplingState)}`,
      supported: samplingState === "forwardable",
      state: samplingState,
      toneClass: capabilityToneClass(samplingState),
      title: `${t("presetCapSampling")}: ${capabilityStateText(t, samplingState)}`,
    },
    {
      key: "assistantPrefill",
      label: `${t("presetCapPrefill")} · ${capabilityStateText(t, prefillState)}`,
      supported: prefillState === "forwardable",
      state: prefillState,
      toneClass: capabilityToneClass(prefillState),
      title: `${t("presetCapPrefill")}: ${capabilityStateText(t, prefillState)}`,
    },
  ];
}

/**
 * Normalize session/telemetry provider capability payloads.
 */
export function normalizeProviderCapabilities(rawCaps) {
  if (!rawCaps || typeof rawCaps !== "object" || Array.isArray(rawCaps)) {
    return null;
  }
  const rawTier = typeof rawCaps.tier === "string" ? rawCaps.tier.trim().toLowerCase() : "";
  const tier =
    rawTier === "full" ||
    rawTier === "anthropic" ||
    rawTier === "antigravity" ||
    rawTier === "codex"
      ? rawTier
      : rawTier || "full";
  const transport =
    typeof rawCaps.transport === "string" ? rawCaps.transport.trim().toLowerCase() : "";
  const notes = normalizeStringList(rawCaps.notes);
  const samplingState = inferCapabilitySupportState(
    rawCaps.samplingState ?? rawCaps.samplingStatus ?? rawCaps.samplingSupport ?? rawCaps.samplingMode,
    rawCaps.samplingParams,
    tier,
    transport,
    "samplingParams",
    notes,
  );
  const prefillState = inferCapabilitySupportState(
    rawCaps.prefillState ?? rawCaps.prefillStatus ?? rawCaps.prefillSupport ?? rawCaps.prefillMode,
    rawCaps.assistantPrefill,
    tier,
    transport,
    "assistantPrefill",
    notes,
  );
  const samplingParams =
    typeof rawCaps.samplingParams === "string"
      ? samplingState === "forwardable" || samplingState === "endpoint_dependent"
      : Boolean(rawCaps.samplingParams);
  const assistantPrefill =
    typeof rawCaps.assistantPrefill === "string"
      ? prefillState === "forwardable" || prefillState === "endpoint_dependent"
      : Boolean(rawCaps.assistantPrefill);
  return {
    tier,
    transport,
    multiSystem: Boolean(rawCaps.multiSystem),
    depthInjection:
      rawCaps.depthInjection !== undefined ? Boolean(rawCaps.depthInjection) : true,
    assistantPrefill,
    samplingParams,
    samplingState,
    prefillState,
    notes,
  };
}

/**
 * Normalize preset telemetry summary payloads from get_prompt_telemetry.
 */
export function normalizePresetTelemetry(rawTelemetry) {
  if (!rawTelemetry || typeof rawTelemetry !== "object" || Array.isArray(rawTelemetry)) {
    return null;
  }
  const samplingApplied =
    rawTelemetry.samplingApplied &&
    typeof rawTelemetry.samplingApplied === "object" &&
    !Array.isArray(rawTelemetry.samplingApplied)
      ? { ...rawTelemetry.samplingApplied }
      : {};
  const regexEnabled =
    rawTelemetry.regexEnabled !== undefined
      ? Boolean(rawTelemetry.regexEnabled)
      : Boolean(rawTelemetry.applyPromptRegex);
  const applyDisplayRegex =
    typeof rawTelemetry.applyDisplayRegex === "boolean"
      ? rawTelemetry.applyDisplayRegex
      : null;
  const placements = Array.isArray(rawTelemetry.placements)
    ? rawTelemetry.placements
        .filter((item) => item && typeof item === "object" && !Array.isArray(item) && typeof item.id === "string" && item.id)
        .map((item) => ({
          id: item.id,
          name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : item.id,
          slot: normalizePresetSlot(item.slot),
          sourceRole: normalizePresetRole(item.sourceRole),
          role: ["system", "user", "assistant", "omitted"].includes(item.role) ? item.role : "omitted",
          reason: typeof item.reason === "string" ? item.reason.trim() : "",
          preview: typeof item.preview === "string" ? item.preview.trim() : "",
        }))
    : [];
  return {
    presetId: typeof rawTelemetry.presetId === "string" ? rawTelemetry.presetId : "",
    name: typeof rawTelemetry.name === "string" ? rawTelemetry.name : "",
    revision: Number.isInteger(rawTelemetry.revision) ? rawTelemetry.revision : null,
    headTokens: nonNegativeInt(rawTelemetry.headTokens),
    depthTokens: nonNegativeInt(rawTelemetry.depthTokens),
    tailTokens: nonNegativeInt(rawTelemetry.tailTokens),
    activeHeadCount: nonNegativeInt(rawTelemetry.activeHeadCount),
    activeDepthCount: nonNegativeInt(rawTelemetry.activeDepthCount),
    activeTailCount: nonNegativeInt(rawTelemetry.activeTailCount),
    activeCount: nonNegativeInt(rawTelemetry.activeCount),
    prefillApplied: Boolean(rawTelemetry.prefillApplied),
    regexMatches: nonNegativeInt(rawTelemetry.regexMatches),
    promptRegexCount: nonNegativeInt(rawTelemetry.promptRegexCount),
    displayRegexCount: nonNegativeInt(rawTelemetry.displayRegexCount),
    regexEnabled,
    applyPromptRegex: Boolean(rawTelemetry.applyPromptRegex),
    applyDisplayRegex,
    hasSystemBlocks:
      typeof rawTelemetry.hasSystemBlocks === "boolean"
        ? rawTelemetry.hasSystemBlocks
        : null,
    samplingApplied,
    providerTier:
      typeof rawTelemetry.providerTier === "string" ? rawTelemetry.providerTier.trim() : "",
    systemRoleHonored: Boolean(rawTelemetry.systemRoleHonored),
    degradations: normalizeStringList(rawTelemetry.degradations),
    placements,
  };
}

/**
 * Extract the monotonic session presetRevision when present on state or bound preset.
 */
export function extractExplicitPresetRevision(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  if (Number.isInteger(state.presetRevision) && state.presetRevision >= 0) {
    return state.presetRevision;
  }
  if (
    state.preset &&
    typeof state.preset === "object" &&
    Number.isInteger(state.preset.revision) &&
    state.preset.revision >= 0
  ) {
    return state.preset.revision;
  }
  return null;
}

/**
 * Resolve session-level monotonic presetRevision (defaulting to 0 when absent).
 */
export function resolveSessionPresetRevision(state) {
  const rev = extractExplicitPresetRevision(state);
  return rev === null ? 0 : rev;
}

/**
 * Return false when nextState belongs to the same active mode as curState
 * and carries a strictly lower session presetRevision (prevents out-of-order rollback).
 * Strict by default; pass allowInactiveReset=true only for confirmed current-generation
 * or live push active -> inactive resets.
 */
export function shouldApplyPresetStateReply(curState, nextState, allowInactiveReset) {
  const canResetInactive = allowInactiveReset === true;
  if (!nextState || typeof nextState !== "object" || typeof nextState.mode !== "string") {
    return false;
  }
  if (!curState || typeof curState !== "object" || curState.mode !== nextState.mode) {
    return true;
  }
  if (canResetInactive && nextState.active === false) {
    return true;
  }
  const curRev = extractExplicitPresetRevision(curState);
  const nextRev = extractExplicitPresetRevision(nextState);
  if (curRev !== null && nextRev !== null && nextRev < curRev) {
    return false;
  }
  return true;
}

function normalizeSessionDisplaySlice(state) {
  if (!state || typeof state !== "object" || (state.mode !== "tavern" && state.mode !== "novel")) {
    return state;
  }
  const presetDisplayCount = state.preset ? nonNegativeInt(state.preset.displayRegexCount) : 0;
  const applyDisplayRegex =
    state.applyDisplayRegex !== undefined
      ? Boolean(state.applyDisplayRegex)
      : state.preset?.runtimeOptions?.applyDisplayRegex !== undefined
        ? Boolean(state.preset.runtimeOptions.applyDisplayRegex)
        : true;
  const displayRegexCount =
    state.displayRegexCount !== undefined && state.displayRegexCount !== null
      ? nonNegativeInt(state.displayRegexCount)
      : presetDisplayCount;
  const displayPreview =
    state.mode === "tavern" ? normalizeDisplayPreview(state.displayPreview) : null;
  const presentationStyle = normalizePresentationStyle(state.presentationStyle);
  const playerPersonaId = normalizeOptionalId(state.playerPersonaId);
  const effectiveStoryChoices = resolveEffectiveStoryChoices({
    ...state,
    presentationStyle,
  });
  const canContinue = state.mode === "tavern" ? Boolean(state.canContinue) : false;
  const canSwipe = state.mode === "tavern" ? Boolean(state.canSwipe) : false;
  const greetingIndex = state.mode === "tavern" ? nonNegativeInt(state.greetingIndex) : 0;
  const greetingCount =
    state.mode === "tavern" ? normalizeTavernGreetingCount(state.greetingCount) : 1;
  const canSwipeGreeting = state.mode === "tavern" ? Boolean(state.canSwipeGreeting) : false;
  const enableChatStatusWidget =
    state.mode === "tavern" ? state.enableChatStatusWidget !== false : false;
  const useDefaultStatusFields =
    state.mode === "tavern" ? state.useDefaultStatusFields !== false : false;
  const usingDefaultStatusFields =
    state.mode === "tavern" ? Boolean(state.usingDefaultStatusFields) : false;
  const defaultStatusFieldsEligible =
    state.mode === "tavern" ? Boolean(state.defaultStatusFieldsEligible) : false;
  const quickReplies =
    state.mode === "tavern" ? normalizeTavernQuickReplies(state.quickReplies) : [];
  const guests = state.mode === "tavern" ? normalizeTavernGuests(state.guests) : [];
  const canContinueChapter =
    state.mode === "novel" ? Boolean(state.canContinueChapter) : false;
  return {
    ...state,
    applyDisplayRegex,
    displayRegexCount,
    displayPreview,
    presentationStyle,
    playerPersonaId,
    effectiveStoryChoices,
    ...(state.mode === "tavern"
      ? {
          canContinue,
          canSwipe,
          greetingIndex,
          greetingCount,
          canSwipeGreeting,
          enableChatStatusWidget,
          useDefaultStatusFields,
          usingDefaultStatusFields,
          defaultStatusFieldsEligible,
          quickReplies,
          guests,
        }
      : {
          canContinueChapter,
        }),
  };
}

/**
 * Preserve fresher preset, presetRevision, isolation, providerCapabilities, and display-regex
 * slices on concurrent state replies so out-of-order responses never roll back newer engine state.
 * Pass allowInactiveReset=true only for confirmed current-generation or live push resets.
 */
export function preserveFresherPresetSlice(curState, nextState, allowInactiveReset) {
  const canResetInactive = allowInactiveReset === true;
  if (!nextState || typeof nextState !== "object") return nextState;
  if (!curState || typeof curState !== "object" || curState.mode !== nextState.mode) {
    return normalizeSessionDisplaySlice(nextState);
  }
  if (canResetInactive && nextState.active === false) {
    return {
      ...nextState,
      preset: null,
      presetRevision: 0,
      applyDisplayRegex: true,
      displayRegexCount: 0,
      displayPreview: null,
      presentationStyle: "interactive",
      playerPersonaId: null,
      effectiveStoryChoices: nextState.enableStoryChoices !== false,
      ...(nextState.mode === "tavern"
        ? {
            canContinue: false,
            canSwipe: false,
            greetingIndex: 0,
            greetingCount: 1,
            canSwipeGreeting: false,
            enableChatStatusWidget: nextState.enableChatStatusWidget !== false,
            useDefaultStatusFields: true,
            usingDefaultStatusFields: false,
            defaultStatusFieldsEligible: false,
            quickReplies: [],
            guests: [],
          }
        : {
            canContinueChapter: false,
          }),
    };
  }
  const curRev = extractExplicitPresetRevision(curState);
  const nextRev = extractExplicitPresetRevision(nextState);
  const isStaleRev = curRev !== null && nextRev !== null && nextRev < curRev;
  const merged = { ...nextState };
  const sameSessionCard =
    (curState.cardId || "") === (nextState.cardId || "") &&
    curState.active === nextState.active;
  if (isStaleRev) {
    merged.preset = curState.preset;
    merged.presetRevision = curRev;
    if (curState.isolation !== undefined) {
      merged.isolation = curState.isolation;
    }
    if (curState.providerCapabilities !== undefined) {
      merged.providerCapabilities = curState.providerCapabilities;
    }
    if (sameSessionCard && curState.applyDisplayRegex !== undefined) {
      merged.applyDisplayRegex = Boolean(curState.applyDisplayRegex);
    }
    if (sameSessionCard && curState.displayRegexCount !== undefined) {
      merged.displayRegexCount = nonNegativeInt(curState.displayRegexCount);
    }
    if (sameSessionCard && curState.displayPreview !== undefined) {
      merged.displayPreview = normalizeDisplayPreview(curState.displayPreview);
    }
    if (sameSessionCard && curState.playerPersonaId !== undefined) {
      merged.playerPersonaId = normalizeOptionalId(curState.playerPersonaId);
    }
    if (sameSessionCard && curState.presentationStyle !== undefined) {
      merged.presentationStyle = normalizePresentationStyle(curState.presentationStyle);
    }
    if (sameSessionCard && curState.enableStoryChoices !== undefined && merged.enableStoryChoices === undefined) {
      merged.enableStoryChoices = Boolean(curState.enableStoryChoices);
    }
    if (sameSessionCard && curState.presentationStyle !== undefined && !Object.prototype.hasOwnProperty.call(nextState, "effectiveStoryChoices")) {
      merged.effectiveStoryChoices = resolveEffectiveStoryChoices({
        enableStoryChoices: merged.enableStoryChoices !== undefined ? merged.enableStoryChoices : curState.enableStoryChoices,
        presentationStyle: merged.presentationStyle,
      });
    }
    if (sameSessionCard && nextState.mode === "tavern") {
      if (curState.canContinue !== undefined) {
        merged.canContinue = Boolean(curState.canContinue);
      }
      if (curState.canSwipe !== undefined) {
        merged.canSwipe = Boolean(curState.canSwipe);
      }
      if (curState.greetingIndex !== undefined) {
        merged.greetingIndex = nonNegativeInt(curState.greetingIndex);
      }
      if (curState.greetingCount !== undefined) {
        merged.greetingCount = normalizeTavernGreetingCount(curState.greetingCount);
      }
      if (curState.canSwipeGreeting !== undefined) {
        merged.canSwipeGreeting = Boolean(curState.canSwipeGreeting);
      }
      if (curState.enableChatStatusWidget !== undefined) {
        merged.enableChatStatusWidget = Boolean(curState.enableChatStatusWidget);
      }
      if (curState.useDefaultStatusFields !== undefined) {
        merged.useDefaultStatusFields = Boolean(curState.useDefaultStatusFields);
      }
      if (curState.usingDefaultStatusFields !== undefined) {
        merged.usingDefaultStatusFields = Boolean(curState.usingDefaultStatusFields);
      }
      if (curState.defaultStatusFieldsEligible !== undefined) {
        merged.defaultStatusFieldsEligible = Boolean(curState.defaultStatusFieldsEligible);
      }
      if (curState.quickReplies !== undefined) {
        merged.quickReplies = normalizeTavernQuickReplies(curState.quickReplies);
      }
      if (curState.guests !== undefined) {
        merged.guests = normalizeTavernGuests(curState.guests);
      }
    }
    if (sameSessionCard && nextState.mode === "novel" && curState.canContinueChapter !== undefined) {
      merged.canContinueChapter = Boolean(curState.canContinueChapter);
    }
  } else {
    const isTransitionToDormant =
      nextState.runtimeActive === false && curState.runtimeActive !== false;
    if (isTransitionToDormant) {
      if (merged.isolation === undefined && curState.isolation !== undefined) {
        merged.isolation = null;
      }
    } else if (merged.isolation === undefined && curState.isolation !== undefined) {
      merged.isolation = curState.isolation;
    }
    if (
      merged.providerCapabilities === undefined &&
      curState.providerCapabilities !== undefined
    ) {
      merged.providerCapabilities = curState.providerCapabilities;
    }
    if (merged.applyDisplayRegex === undefined) {
      if (!isTransitionToDormant && sameSessionCard && curState.applyDisplayRegex !== undefined) {
        merged.applyDisplayRegex = Boolean(curState.applyDisplayRegex);
      } else if (merged.preset?.runtimeOptions?.applyDisplayRegex !== undefined) {
        merged.applyDisplayRegex = Boolean(merged.preset.runtimeOptions.applyDisplayRegex);
      }
    }
    if (merged.displayRegexCount === undefined) {
      if (!isTransitionToDormant && sameSessionCard && curState.displayRegexCount !== undefined) {
        merged.displayRegexCount = nonNegativeInt(curState.displayRegexCount);
      } else if (merged.preset?.displayRegexCount !== undefined) {
        merged.displayRegexCount = nonNegativeInt(merged.preset.displayRegexCount);
      }
    }
    if (
      !Object.prototype.hasOwnProperty.call(nextState, "displayPreview") &&
      !isTransitionToDormant &&
      sameSessionCard &&
      curState.displayPreview !== undefined
    ) {
      merged.displayPreview = normalizeDisplayPreview(curState.displayPreview);
    }
    if (
      !Object.prototype.hasOwnProperty.call(nextState, "playerPersonaId") &&
      !isTransitionToDormant &&
      sameSessionCard &&
      curState.playerPersonaId !== undefined
    ) {
      merged.playerPersonaId = normalizeOptionalId(curState.playerPersonaId);
    }
    if (
      !Object.prototype.hasOwnProperty.call(nextState, "presentationStyle") &&
      !isTransitionToDormant &&
      sameSessionCard &&
      curState.presentationStyle !== undefined
    ) {
      merged.presentationStyle = normalizePresentationStyle(curState.presentationStyle);
    }
    if (
      !Object.prototype.hasOwnProperty.call(nextState, "effectiveStoryChoices") &&
      !isTransitionToDormant &&
      sameSessionCard &&
      curState.effectiveStoryChoices !== undefined
    ) {
      merged.effectiveStoryChoices = resolveEffectiveStoryChoices({
        enableStoryChoices: merged.enableStoryChoices !== undefined ? merged.enableStoryChoices : curState.enableStoryChoices,
        presentationStyle: merged.presentationStyle,
      });
    }
    if (nextState.mode === "tavern" && !isTransitionToDormant && sameSessionCard) {
      if (!Object.prototype.hasOwnProperty.call(nextState, "canContinue") && curState.canContinue !== undefined) {
        merged.canContinue = Boolean(curState.canContinue);
      }
      if (!Object.prototype.hasOwnProperty.call(nextState, "canSwipe") && curState.canSwipe !== undefined) {
        merged.canSwipe = Boolean(curState.canSwipe);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "greetingIndex") &&
        curState.greetingIndex !== undefined
      ) {
        merged.greetingIndex = nonNegativeInt(curState.greetingIndex);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "greetingCount") &&
        curState.greetingCount !== undefined
      ) {
        merged.greetingCount = normalizeTavernGreetingCount(curState.greetingCount);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "canSwipeGreeting") &&
        curState.canSwipeGreeting !== undefined
      ) {
        merged.canSwipeGreeting = Boolean(curState.canSwipeGreeting);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "enableChatStatusWidget") &&
        curState.enableChatStatusWidget !== undefined
      ) {
        merged.enableChatStatusWidget = Boolean(curState.enableChatStatusWidget);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "useDefaultStatusFields") &&
        curState.useDefaultStatusFields !== undefined
      ) {
        merged.useDefaultStatusFields = Boolean(curState.useDefaultStatusFields);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "usingDefaultStatusFields") &&
        curState.usingDefaultStatusFields !== undefined
      ) {
        merged.usingDefaultStatusFields = Boolean(curState.usingDefaultStatusFields);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "defaultStatusFieldsEligible") &&
        curState.defaultStatusFieldsEligible !== undefined
      ) {
        merged.defaultStatusFieldsEligible = Boolean(curState.defaultStatusFieldsEligible);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "quickReplies") &&
        curState.quickReplies !== undefined
      ) {
        merged.quickReplies = normalizeTavernQuickReplies(curState.quickReplies);
      }
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "guests") &&
        curState.guests !== undefined
      ) {
        merged.guests = normalizeTavernGuests(curState.guests);
      }
    }
    if (nextState.mode === "novel" && !isTransitionToDormant && sameSessionCard) {
      if (
        !Object.prototype.hasOwnProperty.call(nextState, "canContinueChapter") &&
        curState.canContinueChapter !== undefined
      ) {
        merged.canContinueChapter = Boolean(curState.canContinueChapter);
      }
    }
  }
  return normalizeSessionDisplaySlice(merged);
}

/**
 * Map a preset diagnostic issue code to a localized display label.
 */
export function formatPresetIssueLabel(t, code, count) {
  switch (code) {
    case "proprietary_macro":
      return t("presetIssueProprietaryMacro", { count });
    case "unsupported_macro":
      return t("presetIssueUnsupportedMacro", { count });
    case "script_dependency":
      return t("presetIssueScriptDependency", { count });
    case "tool_hijack":
    case "tool_like_directive":
      return t("presetIssueToolHijack", { count });
    case "template_syntax":
      return t("presetIssueTemplateSyntax", { count });
    default:
      return t("presetIssueUnknown", { code, count });
  }
}
