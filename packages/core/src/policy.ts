import Decimal from "decimal.js";
import type { RiskBand } from "@draw/shared";

/**
 * Draw's own risk rules, which are deliberately stricter than the lending
 * protocol's.
 *
 * Kamino permits 55% loan-to-value on NVDAx, and liquidates at 65%. We expose
 * 35%. The gap is the user's margin for a bad week,
 * and it exists because of something specific to this asset class: tokenized
 * equities trade 24/7 but the underlying market does not, so a position opened
 * on Saturday can gap hard at Monday's open with no chance to react.
 *
 * This is a product decision, not a technical constraint.
 */
export interface RiskPolicy {
  /** Share of collateral value a user may borrow against. */
  maxLtv: Decimal;
  /** Below this health factor the UI turns amber. */
  warnHealthFactor: Decimal;
  /** Below this we refuse new draws entirely. */
  dangerHealthFactor: Decimal;
  /** Under this the network cost stops making sense. */
  minDrawUsd: Decimal;
  /** How long a quote stays signable. */
  quoteTtlSeconds: number;
  /**
   * How far the tokenized share may trade from the share itself, as a
   * percentage, before we stop lending against it.
   *
   * Everything else here assumes an NVDAx is an Nvidia share. It is a claim on
   * one, and a claim that has come loose from the thing it claims is not worth
   * the price the lending market is using.
   */
  maxPegDriftPercent: Decimal;
}

export const DEFAULT_POLICY: RiskPolicy = {
  maxLtv: new Decimal("0.35"),
  warnHealthFactor: new Decimal("1.6"),
  dangerHealthFactor: new Decimal("1.25"),
  minDrawUsd: new Decimal("1"),
  quoteTtlSeconds: 30,
  // Two percent. An xStock normally sits within a few basis points of its
  // share; a couple of percent is well outside ordinary spread and inside the
  // 30 points of margin between our 35% cap and Kamino's 65% liquidation.
  maxPegDriftPercent: new Decimal("2"),
};

export function policyFromEnv(env: Record<string, string | undefined>): RiskPolicy {
  return {
    ...DEFAULT_POLICY,
    maxLtv: new Decimal(env.DRAW_MAX_LTV ?? DEFAULT_POLICY.maxLtv.toString()),
    warnHealthFactor: new Decimal(
      env.DRAW_WARN_HEALTH_FACTOR ?? DEFAULT_POLICY.warnHealthFactor.toString(),
    ),
  };
}

/**
 * How much the user may spend right now, after accounting for what they
 * already owe. Never negative.
 */
export function availableToSpendUsd(
  collateralValueUsd: Decimal,
  existingDebtUsd: Decimal,
  policy: RiskPolicy = DEFAULT_POLICY,
): Decimal {
  const ceiling = collateralValueUsd.mul(policy.maxLtv);
  return Decimal.max(ceiling.sub(existingDebtUsd), 0);
}

/** Collateral value needed to support a given draw under our own LTV cap. */
export function collateralRequiredUsd(
  drawUsd: Decimal,
  policy: RiskPolicy = DEFAULT_POLICY,
): Decimal {
  if (policy.maxLtv.lte(0)) throw new Error("maxLtv must be greater than zero");
  return drawUsd.div(policy.maxLtv);
}

/**
 * collateral x liquidation threshold / debt.
 *
 * Below 1.0 the position is liquidatable. Returns null when there is no debt,
 * because a position with nothing borrowed against it has no health to speak
 * of and showing "infinity" in the UI helps nobody.
 */
export function healthFactor(
  collateralValueUsd: Decimal,
  debtUsd: Decimal,
  liquidationThreshold: Decimal,
): Decimal | null {
  if (debtUsd.lte(0)) return null;
  return collateralValueUsd.mul(liquidationThreshold).div(debtUsd);
}

export function riskBand(
  health: Decimal | null,
  policy: RiskPolicy = DEFAULT_POLICY,
): RiskBand {
  if (health === null) return "none";
  if (health.gte(policy.warnHealthFactor)) return "safe";
  if (health.gte(policy.dangerHealthFactor)) return "warn";
  return "danger";
}

/**
 * The collateral price at which this position becomes liquidatable.
 *
 * This is the number worth putting in front of a user. "Health factor 1.42"
 * means nothing to someone who just wants to buy a thing; "your position is at
 * risk if NVDA drops below $82.40" is immediately legible.
 */
export function liquidationPriceUsd(
  debtUsd: Decimal,
  collateralAmount: Decimal,
  liquidationThreshold: Decimal,
): Decimal {
  if (collateralAmount.lte(0) || liquidationThreshold.lte(0)) {
    return new Decimal(0);
  }
  return debtUsd.div(collateralAmount.mul(liquidationThreshold));
}

