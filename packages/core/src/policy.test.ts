import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import {
  DEFAULT_POLICY,
  availableToSpendUsd,
  availableForDraw,
  checkDrawAllowed,
  planDraw,
  planWithdrawal,
  withdrawalStillSafe,
  checkPegAcceptable,
  collateralRequiredUsd,
  healthFactor,
  liquidationPriceUsd,
  priceDropToLiquidationPercent,
  riskBand,
} from "./policy";

const d = (v: string | number) => new Decimal(v);

// A position of 1.42 NVDAx at $139.72, which is the example carried through
// the product copy.
const COLLATERAL_USD = d("198.40");
const LIQUIDATION_THRESHOLD = d("0.70");

describe("availableToSpendUsd", () => {
  it("caps spending at the policy LTV, not the protocol maximum", () => {
    const available = availableToSpendUsd(COLLATERAL_USD, d(0));
    expect(available.toFixed(2)).toBe("69.44");
  });

  it("subtracts debt the user already carries", () => {
    const available = availableToSpendUsd(COLLATERAL_USD, d("20"));
    expect(available.toFixed(2)).toBe("49.44");
  });

  it("never goes negative when debt exceeds the ceiling", () => {
    const available = availableToSpendUsd(COLLATERAL_USD, d("500"));
    expect(available.toString()).toBe("0");
  });

  it("returns zero for an empty portfolio", () => {
    expect(availableToSpendUsd(d(0), d(0)).toString()).toBe("0");
  });
});

describe("collateralRequiredUsd", () => {
  it("inverts the LTV cap", () => {
    expect(collateralRequiredUsd(d("35")).toFixed(2)).toBe("100.00");
  });
});

describe("healthFactor", () => {
  it("is null when nothing is borrowed", () => {
    expect(healthFactor(COLLATERAL_USD, d(0), LIQUIDATION_THRESHOLD)).toBeNull();
  });

  it("reflects collateral against debt", () => {
    const hf = healthFactor(COLLATERAL_USD, d("40"), LIQUIDATION_THRESHOLD);
    expect(hf?.toFixed(2)).toBe("3.47");
  });

  it("falls below 1 once debt outruns the threshold value", () => {
    const hf = healthFactor(COLLATERAL_USD, d("150"), LIQUIDATION_THRESHOLD);
    expect(hf?.lt(1)).toBe(true);
  });
});

describe("riskBand", () => {
  it("reports none without debt", () => {
    expect(riskBand(null)).toBe("none");
  });

  it("reports safe above the warn threshold", () => {
    expect(riskBand(d("2.0"))).toBe("safe");
  });

  it("treats the warn threshold itself as safe", () => {
    expect(riskBand(DEFAULT_POLICY.warnHealthFactor)).toBe("safe");
  });

  it("reports warn between the thresholds", () => {
    expect(riskBand(d("1.4"))).toBe("warn");
  });

  it("reports danger below the danger threshold", () => {
    expect(riskBand(d("1.1"))).toBe("danger");
  });
});

describe("liquidationPriceUsd", () => {
  it("finds the price at which the position is liquidatable", () => {
    const price = liquidationPriceUsd(d("40"), d("1.42"), LIQUIDATION_THRESHOLD);
    expect(price.toFixed(2)).toBe("40.24");
  });

  it("is zero when there is no collateral to value", () => {
    expect(liquidationPriceUsd(d("40"), d(0), LIQUIDATION_THRESHOLD).toString()).toBe("0");
  });
});

describe("priceDropToLiquidationPercent", () => {
  it("expresses the buffer as a percentage fall", () => {
    const drop = priceDropToLiquidationPercent(d("139.72"), d("40.24"));
    expect(drop.toFixed(0)).toBe("71");
  });

  it("clamps to zero when already below the liquidation price", () => {
    expect(priceDropToLiquidationPercent(d("30"), d("40")).toString()).toBe("0");
  });
});

