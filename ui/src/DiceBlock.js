import { computed, ref, watch } from "vue";
import { useMessageBlock, useOwner } from "@kohakuterrarium/ui-sdk";

import { useRoleplayText } from "./strings.js";

/**
 * Parse a ```kt_roleplay.dice``` fenced JSON payload and extract only a strict string rollId.
 * Never trusts self-declared roll totals or dice arrays from model output.
 */
export function parseDiceFence(source) {
  if (typeof source !== "string") return null;
  const trimmed = source.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rollId = typeof parsed.rollId === "string" ? parsed.rollId.trim() : "";
    if (!rollId || rollId.length > 128) return null;
    return { rollId };
  } catch (_err) {
    return null;
  }
}

/**
 * Normalize a host-verified dice receipt for rendering.
 * Returns null if the host payload is malformed or missing required totals.
 */
export function normalizeVerifiedDiceReceipt(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const total = Number(raw.total);
  if (!Number.isFinite(total)) return null;
  const expression = typeof raw.expression === "string" ? raw.expression.trim() : "";
  const mode =
    raw.mode === "advantage" || raw.mode === "disadvantage" ? raw.mode : "normal";
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
  const modifier = Number.isFinite(Number(raw.modifier)) ? Number(raw.modifier) : 0;
  const rawGroups = Array.isArray(raw.groups)
    ? raw.groups
    : Array.isArray(raw.rolls)
      ? [raw.rolls]
      : [];
  const groups = rawGroups
    .filter((g) => Array.isArray(g))
    .map((g) => g.map((v) => Number(v)).filter((v) => Number.isFinite(v)));
  const rawIdx =
    Number.isInteger(raw.chosenIndex)
      ? raw.chosenIndex
      : Number.isInteger(raw.selectedIndex)
        ? raw.selectedIndex
        : 0;
  const selectedIndex =
    rawIdx >= 0 && rawIdx < groups.length ? rawIdx : 0;
  const dc =
    raw.dc !== undefined && raw.dc !== null && Number.isFinite(Number(raw.dc))
      ? Number(raw.dc)
      : null;
  const passed =
    typeof raw.passed === "boolean"
      ? raw.passed
      : dc !== null
        ? total >= dc
        : null;
  const critical =
    raw.critical === "success" || raw.critical === "failure" ? raw.critical : null;

  return {
    rollId: typeof raw.rollId === "string" ? raw.rollId : "",
    expression,
    mode,
    reason,
    groups,
    selectedIndex,
    modifier,
    total,
    dc,
    passed,
    critical,
  };
}

/**
 * Message renderer for ```kt_roleplay.dice``` fenced blocks.
 * Always verifies `rollId` against the host via `owner.call("get_dice_receipt", { rollId })`.
 * Forged or unverified payloads are NEVER rendered as host-verified dice cards.
 */