/** How far the collateral can fall before trouble, as a percentage. */
export function priceDropToLiquidationPercent(
  currentPriceUsd: Decimal,
  liquidationPrice: Decimal,
): Decimal {
  if (currentPriceUsd.lte(0)) return new Decimal(0);
  const drop = currentPriceUsd.sub(liquidationPrice).div(currentPriceUsd).mul(100);
  return Decimal.max(drop, 0);
}

export type DrawRejection =
  | { ok: true }
  | {
      ok: false;
      reason: "below-minimum" | "exceeds-available" | "unhealthy" | "depegged";
    };

/**
 * Has the wrapper come loose from the share?
 *
 * Checked before anything else in a draw, because if this is true then every
 * other number — the collateral value, the health factor, the liquidation
 * price we put in front of the user — is computed from a price that no longer
 * describes the asset.
 *
 * `null` means we could not read the feed. That is deliberately not a
 * rejection: an oracle outage should not stop every payment, and at a 35% cap
 * against a 65% liquidation threshold there is room to absorb not knowing for
 * a few minutes. It is surfaced to the user as unverified rather than hidden.
 */
export function checkPegAcceptable(
  driftPercent: Decimal | null,
  policy: RiskPolicy = DEFAULT_POLICY,
): boolean {
  if (driftPercent === null) return true;
  return driftPercent.lte(policy.maxPegDriftPercent);
}

/**
 * What a user can draw right now, given everything they hold and owe.
 *
 * A draw locks fresh collateral from the wallet, so two limits apply: the new
 * slice must be within the cap of what the wallet holds, and the whole
 * position (deposited + wallet) must stay within the cap after the new debt.
 * This is the number the portfolio shows and the number a quote honours.
 */
export function availableForDraw(
  walletCollateralUsd: Decimal,
  depositedUsd: Decimal,
  debtUsd: Decimal,
  policy: RiskPolicy = DEFAULT_POLICY,
): Decimal {
  const fromWallet = walletCollateralUsd.mul(policy.maxLtv);
  const fromPosition = walletCollateralUsd.add(depositedUsd).mul(policy.maxLtv).sub(debtUsd);
  return Decimal.max(Decimal.min(fromWallet, fromPosition), 0);
}

export type DrawPlan =
  | {
      ok: true;
      /** Collateral value to lock now, from the wallet. */
      collateralUsd: Decimal;
      /** Health of the whole position once the draw settles. */
      projectedHealth: Decimal;
    }
  | {
      ok: false;
      reason: "below-minimum" | "exceeds-available" | "unhealthy" | "depegged";
      availableUsd: Decimal;
    };

/**
 * Size a draw against the user's whole Kamino position, not just the new slice.
 *
 * Kamino liquidates the obligation as a whole, so the numbers that matter are
 * total deposits against total debt. The rule:
 *   1. A position already below the amber line gets no new draws. The user
 *      should add collateral or repay first.
 *   2. Lock at least the slice (draw ÷ cap), and if the position has drifted
 *      above the cap since earlier draws, lock enough to bring the whole thing
 *      back to the cap.
 * The result never leaves the position above `maxLtv`.
 */
export function planDraw(params: {
  drawUsd: Decimal;
  walletCollateralUsd: Decimal;
  depositedUsd: Decimal;
  debtUsd: Decimal;
  liquidationThreshold: Decimal;
  pegDriftPercent?: Decimal | null;
  policy?: RiskPolicy;
}): DrawPlan {
  const {
    drawUsd,
    walletCollateralUsd,
    depositedUsd,
    debtUsd,
    liquidationThreshold,
    pegDriftPercent = null,
    policy = DEFAULT_POLICY,
  } = params;

  const availableUsd = availableForDraw(walletCollateralUsd, depositedUsd, debtUsd, policy);
  const reject = (reason: Exclude<DrawPlan, { ok: true }>["reason"]): DrawPlan => ({
    ok: false,
    reason,
    availableUsd,
  });

  if (!checkPegAcceptable(pegDriftPercent, policy)) return reject("depegged");
  if (drawUsd.lt(policy.minDrawUsd)) return reject("below-minimum");

  const current = healthFactor(depositedUsd, debtUsd, liquidationThreshold);
  if (current !== null && current.lt(policy.warnHealthFactor)) return reject("unhealthy");

  if (drawUsd.gt(availableUsd)) return reject("exceeds-available");

  const slice = collateralRequiredUsd(drawUsd, policy);
  const topUp = collateralRequiredUsd(debtUsd.add(drawUsd), policy).sub(depositedUsd);
  const collateralUsd = Decimal.max(slice, topUp);

  const projectedHealth = healthFactor(
    depositedUsd.add(collateralUsd),
    debtUsd.add(drawUsd),
    liquidationThreshold,
  ) as Decimal; // debt + draw > 0 here, so never null

  // Belt and braces: by construction this is ≥ threshold ÷ cap.
  if (projectedHealth.lt(policy.dangerHealthFactor)) return reject("unhealthy");

  return { ok: true, collateralUsd, projectedHealth };
}