describe("checkDrawAllowed", () => {
  const base = {
    collateralValueUsd: COLLATERAL_USD,
    existingDebtUsd: d(0),
    liquidationThreshold: LIQUIDATION_THRESHOLD,
  };

  it("allows a draw inside the cap", () => {
    expect(checkDrawAllowed({ ...base, drawUsd: d("40") })).toEqual({ ok: true });
  });

  it("allows a draw exactly at the cap", () => {
    expect(checkDrawAllowed({ ...base, drawUsd: d("69.44") })).toEqual({ ok: true });
  });

  it("rejects dust", () => {
    expect(checkDrawAllowed({ ...base, drawUsd: d("0.10") })).toEqual({
      ok: false,
      reason: "below-minimum",
    });
  });

  it("rejects a draw beyond what is available", () => {
    expect(checkDrawAllowed({ ...base, drawUsd: d("100") })).toEqual({
      ok: false,
      reason: "exceeds-available",
    });
  });

  it("rejects when existing debt has already used the capacity", () => {
    expect(
      checkDrawAllowed({ ...base, existingDebtUsd: d("69"), drawUsd: d("10") }),
    ).toEqual({ ok: false, reason: "exceeds-available" });
  });
});

describe("peg", () => {
  const base = {
    collateralValueUsd: d("198.40"),
    existingDebtUsd: d("0"),
    liquidationThreshold: d("0.65"),
    drawUsd: d("40"),
  };

  it("accepts a wrapper trading on top of its share", () => {
    expect(checkPegAcceptable(d("0.09"))).toBe(true);
  });

  it("accepts drift exactly at the cap", () => {
    expect(checkPegAcceptable(d("2"))).toBe(true);
  });

  it("rejects drift past the cap", () => {
    expect(checkPegAcceptable(d("2.01"))).toBe(false);
  });

  it("treats an unreadable feed as unknown, not as broken", () => {
    expect(checkPegAcceptable(null)).toBe(true);
  });

  it("refuses a draw when the collateral has come loose", () => {
    expect(
      checkDrawAllowed({ ...base, pegDriftPercent: d("6.2") }),
    ).toEqual({ ok: false, reason: "depegged" });
  });

  it("checks the peg before anything else, because it invalidates the rest", () => {
    // Dust *and* depegged. The peg is the reason that comes back, because a
    // broken peg means the amount was never the interesting problem.
    expect(
      checkDrawAllowed({ ...base, drawUsd: d("0.10"), pegDriftPercent: d("9") }),
    ).toEqual({ ok: false, reason: "depegged" });
  });

  it("allows a draw when the peg is holding", () => {
    expect(
      checkDrawAllowed({ ...base, pegDriftPercent: d("0.0918") }),
    ).toEqual({ ok: true });
  });
});

describe("planDraw — sizing a draw against the whole position (S-5)", () => {
  const T = d("0.65");
  const plan = (o: Partial<Parameters<typeof planDraw>[0]>) =>
    planDraw({
      drawUsd: d(40),
      walletCollateralUsd: d(1000),
      depositedUsd: d(0),
      debtUsd: d(0),
      liquidationThreshold: T,
      ...o,
    });

  it("first draw locks the 35% slice", () => {
    const p = plan({});
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.collateralUsd.toFixed(2)).toBe("114.29");
  });

  it("caps availability by the wallet as well as the whole position", () => {
    // 35% of the wallet is $350; 35% of everything ($1,500) less $200 owed is $325.
    expect(availableForDraw(d(1000), d(500), d(200)).toFixed(2)).toBe("325.00");
    // An empty wallet can't fund any new collateral.
    expect(availableForDraw(d(0), d(5000), d(0)).toString()).toBe("0");
  });

  it("refuses when the existing position is below the amber line", () => {
    // 560 × 0.65 / 340 = 1.07
    expect(plan({ depositedUsd: d(560), debtUsd: d(340) })).toMatchObject({ ok: false, reason: "unhealthy" });
  });

  it("refuses more than is available", () => {
    expect(plan({ drawUsd: d("350.01") })).toMatchObject({ ok: false, reason: "exceeds-available" });
  });

  it("never leaves the whole position above the cap", () => {
    // Many shapes of existing position; the result must always be ≤ 35% LTV.
    const cases: Array<[number, number, number]> = [
      [0, 0, 40], [1000, 300, 100], [1000, 380, 20], [400, 100, 200], [2000, 100, 5],
    ];
    for (const [dep, debt, draw] of cases) {
      const p = plan({ depositedUsd: d(dep), debtUsd: d(debt), drawUsd: d(draw) });
      expect(p.ok).toBe(true);
      if (p.ok) {
        const ltv = d(debt).add(draw).div(d(dep).add(p.collateralUsd));
        // Topping up to exactly 35% can land 1e-20 over in 20-digit decimals.
        // On chain the collateral is then rounded UP to whole base units.
        expect(ltv.lte("0.350000001")).toBe(true);
        expect(p.projectedHealth.gte(DEFAULT_POLICY.dangerHealthFactor)).toBe(true);
      }
    }
  });

  it("checks the peg and the minimum first", () => {
    expect(plan({ pegDriftPercent: d(5) })).toMatchObject({ ok: false, reason: "depegged" });
    expect(plan({ drawUsd: d("0.5") })).toMatchObject({ ok: false, reason: "below-minimum" });
  });
});

