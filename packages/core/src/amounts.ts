import Decimal from "decimal.js";

/**
 * Cents (minor units) to token base units, in integer arithmetic.
 *
 * Replaces `BigInt(Math.round((amountMinor / 100) * 1_000_000))`, which went
 * through a float and assumed six decimals. Cents are exact; floats are not.
 */
export function minorToBaseUnits(amountMinor: number, decimals: number): bigint {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
    throw new Error(`amountMinor must be a non-negative integer, got ${amountMinor}`);
  }
  if (!Number.isInteger(decimals) || decimals < 2) {
    throw new Error(`decimals must be an integer of at least 2, got ${decimals}`);
  }
  return BigInt(amountMinor) * 10n ** BigInt(decimals - 2);
}

export interface RepayPlan {
  /** Base units to repay, never more than is owed. */
  amount: bigint;
  /** True when this clears the whole debt as of the build. */
  full: boolean;
  /** What this repayment is worth in USD, for the confirmation screen. */
  repaidUsd: Decimal;
}

/**
 * Size a repayment.
 *
 * No amount means "repay everything". An amount above the debt is clamped to
 * the debt. `repaidUsd` is the share of the debt's USD value being repaid, so a
 * partial repayment reports what is actually being paid, not the whole debt.
 */
export function planRepayment(params: {
  amountMinor?: number;
  owedBaseUnits: bigint;
  owedUsd: Decimal;
  decimals: number;
}): RepayPlan {
  const { amountMinor, owedBaseUnits, owedUsd, decimals } = params;

  if (owedBaseUnits <= 0n) {
    throw new Error("Nothing is owed");
  }

  const requested =
    amountMinor === undefined ? owedBaseUnits : minorToBaseUnits(amountMinor, decimals);

  if (requested <= 0n) {
    throw new Error("Repayment must be greater than zero");
  }

  const amount = requested > owedBaseUnits ? owedBaseUnits : requested;
  const full = amount === owedBaseUnits;

  const repaidUsd = full
    ? owedUsd
    : owedUsd.mul(amount.toString()).div(owedBaseUnits.toString());

  return { amount, full, repaidUsd };
}
