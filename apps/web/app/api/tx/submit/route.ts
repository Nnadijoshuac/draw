import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import Decimal from "decimal.js";
import { address } from "@solana/kit";
import { getObligationSummary, sponsorshipRecord, waitForConfirmation, withdrawalStillSafe } from "@draw/core";
import { chain } from "@/lib/chain";
import { publicEnv } from "@/lib/env";
import { coSignTransaction } from "@/lib/feePayer";
import { receiptFor, verify } from "@/lib/buildToken";
import { resolveMerchant } from "@/lib/merchants";
import { notifyMerchant } from "@/lib/webhooks";
import { handleApiError, jsonError } from "@/lib/api";

export const dynamic = "force-dynamic";

// The route waits up to 45s for confirmation. Without this, a host with a
// 10-15s default limit kills it mid-wait and the merchant is never told
// (review M3). Anything that still times out gets a receipt; see /api/tx/status.
export const maxDuration = 90;

const bodySchema = z.object({
  /** Base64 wire transaction, already signed by the user's wallet. */
  transaction: z.string().min(1),
  /** Returned by the build route alongside the transaction. */
  buildToken: z.string().min(1),
  // Older clients send these. They are ignored: the merchant, amount and
  // session now come from the build token, which the client cannot alter.
  sessionId: z.string().optional(),
  origin: z.string().optional(),
  amountMinor: z.number().optional(),
  currency: z.string().optional(),
  reference: z.string().optional(),
});

/**
 * POST /api/tx/submit
 *
 * The user has signed. We check this is a transaction Draw built, add the fee
 * payer signature, simulate, send, and wait for the cluster to confirm it.
 *
 * The build-token check comes before the fee payer signs anything. Without it
 * this route would co-sign whatever a client posted, including a transfer out
 * of the fee payer (safety checklist S-1).
 *
 * Simulation runs first, deliberately. A transaction that is going to fail
 * should fail here, where we can explain it, rather than on chain where the
 * user has already committed and sees only a signature that went nowhere.
 *
 * The merchant is told only once the payment is confirmed, and only with the
 * merchant and amount resolved at build time (S-2). That notification is what a
 * merchant should ship goods against, never the postMessage the browser gets.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) {
      return jsonError(400, "invalid_request", "That request was malformed.");
    }

    const check = verify(parsed.data.buildToken, parsed.data.transaction);
    if (!check.ok) {
      console.warn("[draw:submit] refused transaction:", check.reason);
      return check.reason === "expired"
        ? jsonError(400, "expired", "That took too long to confirm. Nothing was charged. Please try again.")
        : jsonError(403, "not_built_by_draw", "That transaction wasn't prepared by Draw. Nothing was charged.");
    }
    const { claims } = check;

    const { rpc } = chain();

    // A partial withdrawal was sized against a snapshot. Re-check it against
    // the position as it is now, before the fee payer signs, so a second
    // withdrawal or a draw that landed since can't take the loan above the
    // 35% cap (review M1).
    if (claims.kind === "withdraw" && claims.amountMinor) {
      const now = await getObligationSummary(rpc, address(claims.user), publicEnv.debtMint);
      const safe = withdrawalStillSafe({
        depositedUsd: now.depositedUsd,
        debtUsd: now.borrowedUsd,
        withdrawUsd: new Decimal(claims.amountMinor).div(100),
      });
      if (!safe) {
        return jsonError(
          409,
          "position_changed",
          "Your position changed since this was prepared, and taking these shares out now would leave your loan above Draw's limit. Nothing was taken out. Please start again.",
        );
      }
    }

    const signed = await coSignTransaction(parsed.data.transaction);

    const simulation = await rpc
      .simulateTransaction(signed, {
        encoding: "base64",
        replaceRecentBlockhash: false,
        sigVerify: false,
      })
      .send();

    if (simulation.value.err) {
      console.error("[draw:simulate]", simulation.value.err, simulation.value.logs);
      return jsonError(
        400,
        "simulation_failed",
        "That payment can't go through right now. Nothing was charged.",
      );
    }

    const signature = await rpc
      .sendTransaction(signed, {
        encoding: "base64",
        skipPreflight: true, // already simulated above
        maxRetries: 3n,
      })
      .send();

    // Accepted by a node is not the same as happened. Wait for it.
    const outcome = await waitForConfirmation(rpc, signature, BigInt(claims.lastValidBlockHeight));

    if (outcome === "failed") {
      return jsonError(400, "failed_on_chain", "That payment failed on the network. Nothing was charged.", {
        signature,
      });
    }
    if (outcome === "expired") {
      return jsonError(400, "expired", "That payment didn't go through in time. Nothing was charged. Please try again.", {
        signature,
      });
    }

    if (outcome === "confirmed" && claims.sponsoredLamports) {
      console.info(
        sponsorshipRecord({
          wallet: claims.user,
          lamports: BigInt(claims.sponsoredLamports),
          stage: "confirmed",
          sessionId: claims.sessionId,
          signature,
        }),
      );
    }

    // Tell the merchant, but only about a confirmed payment, and only the
    // merchant and amount resolved when the transaction was built.
    //
    // Awaited rather than fired and forgotten: serverless kills the process the
    // moment the response is returned, and a background promise dies with it.
    let notified = false;

    if (outcome === "confirmed" && claims.kind === "draw" && claims.merchantOrigin && claims.amountMinor) {
      const merchant = await resolveMerchant(claims.merchantOrigin);
      if (merchant) {
        const result = await notifyMerchant({
          merchant,
          sessionId: claims.sessionId ?? "checkout",
          reference: claims.sessionId,
          amountMinor: claims.amountMinor,
          currency: "USD",
          signature,
          paid: true,
        });
        notified = result.delivered;
      }
    }

    return NextResponse.json({
      signature,
      // "confirmed", or "timeout" when we stopped waiting and the outcome is
      // not yet known. The client says so instead of claiming success.
      status: outcome,
      // On timeout: hand the client a receipt. Posting it to /api/tx/status
      // finishes the job (merchant webhook, ledger) once it confirms.
      // Also when a merchant payment confirmed but the webhook failed, so
      // /api/tx/status can retry it.
      receipt:
        outcome === "timeout" || (claims.kind === "draw" && claims.merchantOrigin && !notified)
          ? receiptFor(signature, claims)
          : null,
      computeUnits: simulation.value.unitsConsumed?.toString() ?? null,
      // Whether the shop has been told yet. The payment stands either way.
      notified,
    });
  } catch (error) {
    return handleApiError(error);
  }
}