describe("planWithdrawal — getting shares back (S-8)", () => {
  it("with nothing owed, everything can come back", () => {
    expect(planWithdrawal({ depositedUsd: d(500), debtUsd: d(0) })).toEqual({ ok: true, all: true, usd: d(500) });
  });

  it("with debt open, only what keeps the position at the 30% withdrawal target", () => {
    // $1,000 deposited, $200 owed: must keep 200 / 0.30 = $666.67 → $333.33 can leave.
    // The target sits below the 35% cap so a price tick or a race can't push past it.
    const p = planWithdrawal({ depositedUsd: d(1000), debtUsd: d(200) });
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.all).toBe(false);
      expect(p.usd.toFixed(2)).toBe("333.33");
    }
  });

  it("clamps a request to the safe maximum", () => {
    const p = planWithdrawal({ depositedUsd: d(1000), debtUsd: d(200), requestedUsd: d(900) });
    expect(p.ok && p.usd.toFixed(2)).toBe("333.33");
  });

  it("honours a smaller request", () => {
    const p = planWithdrawal({ depositedUsd: d(1000), debtUsd: d(200), requestedUsd: d(100) });
    expect(p.ok && p.usd.toFixed(2)).toBe("100.00");
  });

  it("refuses when the position is already at or above the cap", () => {
    expect(planWithdrawal({ depositedUsd: d(1000), debtUsd: d(400) })).toMatchObject({ ok: false, reason: "repay-first" });
  });

  it("refuses when nothing is deposited", () => {
    expect(planWithdrawal({ depositedUsd: d(0), debtUsd: d(0) })).toMatchObject({ ok: false, reason: "nothing-deposited" });
  });

  it("refuses when the position is above the withdrawal target but under the cap", () => {
    // 320 / 1000 = 32%: under 35%, over the 30% target. Nothing can leave.
    expect(planWithdrawal({ depositedUsd: d(1000), debtUsd: d(320) })).toMatchObject({ ok: false, reason: "repay-first" });
  });

  it("never leaves the position above the cap", () => {
    for (const [dep, debt] of [[1000, 200], [300, 100], [5000, 1], [350, 122]] as Array<[number, number]>) {
      const p = planWithdrawal({ depositedUsd: d(dep), debtUsd: d(debt) });
      if (p.ok && !p.all) {
        expect(d(debt).div(d(dep).sub(p.usd)).lte("0.300000001")).toBe(true);
      }
    }
  });
});

describe("withdrawalStillSafe: re-checked at submit against the live position (review M1)", () => {
  it("passes a withdrawal that still fits under the 35% cap", () => {
    expect(withdrawalStillSafe({ depositedUsd: d(1000), debtUsd: d(200), withdrawUsd: d("333.33") })).toBe(true);
  });

  it("refuses the second of two withdrawals built from the same snapshot", () => {
    // The first $333.33 landed: $666.67 left, $200 owed. Another $333.33 would leave 200 / 333.34 = 60%.
    expect(withdrawalStillSafe({ depositedUsd: d("666.67"), debtUsd: d(200), withdrawUsd: d("333.33") })).toBe(false);
  });

  it("refuses a withdrawal after a draw raised the debt", () => {
    expect(withdrawalStillSafe({ depositedUsd: d(1000), debtUsd: d(300), withdrawUsd: d("333.33") })).toBe(false);
  });

  it("always allows when nothing is owed", () => {
    expect(withdrawalStillSafe({ depositedUsd: d(10), debtUsd: d(0), withdrawUsd: d(10) })).toBe(true);
  });

  it("refuses taking out more than is deposited while owing", () => {
    expect(withdrawalStillSafe({ depositedUsd: d(100), debtUsd: d(1), withdrawUsd: d(100) })).toBe(false);
  });
});
