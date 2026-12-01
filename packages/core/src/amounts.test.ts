import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import {
  KAMINO_MAX_AMOUNT,
  minorToBaseUnits,
  planRepayment,
  repayInstructionAmount,
  tokensForUsdFloor,
} from "./amounts";

const USDC = 6;

describe("minorToBaseUnits", () => {
  it("converts cents to USDC base units exactly", () => {
    expect(minorToBaseUnits(4000, USDC)).toBe(40_000_000n);
    expect(minorToBaseUnits(1, USDC)).toBe(10_000n);
  });

  it("stays exact where float maths drifts", () => {
    // 0.29 * 1e6 = 289999.99999999994 in floating point.
    expect(minorToBaseUnits(29, USDC)).toBe(290_000n);
    // A large amount: $90,071,992,547.41 in cents is near Number.MAX_SAFE_INTEGER.
    expect(minorToBaseUnits(9_007_199_254_741, USDC)).toBe(90_071_992_547_410_000n);
  });

  it("follows the mint's decimals rather than assuming six", () => {
    expect(minorToBaseUnits(150, 9)).toBe(1_500_000_000n);
    expect(minorToBaseUnits(150, 2)).toBe(150n);
  });

  it("rejects fractional, negative and unsafe cents", () => {
    expect(() => minorToBaseUnits(1.5, USDC)).toThrow();
    expect(() => minorToBaseUnits(-1, USDC)).toThrow();
    expect(() => minorToBaseUnits(Number.MAX_SAFE_INTEGER + 1, USDC)).toThrow();
  });

  it("rejects mints with fewer than two decimals", () => {
    expect(() => minorToBaseUnits(100, 0)).toThrow();
  });
});

describe("planRepayment — partial repayment", () => {
  // $40.00 borrowed plus a little interest: 40.012345 USDC owed.
  const owedBaseUnits = 40_012_345n;
  const owedUsd = new Decimal("40.012345");

  it("repays everything when no amount is given", () => {
    const plan = planRepayment({ owedBaseUnits, owedUsd, decimals: USDC });
    expect(plan.amount).toBe(owedBaseUnits);
    expect(plan.full).toBe(true);
    expect(plan.repaidUsd.toFixed(2)).toBe("40.01");
  });

  it("repays exactly the requested part", () => {
    const plan = planRepayment({ amountMinor: 1500, owedBaseUnits, owedUsd, decimals: USDC });
    expect(plan.amount).toBe(15_000_000n);
    expect(plan.full).toBe(false);
  });

  it("reports what a partial repayment covers, not the whole debt", () => {
    // Regression: /api/repay used to return the full debt as repaidUsd.
    const plan = planRepayment({ amountMinor: 1500, owedBaseUnits, owedUsd, decimals: USDC });
    expect(plan.repaidUsd.toFixed(2)).toBe("15.00");
  });

  it("clamps an over-payment to what is owed", () => {
    const plan = planRepayment({ amountMinor: 10_000, owedBaseUnits, owedUsd, decimals: USDC });
    expect(plan.amount).toBe(owedBaseUnits);
    expect(plan.full).toBe(true);
  });

  it("treats paying the exact cents owed as partial when interest leaves dust", () => {
    // $40.01 is 40_010_000 base units, 2_345 short of the debt. The position
    // stays open. The UI must not say "paid off". See safety checklist S-9.
    const plan = planRepayment({ amountMinor: 4001, owedBaseUnits, owedUsd, decimals: USDC });
    expect(plan.full).toBe(false);
    expect(owedBaseUnits - plan.amount).toBe(2_345n);
  });

  it("refuses when nothing is owed", () => {
    expect(() =>
      planRepayment({ owedBaseUnits: 0n, owedUsd: new Decimal(0), decimals: USDC }),
    ).toThrow();
  });

  it("refuses a zero repayment", () => {
    expect(() =>
      planRepayment({ amountMinor: 0, owedBaseUnits, owedUsd, decimals: USDC }),
    ).toThrow();
  });
});

describe("full repayment uses Kamino's repay-max (S-9)", () => {
  it("asks Kamino to repay everything owed at execution, not a build-time snapshot", () => {
    const plan = planRepayment({ owedBaseUnits: 40_012_345n, owedUsd: new Decimal("40.012345"), decimals: 6 });
    expect(repayInstructionAmount(plan)).toBe(KAMINO_MAX_AMOUNT);
  });

  it("an over-payment clamped to the debt is also a full repayment", () => {
    const plan = planRepayment({ amountMinor: 10_000, owedBaseUnits: 40_012_345n, owedUsd: new Decimal("40.012345"), decimals: 6 });
    expect(repayInstructionAmount(plan)).toBe(KAMINO_MAX_AMOUNT);
  });

  it("a partial repayment sends the exact amount", () => {
    const plan = planRepayment({ amountMinor: 1500, owedBaseUnits: 40_012_345n, owedUsd: new Decimal("40.012345"), decimals: 6 });
    expect(repayInstructionAmount(plan)).toBe("15000000");
  });
});

describe("tokensForUsdFloor — sizing a withdrawal", () => {
  it("rounds down so a withdrawal never exceeds the safe maximum", () => {
    // $428.57 at $139.72 = 3.06734898... NVDAx (8 decimals)
    expect(tokensForUsdFloor(new Decimal("428.57"), new Decimal("139.72"), 8)).toBe(306_734_898n);
  });

  it("refuses a zero price", () => {
    expect(() => tokensForUsdFloor(new Decimal(1), new Decimal(0), 8)).toThrow();
  });
});
