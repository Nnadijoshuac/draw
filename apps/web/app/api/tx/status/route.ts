import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { checkSignature, sponsorshipRecord } from "@draw/core";
import { chain } from "@/lib/chain";
import { readReceipt } from "@/lib/buildToken";
import { resolveMerchant } from "@/lib/merchants";
import { notifyMerchant } from "@/lib/webhooks";
import { handleApiError, jsonError } from "@/lib/api";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ receipt: z.string().min(1) });

/**
 * POST /api/tx/status
 *
 * Finishes a payment that /api/tx/submit stopped waiting for (review M3).
 * The receipt is server-signed and binds the signature that was sent to the
 * merchant and amount resolved at build time, so the client cannot redirect
 * or inflate the notification. Once the signature is confirmed, the merchant
 * is told. Calling this more than once can notify more than once; the webhook
 * event id is derived from the signature, so merchants deduplicate on it.
 */
export async function POST(request: NextRequest) {
  try {
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) {
      return jsonError(400, "invalid_request", "That request was malformed.");
    }

    const receipt = readReceipt(parsed.data.receipt);
    if (!receipt.ok) {
      return jsonError(403, "bad_receipt", "That receipt isn't valid.");
    }
    const { signature, claims } = receipt;

    const { rpc } = chain();
    const state = await checkSignature(rpc, signature);

    let notified = false;
    if (state === "confirmed") {
      if (claims.sponsoredLamports) {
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
      if (claims.kind === "draw" && claims.merchantOrigin && claims.amountMinor) {
        const merchant = await resolveMerchant(claims.merchantOrigin);
        if (merchant) {
          const result = await notifyMerchant({
            merchant,
            sessionId: claims.sessionId ?? "checkout",
            reference: claims.sessionId,
            amountMinor: claims.amountMinor,
            currency: "USD",
            signature: signature as Parameters<typeof notifyMerchant>[0]["signature"],
            paid: true,
          });
          notified = result.delivered;
        }
      }
    }

    // "unknown" can mean not yet seen, or never landed. The client keeps
    // checking for a while; after the blockhash expires it is safe to retry.
    return NextResponse.json({ signature, status: state, notified });
  } catch (error) {
    return handleApiError(error);
  }
}