export const DiceBlock = {
  name: "RoleplayDiceBlock",
  setup() {
    const block = useMessageBlock();
    const t = useRoleplayText();
    let owner = null;
    try {
      owner = useOwner();
    } catch (_err) {
      owner = null;
    }

    const verifying = ref(false);
    const verifiedReceipt = ref(null);
    const unverifiedReason = ref("");
    let verifySeq = 0;

    const parsed = computed(() => parseDiceFence(block.source.value));

    async function verifyRoll() {
      const seq = ++verifySeq;
      verifiedReceipt.value = null;
      unverifiedReason.value = "";

      const info = parsed.value;
      if (!info || !info.rollId) {
        unverifiedReason.value = t("diceUnverifiedNotice");
        return;
      }
      if (!owner || typeof owner.call !== "function") {
        unverifiedReason.value = t("diceUnverifiedNotice");
        return;
      }

      verifying.value = true;
      try {
        const reply = await owner.call("get_dice_receipt", { rollId: info.rollId });
        if (seq !== verifySeq) return;
        if (reply && reply.verified === true) {
          const normalized = normalizeVerifiedDiceReceipt(reply.receipt);
          if (normalized) {
            verifiedReceipt.value = normalized;
            return;
          }
        }
        unverifiedReason.value = t("diceUnverifiedNotice");
      } catch (_err) {
        if (seq === verifySeq) {
          unverifiedReason.value = t("diceUnverifiedNotice");
        }
      } finally {
        if (seq === verifySeq) {
          verifying.value = false;
        }
      }
    }

    watch(
      () => [block.source.value, owner?.status?.value],
      () => {
        void verifyRoll();
      },
      { immediate: true },
    );

    const modifierText = computed(() => {
      const mod = verifiedReceipt.value?.modifier || 0;
      if (mod > 0) return `+${mod}`;
      if (mod < 0) return String(mod);
      return "";
    });

    const modeBadgeLabel = computed(() => {
      const mode = verifiedReceipt.value?.mode;
      if (mode === "advantage") return t("diceModeAdvantage");
      if (mode === "disadvantage") return t("diceModeDisadvantage");
      return "";
    });

    const modeRuleHint = computed(() => {
      const mode = verifiedReceipt.value?.mode;
      if (mode === "advantage") return t("diceRuleAdvantageHint");
      if (mode === "disadvantage") return t("diceRuleDisadvantageHint");
      return "";
    });

    return {
      block,
      t,
      verifying,
      verifiedReceipt,
      unverifiedReason,
      modifierText,
      modeBadgeLabel,
      modeRuleHint,
    };
  },
  template: `
    <div
      v-if="verifiedReceipt"
      class="ktrp-dice-card"
      :class="{
        'is-crit-success': verifiedReceipt.critical === 'success',
        'is-crit-failure': verifiedReceipt.critical === 'failure',
      }"
      data-testid="kt-rp-dice-card"
      :data-roll-id="verifiedReceipt.rollId"
      :data-critical="verifiedReceipt.critical || ''"
    >
      <div class="ktrp-dice-head">
        <div class="ktrp-dice-title-wrap">
          <svg
            class="ktrp-dice-icon"
            viewBox="0 0 24 24"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="3" width="18" height="18" rx="3" ry="3" />
            <circle cx="8.5" cy="8.5" r="1" fill="currentColor" />
            <circle cx="15.5" cy="8.5" r="1" fill="currentColor" />
            <circle cx="12" cy="12" r="1" fill="currentColor" />
            <circle cx="8.5" cy="15.5" r="1" fill="currentColor" />
            <circle cx="15.5" cy="15.5" r="1" fill="currentColor" />
          </svg>
          <strong class="ktrp-dice-reason" data-testid="kt-rp-dice-reason">
            {{ verifiedReceipt.reason || t('diceDefaultReason') }}
          </strong>
        </div>

        <div class="ktrp-chip-row">
          <span class="ktrp-chip ktrp-mono-chip" data-testid="kt-rp-dice-expr">
            {{ verifiedReceipt.expression }}
          </span>
          <span
            v-if="modeBadgeLabel"
            class="ktrp-chip ktrp-chip--accent"
            :title="modeRuleHint"
            data-testid="kt-rp-dice-mode"
          >
            {{ modeBadgeLabel }}
          </span>
          <span class="ktrp-chip ktrp-dice-verified-pill" data-testid="kt-rp-dice-verified">
            {{ t('diceHostVerifiedBadge') }}
          </span>
        </div>
      </div>

      <div class="ktrp-dice-body">
        <div class="ktrp-dice-groups" data-testid="kt-rp-dice-groups">
          <div
            v-for="(group, gIdx) in verifiedReceipt.groups"
            :key="gIdx"
            class="ktrp-dice-group"
            :class="{
              'is-selected': gIdx === verifiedReceipt.selectedIndex,
              'is-discarded': verifiedReceipt.groups.length > 1 && gIdx !== verifiedReceipt.selectedIndex,
            }"
            :data-selected="String(gIdx === verifiedReceipt.selectedIndex)"
          >
            <span
              v-for="(die, dIdx) in group"
              :key="dIdx"
              class="ktrp-die-face"
            >
              {{ die }}
            </span>
          </div>
          <span v-if="modifierText" class="ktrp-dice-mod" data-testid="kt-rp-dice-modifier">
            {{ modifierText }}
          </span>
        </div>

        <div class="ktrp-dice-total-wrap">
          <span class="ktrp-dice-eq" aria-hidden="true">=</span>
          <strong class="ktrp-dice-total" data-testid="kt-rp-dice-total">
            {{ verifiedReceipt.total }}
          </strong>
        </div>
      </div>

      <div
        v-if="verifiedReceipt.dc !== null || verifiedReceipt.critical || modeRuleHint"
        class="ktrp-dice-foot"
      >
        <span
          v-if="verifiedReceipt.dc !== null"
          class="ktrp-chip ktrp-dice-dc-pill"
          :class="verifiedReceipt.passed ? 'is-pass' : 'is-fail'"
          data-testid="kt-rp-dice-dc"
        >
          {{
            t(verifiedReceipt.passed ? 'diceDcPassed' : 'diceDcFailed', {
              dc: verifiedReceipt.dc,
            })
          }}
        </span>
        <span
          v-if="verifiedReceipt.critical === 'success'"
          class="ktrp-chip ktrp-dice-crit-pill is-pass"
          data-testid="kt-rp-dice-crit"
        >
          {{ t('diceCritSuccess') }}
        </span>
        <span
          v-else-if="verifiedReceipt.critical === 'failure'"
          class="ktrp-chip ktrp-dice-crit-pill is-fail"
          data-testid="kt-rp-dice-crit"
        >
          {{ t('diceCritFailure') }}
        </span>
        <span v-if="modeRuleHint" class="ktrp-muted ktrp-dice-rule-hint">
          {{ modeRuleHint }}
        </span>
      </div>
    </div>

    <div v-else-if="verifying" class="ktrp-dice-unverified" role="status" data-testid="kt-rp-dice-verifying">
      <span class="ktrp-muted">{{ t('diceVerifying') }}</span>
    </div>

    <div v-else class="ktrp-dice-unverified" data-testid="kt-rp-dice-unverified">
      <div class="ktrp-dice-unverified-head">
        <span class="ktrp-chip">{{ t('diceUnverifiedBadge') }}</span>
        <span class="ktrp-muted">{{ unverifiedReason || t('diceUnverifiedNotice') }}</span>
      </div>
      <pre class="ktrp-pre ktrp-dice-fallback-pre">{{ block.source.value }}</pre>
    </div>
  `,
};
