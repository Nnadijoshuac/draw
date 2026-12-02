import { beforeEach, describe, expect, it, vi } from "vitest";
import Decimal from "decimal.js";
import type { Address } from "@solana/kit";

/**
 * buildQuote and getPortfolio with the chain mocked out: the Kamino market,
 * balances and the peg feed are replaced, the policy and price maths are real.
 *
 * Scenario numbers: NVDAx at $100, Kamino liquidation threshold 65%, Draw cap 35%.
 */

const NVDAX = "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh" as Address;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" as Address;
const OWNER = "4D939xuRkkNst6KGTArf1bQWfvvQL2Ec5hrJGTxrbLPc" as Address;

const state = {
  usdcPrice: new Decimal(1),
  walletNvdaxBaseUnits: 0n,
  walletUsdcBaseUnits: 0n,
  obligation: { depositedUsd: new Decimal(0), borrowedUsd: new Decimal(0), borrowedBaseUnits: 0n },
};

vi.mock("./kamino", () => ({
  loadMarket: vi.fn(async () => ({ market: {}, marketAddress: "market" })),
  summariseReserve: vi.fn(async () => ({
    address: "reserve",
    mint: NVDAX,
    symbol: "NVDAx",
    decimals: 8,
    maxLtv: new Decimal("0.55"),
    liquidationThreshold: new Decimal("0.65"),
    borrowApr: new Decimal("0.08"),
    borrowable: true,
  })),
  getObligationSummary: vi.fn(async () => state.obligation),
}));

vi.mock("./prices", async (importOriginal) => {
  const real = await importOriginal<typeof import("./prices")>();
  return {
    ...real,
    getAssetPrice: vi.fn((_market: unknown, mint: Address) =>
      mint === NVDAX
        ? { mint, symbol: "NVDAx", decimals: 8, priceUsd: new Decimal(100) }
        : { mint, symbol: "USDC", decimals: 6, priceUsd: state.usdcPrice },
    ),
  };
});

vi.mock("./tokens", () => ({
  getTokenBalance: vi.fn(async (_rpc: unknown, mint: Address) =>
    mint === NVDAX ? state.walletNvdaxBaseUnits : state.walletUsdcBaseUnits,
  ),
}));

vi.mock("./pyth", () => ({
  getPegStatus: vi.fn(async () => ({
    rate: new Decimal(1),
    driftPercent: new Decimal(0),
    ageSeconds: 5,
  })),
}));

const { buildQuote, getPortfolio, DrawNotAllowedError } = await import("./quote");

const rpc = {} as Parameters<typeof buildQuote>[0]["rpc"];
const nvdax = (shares: number) => BigInt(shares) * 100_000_000n;

beforeEach(() => {
  state.usdcPrice = new Decimal(1);
  state.walletNvdaxBaseUnits = 0n;
  state.walletUsdcBaseUnits = 0n;
  state.obligation = { depositedUsd: new Decimal(0), borrowedUsd: new Decimal(0), borrowedBaseUnits: 0n };
});

const quote = (amountUsd: string) =>
  buildQuote({
    rpc,
    sessionId: "s1",
    owner: OWNER,
    collateralMint: NVDAX,
    debtMint: USDC,
    amountUsd: new Decimal(amountUsd),
  });

describe("buildQuote — first draw", () => {
  it("locks collateral at the 35% cap and borrows the exact amount", async () => {
    state.walletNvdaxBaseUnits = nvdax(10); // $1,000

    const { quote: q, collateralBaseUnits, borrowBaseUnits } = await quote("40");

    // $40 / 0.35 = $114.2857… of NVDAx at $100, rounded up.
    expect(collateralBaseUnits).toBe(114_285_715n);
    expect(borrowBaseUnits).toBe(40_000_000n);
    // health = 114.29 × 0.65 / 40
    expect(q.after.healthFactor).toBe("1.86");
    // liquidation when 1.14285715 NVDAx × 0.65 × P = 40 → P = $53.85
    expect(q.after.liquidationPriceUsd).toBe("53.85");
  });

  it("borrows and pays the exact invoice in USDC even when the oracle says USDC is not $1 (review M2)", async () => {
    state.walletNvdaxBaseUnits = nvdax(10);
    for (const price of ["1.0005", "0.9990"]) {
      state.usdcPrice = new Decimal(price);
      const { borrowBaseUnits } = await quote("40");
      // The merchant is told $40.00; it must receive exactly 40.000000 USDC.
      expect(borrowBaseUnits).toBe(40_000_000n);
    }
  });

  it("refuses an amount with fractions of a cent", async () => {
    state.walletNvdaxBaseUnits = nvdax(10);
    await expect(quote("40.001")).rejects.toThrow();
  });

  it("refuses more than 35% of what the wallet holds", async () => {
    state.walletNvdaxBaseUnits = nvdax(1); // $100 → $35 available
    await expect(quote("35.01")).rejects.toBeInstanceOf(DrawNotAllowedError);
    await expect(quote("35")).resolves.toBeDefined();
  });

  it("refuses draws under the $1 minimum", async () => {
    state.walletNvdaxBaseUnits = nvdax(10);
    await expect(quote("0.99")).rejects.toMatchObject({ reason: "below-minimum" });
  });
});

