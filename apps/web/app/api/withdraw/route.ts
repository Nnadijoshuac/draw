import { NextResponse, type NextRequest } from "next/server";
import { address } from "@solana/kit";
import Decimal from "decimal.js";
import { z } from "zod";
import {
  KAMINO_MAX_AMOUNT,
  buildWithdrawTransaction,
  getAssetPrice,
  getObligationSummary,
  loadMarket,
  planWithdrawal,
  tokensForUsdFloor,
} from "@draw/core";
import { chain } from "@/lib/chain";
import { publicEnv, serverEnv } from "@/lib/env";
import { getFeePayer } from "@/lib/feePayer";
import { handleApiError, jsonError } from "@/lib/api";
import { issueFor } from "@/lib/buildToken";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  owner: z.string().min(32),
  /** USD value of shares to take back, in cents. Omit for as much as is safe. */
  amountMinor: z.number().int().positive().optional(),
});

/**
 * POST /api/withdraw
 *
 * Give the user their shares back (safety checklist S-8).
 *
 * Nothing owed: every share, using Kamino's "all of it" amount so not a single
 * base unit is left behind. Debt still open: only what keeps the whole position
 * within Draw's cap, rounded down. Kamino would allow more; Draw doesn't, for
 * the same reason it lends at 35% and not at Kamino's limit.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) {
      return jsonError(400, "invalid_request", "That request was malformed.");
    }

    const { owner, amountMinor } = parsed.data;
    const { rpc } = chain();
    const user = address(owner);

    const obligation = await getObligationSummary(rpc, user, publicEnv.debtMint);
    const plan = planWithdrawal({
      depositedUsd: obligation.depositedUsd,
      debtUsd: obligation.borrowedUsd,
      requestedUsd: amountMinor ? new Decimal(amountMinor).div(100) : undefined,
    });

    if (!plan.ok) {
      return plan.reason === "nothing-deposited"
        ? jsonError(400, "nothing_deposited", "None of your shares are held right now.")
        : jsonError(
            400,
            "repay_first",
            "Your loan needs all the shares currently held. Repay some of it first, then you can take shares back.",
          );
    }

    let amount: string;
    if (plan.all) {
      amount = KAMINO_MAX_AMOUNT;
    } else {
      const { market } = await loadMarket(rpc, { refresh: true });
      const price = getAssetPrice(market, publicEnv.collateralMint);
      const tokens = tokensForUsdFloor(plan.usd, price.priceUsd, price.decimals);
      if (tokens <= 0n) {
        return jsonError(400, "too_small", "That's too small to withdraw.");
      }
      amount = tokens.toString();
    }

    const feePayer = await getFeePayer();
    const built = await buildWithdrawTransaction({
      rpc,
      user,
      collateralMint: publicEnv.collateralMint,
      amount,
      feePayer: feePayer.address,
      lookupTableAddresses: serverEnv.lookupTables,
    });

    return NextResponse.json({
      transaction: built.wireTransaction,
      buildToken: issueFor(built.wireTransaction, {
        kind: "withdraw",
        user: owner,
        sessionId: "withdraw",
        // Cents of collateral value, rounded up, so submit's re-check against
        // the live position errs on the side of refusing (review M1).
        // Omitted for "everything", which Kamino itself refuses while owing.
        ...(plan.all ? {} : { amountMinor: Number(plan.usd.mul(100).ceil().toFixed(0)) }),
        lastValidBlockHeight: built.lastValidBlockHeight.toString(),
      }),
      sizeBytes: built.sizeBytes,
      labels: built.labels,
      all: plan.all,
      withdrawUsd: plan.usd.toFixed(2),
    });
  } catch (error) {
    return handleApiError(error);
  }
}