/**
 * Gate a draw before we build anything. Every one of these must be checked
 * server side — the client's idea of what is affordable is a suggestion.
 *
 * Kept for the slice-only checks its tests describe; quotes use planDraw,
 * which accounts for the whole position.
 */
export function checkDrawAllowed(params: {
  drawUsd: Decimal;
  collateralValueUsd: Decimal;
  existingDebtUsd: Decimal;
  liquidationThreshold: Decimal;
  /** How far the collateral has drifted from its underlying. Null if unknown. */
  pegDriftPercent?: Decimal | null;
  policy?: RiskPolicy;
}): DrawRejection {
  const {
    drawUsd,
    collateralValueUsd,
    existingDebtUsd,
    liquidationThreshold,
    pegDriftPercent = null,
    policy = DEFAULT_POLICY,
  } = params;

  // First, because a broken peg invalidates every number below it.
  if (!checkPegAcceptable(pegDriftPercent, policy)) {
    return { ok: false, reason: "depegged" };
  }

  if (drawUsd.lt(policy.minDrawUsd)) {
    return { ok: false, reason: "below-minimum" };
  }

  const available = availableToSpendUsd(collateralValueUsd, existingDebtUsd, policy);
  if (drawUsd.gt(available)) {
    return { ok: false, reason: "exceeds-available" };
  }

  const projected = healthFactor(
    collateralValueUsd,
    existingDebtUsd.add(drawUsd),
    liquidationThreshold,
  );
  if (projected !== null && projected.lt(policy.dangerHealthFactor)) {
    return { ok: false, reason: "unhealthy" };
  }

  return { ok: true };
}

export type WithdrawalPlan =
  | {
      ok: true;
      /** True when nothing is owed: withdraw every share, exactly. */
      all: boolean;
      /** Collateral value to withdraw. */
      usd: Decimal;
    }
  | { ok: false; reason: "nothing-deposited" | "repay-first" };

/**
 * Where a partial withdrawal leaves the position: 30%, five points under the
 * 35% cap. Sizing it to exactly 35% meant any price tick, or a second
 * withdrawal built from the same snapshot, put the user over Draw's cap
 * (independent review, 2026-12-02, M1). Submit also re-checks with
 * withdrawalStillSafe against the live position.
 */
export const WITHDRAW_TARGET_LTV = new Decimal("0.30");

/**
 * How much collateral can come back to the wallet (safety checklist S-8).
 *
 * With nothing owed, all of it. With debt open, only what leaves the whole
 * position at WITHDRAW_TARGET_LTV. Kamino would allow more, up to its own
 * limit, but that would put the user closer to liquidation than Draw ever
 * lends at.
 */
export function planWithdrawal(params: {
  depositedUsd: Decimal;
  debtUsd: Decimal;
  /** Omit to withdraw as much as is safe. */
  requestedUsd?: Decimal;
  policy?: RiskPolicy;
}): WithdrawalPlan {
  const { depositedUsd, debtUsd, requestedUsd, policy = DEFAULT_POLICY } = params;

  if (depositedUsd.lte(0)) return { ok: false, reason: "nothing-deposited" };

  if (debtUsd.lte(0)) {
    const all = !requestedUsd || requestedUsd.gte(depositedUsd);
    return { ok: true, all, usd: all ? depositedUsd : requestedUsd };
  }

  const target = Decimal.min(WITHDRAW_TARGET_LTV, policy.maxLtv);
  const mustKeep = debtUsd.div(target);
  const safeMax = depositedUsd.sub(mustKeep);
  if (safeMax.lte(0)) return { ok: false, reason: "repay-first" };

  const usd = requestedUsd ? Decimal.min(requestedUsd, safeMax) : safeMax;
  return { ok: true, all: false, usd };
}

/**
 * Re-check a withdrawal against the position as it is now, just before the fee
 * payer co-signs it. The build-time plan used a snapshot; another withdrawal
 * or a draw may have landed since. Refuse if this one would leave the loan
 * above Draw's cap.
 */
export function withdrawalStillSafe(params: {
  depositedUsd: Decimal;
  debtUsd: Decimal;
  withdrawUsd: Decimal;
  policy?: RiskPolicy;
}): boolean {
  const { depositedUsd, debtUsd, withdrawUsd, policy = DEFAULT_POLICY } = params;
  if (debtUsd.lte(0)) return true;
  const left = depositedUsd.sub(withdrawUsd);
  if (left.lte(0)) return false;
  return debtUsd.div(left).lte(policy.maxLtv);
}