describe("buildQuote — user who already owes (safety checklist S-5)", () => {
  // Earlier draws: $1,000 deposited, $340 borrowed. NVDAx then fell 44%, so
  // the deposit is worth $560 and Kamino sees health 560 × 0.65 / 340 = 1.07.
  // That is below Draw's 1.25 danger line. The wallet still holds $1,000.
  beforeEach(() => {
    state.walletNvdaxBaseUnits = nvdax(10);
    state.obligation = {
      depositedUsd: new Decimal(560),
      borrowedUsd: new Decimal(340),
      borrowedBaseUnits: 340_000_000n,
    };
  });

  // Regression for S-5: buildQuote used to hardcode existingDebtUsd = 0 and
  // approve this, showing the slice's 1.86 health.
  it("refuses a new draw when the existing position is already below the amber line", async () => {
    await expect(quote("20")).rejects.toMatchObject({ reason: "unhealthy" });
  });
});

describe("buildQuote — healthy existing position (S-5)", () => {
  it("quotes the health and liquidation price of the whole position", async () => {
    // $1,000 deposited, $300 owed (30% LTV, health 2.17), $1,000 more in the wallet.
    state.walletNvdaxBaseUnits = nvdax(10);
    state.obligation = {
      depositedUsd: new Decimal(1000),
      borrowedUsd: new Decimal(300),
      borrowedBaseUnits: 300_000_000n,
    };

    const { quote: q, collateralBaseUnits } = await quote("100");

    // Position is under 35%, so only the slice is locked: $100 / 0.35.
    expect(collateralBaseUnits).toBe(285_714_286n);
    // (1,000 + 285.71) × 0.65 / 400 = 2.089. The slice alone would say 1.86.
    expect(q.after.healthFactor).toBe("2.09");
    // 400 / ((10 + 2.85714286) × 0.65) = $47.86. The slice alone would say $53.85.
    expect(q.after.liquidationPriceUsd).toBe("47.86");
  });

  it("tops the whole position back up to 35% when it has drifted above it", async () => {
    // $1,000 deposited, $380 owed: 38% LTV, health 1.71 (above amber, so allowed).
    state.walletNvdaxBaseUnits = nvdax(10);
    state.obligation = {
      depositedUsd: new Decimal(1000),
      borrowedUsd: new Decimal(380),
      borrowedBaseUnits: 380_000_000n,
    };

    const { quote: q, collateralBaseUnits } = await quote("20");

    // Needs (380 + 20) / 0.35 = $1,142.86 deposited in total → lock $142.86,
    // more than the $57.14 slice.
    expect(collateralBaseUnits).toBe(142_857_143n);
    // Whole position ends at exactly 35%: 0.65 / 0.35 = 1.857.
    expect(q.after.healthFactor).toBe("1.86");
  });

  it("refuses when the wallet can't cover the collateral needed", async () => {
    // Everything is already deposited; nothing left to lock.
    state.walletNvdaxBaseUnits = 0n;
    state.obligation = {
      depositedUsd: new Decimal(1000),
      borrowedUsd: new Decimal(100),
      borrowedBaseUnits: 100_000_000n,
    };
    await expect(quote("10")).rejects.toMatchObject({ reason: "exceeds-available" });
  });
});

describe("getPortfolio", () => {
  it("measures health on deposited collateral only, not wallet shares", async () => {
    // $1,000 in the wallet, $200 deposited, $70 owed.
    state.walletNvdaxBaseUnits = nvdax(10);
    state.obligation = {
      depositedUsd: new Decimal(200),
      borrowedUsd: new Decimal(70),
      borrowedBaseUnits: 70_000_000n,
    };

    const p = await getPortfolio({ rpc, owner: OWNER, collateralMint: NVDAX, debtMint: USDC });

    // 200 × 0.65 / 70 = 1.857. It used to count the wallet too: 1,200 × 0.65 / 70 = 11.14.
    expect(p.healthFactor).toBe("1.86");
    expect(p.riskBand).toBe("safe");
    expect(p.debtUsd).toBe("70.00");
    // The same number the quote will honour: min(35% of the wallet $350,
    // 35% of everything $420 less $70 owed = $350).
    expect(p.availableToSpendUsd).toBe("350.00");
  });

  it("has no health factor when nothing is owed", async () => {
    state.walletNvdaxBaseUnits = nvdax(1);
    const p = await getPortfolio({ rpc, owner: OWNER, collateralMint: NVDAX, debtMint: USDC });
    expect(p.healthFactor).toBeNull();
    expect(p.riskBand).toBe("none");
  });

  it("reports how much cash is missing to repay in full", async () => {
    state.walletUsdcBaseUnits = 25_000_000n;
    state.obligation = {
      depositedUsd: new Decimal(200),
      borrowedUsd: new Decimal(70),
      borrowedBaseUnits: 70_000_000n,
    };
    const p = await getPortfolio({ rpc, owner: OWNER, collateralMint: NVDAX, debtMint: USDC });
    expect(p.repayShortfallUsd).toBe("45.00");
    // Shares held as security are reported, so the UI can offer them back (S-8).
    expect(p.depositedUsd).toBe("200.00");
  });
});
