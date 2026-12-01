import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import { toBaseUnits, toDecimalString } from "@draw/shared";
import { baseUnitsForUsd, valueInUsd, type AssetPrice } from "./prices";

const nvdax = (priceUsd: string, decimals = 8): AssetPrice => ({
  mint: "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh" as AssetPrice["mint"],
  symbol: "NVDAx",
  decimals,
  priceUsd: new Decimal(priceUsd),
});

describe("toBaseUnits / toDecimalString", () => {
  it("round-trips USDC amounts", () => {
    expect(toBaseUnits("40.00", 6)).toBe(40_000_000n);
    expect(toDecimalString(40_000_000n, 6)).toBe("40");
    expect(toDecimalString(40_012_345n, 6)).toBe("40.012345");
  });

  it("truncates extra precision rather than rounding up", () => {
    expect(toBaseUnits("0.0000019", 6)).toBe(1n);
  });

  it("handles leading-dot and whole numbers", () => {
    expect(toBaseUnits(".5", 6)).toBe(500_000n);
    expect(toBaseUnits("7", 0)).toBe(7n);
  });

  it("rejects things that are not decimals", () => {
    for (const bad of ["", "-", "1e6", "1,000", "abc", "1.2.3"]) {
      expect(() => toBaseUnits(bad, 6)).toThrow();
    }
  });

  it("accepts negatives, so callers must reject them for amounts", () => {
    // Documented, not a bug: every route validates positivity with zod first.
    expect(toBaseUnits("-1", 6)).toBe(-1_000_000n);
  });
});

describe("collateral sizing", () => {
  it("rounds collateral up so the position is never under-collateralised", () => {
    // $114.29 of collateral at $139.72 = 0.81799312... NVDAx
    const units = baseUnitsForUsd(new Decimal("114.29"), nvdax("139.72"));
    expect(units).toBe(81_799_313n);
    expect(valueInUsd(units, nvdax("139.72")).gte("114.29")).toBe(true);
  });

  it("is exact when the division is exact", () => {
    expect(baseUnitsForUsd(new Decimal("100"), nvdax("100"))).toBe(100_000_000n);
  });

  it("refuses a zero or negative price instead of sizing infinite collateral", () => {
    expect(() => baseUnitsForUsd(new Decimal("10"), nvdax("0"))).toThrow();
    expect(() => baseUnitsForUsd(new Decimal("10"), nvdax("-1"))).toThrow();
  });

  it("respects the token's decimals", () => {
    expect(valueInUsd(1_000_000n, nvdax("2", 6)).toString()).toBe("2");
    expect(valueInUsd(1_000_000n, nvdax("2", 8)).toString()).toBe("0.02");
  });
});
