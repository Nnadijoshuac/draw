import type { Address } from "@solana/kit";
import Decimal from "decimal.js";
import type { Portfolio, Quote, RiskBand } from "@draw/shared";
import type { SolanaRpc } from "./connection";
import { getObligationSummary, loadMarket, summariseReserve } from "./kamino";
import { baseUnitsForUsd, getAssetPrice, valueInUsd } from "./prices";
import { minorToBaseUnits } from "./amounts";
import {
  DEFAULT_POLICY,
  availableForDraw,
  healthFactor,
  liquidationPriceUsd,
  planDraw,
  riskBand,
  type RiskPolicy,
} from "./policy";
import { getTokenBalance } from "./tokens";
import { getPegStatus, type PegStatus } from "./pyth";

/**
 * Turns "I want to spend $40" into every number the user and the transaction
 * builder need.
 *
 * This runs server side and is re-run from scratch on every request. The
 * client's idea of what is affordable is a suggestion; what is spendable is
 * decided here, against freshly loaded reserve state, or not at all.
 */

export class DrawNotAllowedError extends Error {
  constructor(
    public readonly reason:
      | "below-minimum"
      | "exceeds-available"
      | "unhealthy"
      | "depegged",
    public readonly availableUsd: Decimal,
  ) {
    super(`Draw rejected: ${reason}`);
    this.name = "DrawNotAllowedError";
  }
}

export interface PortfolioParams {
  rpc: SolanaRpc;
  owner: Address;
  collateralMint: Address;
  debtMint: Address;
  policy?: RiskPolicy;
}

/**
 * What the user holds, what they owe, and what they can spend right now.
 *
 * `availableToSpendUsd` is the headline number in the UI, and it is capped by
 * our own policy rather than the protocol's. Showing someone the protocol
 * maximum would be showing them a number we will refuse to honour.
 */
export async function getPortfolio(params: PortfolioParams): Promise<Portfolio> {
  const { rpc, owner, collateralMint, debtMint, policy = DEFAULT_POLICY } = params;

  const { market } = await loadMarket(rpc, { refresh: true });
  const price = getAssetPrice(market, collateralMint);
  const balance = await getTokenBalance(rpc, collateralMint, owner);

  const walletValueUsd = valueInUsd(balance, price);

  // Collateral already posted still belongs to the user, so it counts toward
  // what they hold. Debt is what is actually outstanding on chain.
  const obligation = await getObligationSummary(rpc, owner, debtMint);
  const valueUsd = walletValueUsd.add(obligation.depositedUsd);
  const debtUsd = obligation.borrowedUsd;

  // Cash on hand. Priced from the same oracle as everything else rather than
  // assumed to be a dollar, so a depegged stablecoin shows as one.
  const debtPrice = getAssetPrice(market, debtMint);
  const cashUsd = valueInUsd(await getTokenBalance(rpc, debtMint, owner), debtPrice);

  // The same rule a quote enforces, so the headline number is one we honour.
  const available = availableForDraw(walletValueUsd, obligation.depositedUsd, debtUsd, policy);
  const reserve = await summariseReserve(rpc, market, collateralMint);
  // No reserve means no protocol threshold to measure against. Guessing one
  // (this used to fall back to 0.70, above Kamino's real 0.65) overstates how
  // safe the position is.
  if (!reserve) {
    throw new Error(`No Kamino reserve for ${collateralMint}`);
  }
  const threshold = reserve.liquidationThreshold;

  // Health is what Kamino liquidates on: collateral actually deposited against
  // the debt. Shares still sitting in the wallet do not protect the loan, so
  // counting them (as this used to) overstated health.
  const health = healthFactor(obligation.depositedUsd, debtUsd, threshold);

  return {
    owner,
    positions:
      balance > 0n
        ? [
            {
              mint: collateralMint,
              symbol: price.symbol,
              amount: new Decimal(balance.toString())
                .div(new Decimal(10).pow(price.decimals))
                .toFixed(price.decimals > 6 ? 6 : price.decimals),
              priceUsd: price.priceUsd.toFixed(2),
              valueUsd: valueUsd.toFixed(2),
            },
          ]
        : [],
    totalValueUsd: valueUsd.toFixed(2),
    debtUsd: debtUsd.toFixed(2),
    availableToSpendUsd: available.toFixed(2),
    healthFactor: health ? health.toFixed(2) : null,
    riskBand: riskBand(health, policy),

    cashUsd: cashUsd.toFixed(2),
    costToCloseUsd: debtUsd.toFixed(2),
    repayShortfallUsd: Decimal.max(debtUsd.sub(cashUsd), 0).toFixed(2),
    depositedUsd: obligation.depositedUsd.toFixed(2),
  };
}

export interface QuoteParams {
  rpc: SolanaRpc;
  sessionId: string;
  owner: Address;
  collateralMint: Address;
  debtMint: Address;
  /** What the merchant is charging, in USD. */
  amountUsd: Decimal;
  policy?: RiskPolicy;
}

export interface QuoteResult {
  quote: Quote;
  /** Collateral to lock, in base units, ready for the transaction builder. */
  collateralBaseUnits: bigint;
  /** Stablecoin to borrow, in base units. */
  borrowBaseUnits: bigint;
}

