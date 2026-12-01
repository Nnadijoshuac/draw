import { NextResponse, type NextRequest } from "next/server";
import { address } from "@solana/kit";
import { z } from "zod";
import {
  buildRepayTransaction,
  getMintInfo,
  getObligationSummary,
  planRepayment,
} from "@draw/core";
import { chain } from "@/lib/chain";
import { publicEnv, serverEnv } from "@/lib/env";
import { getFeePayer } from "@/lib/feePayer";
import { handleApiError, jsonError } from "@/lib/api";
import { issueFor } from "@/lib/buildToken";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  owner: z.string().min(32),
  /** Minor units, or omitted to clear the whole balance. */
  amountMinor: z.number().int().positive().optional(),
});

/**
 * POST /api/repay
 *
 * Pay the debt back. The amount owed is read from chain rather than taken from
 * the request, so a client cannot under-repay its way into keeping the
 * collateral.
 *
 * NOTE: this repays only. Nothing in Draw withdraws the collateral afterwards;
 * see agents/docs/safety-checklist.md (S-8).
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) {
      return jsonError(400, "invalid_request", "That request was malformed.");
    }

    const { owner, amountMinor } = parsed.data;
    const { rpc } = chain();

    const obligation = await getObligationSummary(
      rpc,
      address(owner),
      publicEnv.debtMint,
    );

    if (obligation.borrowedBaseUnits === 0n) {
      return jsonError(400, "nothing_owed", "You don't owe anything right now.");
    }

    // Never repay more than is owed, and default to clearing it entirely.
    // Integer maths in the debt mint's own decimals, and the USD figure is
    // what this repayment covers: a partial repayment used to report the
    // whole debt.
    const { decimals } = await getMintInfo(rpc, publicEnv.debtMint);
    const plan = planRepayment({
      amountMinor,
      owedBaseUnits: obligation.borrowedBaseUnits,
      owedUsd: obligation.borrowedUsd,
      decimals,
    });
    const amount = plan.amount;

    const feePayer = await getFeePayer();

    const built = await buildRepayTransaction({
      rpc,
      user: address(owner),
      debtMint: publicEnv.debtMint,
      amount,
      feePayer: feePayer.address,
      lookupTableAddresses: serverEnv.lookupTables,
    });

    return NextResponse.json({
      transaction: built.wireTransaction,
      buildToken: issueFor(built.wireTransaction, {
        kind: "repay",
        user: owner,
        sessionId: "repay",
        lastValidBlockHeight: built.lastValidBlockHeight.toString(),
      }),
      sizeBytes: built.sizeBytes,
      labels: built.labels,
      repaidUsd: plan.repaidUsd.toFixed(2),
      full: plan.full,
    });
  } catch (error) {
    return handleApiError(error);
  }
}