export async function buildQuote(params: QuoteParams): Promise<QuoteResult> {
  const {
    rpc,
    sessionId,
    owner,
    collateralMint,
    debtMint,
    amountUsd,
    policy = DEFAULT_POLICY,
  } = params;

  const { market } = await loadMarket(rpc, { refresh: true });

  const collateralPrice = getAssetPrice(market, collateralMint);
  const debtPrice = getAssetPrice(market, debtMint);

  const reserve = await summariseReserve(rpc, market, collateralMint);
  if (!reserve) {
    throw new Error(`No Kamino reserve for ${collateralMint}`);
  }
  if (!reserve.borrowable) {
    throw new Error(`Reserve for ${reserve.symbol} is not currently borrowable`);
  }

  const held = await getTokenBalance(rpc, collateralMint, owner);
  const heldValueUsd = valueInUsd(held, collateralPrice);

  // What is already deposited and owed. Kamino liquidates the whole obligation,
  // so every number below is about the whole position, not just this draw.
  // (This used to be a hardcoded zero: safety checklist S-5.)
  const obligation = await getObligationSummary(rpc, owner, debtMint);
  const existingDebtUsd = obligation.borrowedUsd;
  const depositedUsd = obligation.depositedUsd;

  // Is the collateral still worth what the lending market thinks it is?
  // Unreadable is not the same as healthy, so it stays null rather than zero.
  let peg: PegStatus | null = null;
  try {
    peg = await getPegStatus(rpc);
  } catch (error) {
    console.warn("[draw:peg] could not read the redemption rate", error);
  }

  const decision = planDraw({
    drawUsd: amountUsd,
    walletCollateralUsd: heldValueUsd,
    depositedUsd,
    debtUsd: existingDebtUsd,
    liquidationThreshold: reserve.liquidationThreshold,
    pegDriftPercent: peg?.driftPercent ?? null,
    policy,
  });

  if (!decision.ok) {
    throw new DrawNotAllowedError(decision.reason, decision.availableUsd);
  }

  // Lock only what this draw needs (or, if the position has drifted above the
  // cap, enough to bring it back), never the user's whole wallet, so a small
  // payment does not put an entire portfolio behind a liquidation line.
  const collateralBaseUnits = baseUnitsForUsd(decision.collateralUsd, collateralPrice);
  const collateralValueUsd = valueInUsd(collateralBaseUnits, collateralPrice);

  // Borrow, and pay, exactly the invoice in stablecoin units. The oracle's
  // USDC price is for risk maths only: at 1.0005 a $40.00 checkout would
  // otherwise send 39.98 USDC while the merchant is told $40.00 (review M2).
  const amountCents = amountUsd.mul(100);
  if (!amountCents.isInteger()) {
    throw new Error("Amounts must be whole cents");
  }
  const borrowBaseUnits = minorToBaseUnits(amountCents.toNumber(), debtPrice.decimals);

  // Whole position after the draw. Deposited collateral is converted back to
  // tokens at today's price; Draw's obligations hold this one collateral asset.
  const projectedDebt = existingDebtUsd.add(amountUsd);
  const projectedHealth = healthFactor(
    depositedUsd.add(collateralValueUsd),
    projectedDebt,
    reserve.liquidationThreshold,
  );
  const scale = new Decimal(10).pow(collateralPrice.decimals);
  const totalCollateralTokens = depositedUsd
    .div(collateralPrice.priceUsd)
    .add(new Decimal(collateralBaseUnits.toString()).div(scale));
  const liquidationPrice = liquidationPriceUsd(
    projectedDebt,
    totalCollateralTokens,
    reserve.liquidationThreshold,
  );

  const band: RiskBand = riskBand(projectedHealth, policy);

  const quote: Quote = {
    sessionId,
    amountUsd: amountUsd.toFixed(2),
    collateral: {
      mint: collateralMint,
      symbol: collateralPrice.symbol,
      amountRequired: new Decimal(collateralBaseUnits.toString())
        .div(new Decimal(10).pow(collateralPrice.decimals))
        .toFixed(6),
      valueUsd: collateralValueUsd.toFixed(2),
    },
    borrow: {
      mint: debtMint,
      amount: amountUsd.toFixed(2),
      aprPercent: reserve.borrowApr.mul(100).toFixed(2),
    },
    after: {
      healthFactor: projectedHealth ? projectedHealth.toFixed(2) : "0",
      liquidationPriceUsd: liquidationPrice.toFixed(2),
      riskBand: band,
    },
    fees: {
      // The fee payer sponsors network costs, and Draw takes nothing on top
      // during the hackathon build.
      networkFeeUsd: "0.00",
      drawFeeUsd: "0.00",
    },
    peg: peg
      ? {
          rate: peg.rate.toFixed(6),
          driftPercent: peg.driftPercent.toFixed(3),
          ageSeconds: peg.ageSeconds,
        }
      : null,
    expiresAt: new Date(
      Date.now() + policy.quoteTtlSeconds * 1000,
    ).toISOString(),
  };

  return { quote, collateralBaseUnits, borrowBaseUnits };
}

/** A quote past its expiry must never be signed — prices move. */
export function isQuoteExpired(quote: Quote): boolean {
  return new Date(quote.expiresAt).getTime() < Date.now();
}
