import type { Signature } from "@solana/kit";
import type { SolanaRpc } from "./connection";

export type ConfirmOutcome = "confirmed" | "failed" | "expired" | "timeout";

/** The two RPC calls confirmation needs, so tests can fake them. */
export type ConfirmRpc = Pick<SolanaRpc, "getSignatureStatuses" | "getBlockHeight">;

/**
 * Wait until a sent transaction is confirmed, has failed, or can no longer land.
 *
 * `sendTransaction` returning a signature means the node accepted it, not that
 * it happened. Anything that tells a merchant "paid", or tells a user "done",
 * waits for this first (safety checklist S-2 and S-17).
 *
 *   confirmed: landed without error at "confirmed" or "finalized"
 *   failed:    landed, but the program returned an error
 *   expired:   the blockhash passed its last valid height without it landing
 *   timeout:   we stopped waiting; the outcome is unknown, so say so
 */
export async function waitForConfirmation(
  rpc: ConfirmRpc,
  signature: string,
  lastValidBlockHeight: bigint,
  { pollMs = 1_000, timeoutMs = 45_000 }: { pollMs?: number; timeoutMs?: number } = {},
): Promise<ConfirmOutcome> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const { value } = await rpc
      .getSignatureStatuses([signature as Signature], { searchTransactionHistory: false } as never)
      .send();
    const status = value[0];

    if (status) {
      if (status.err) return "failed";
      if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
        return "confirmed";
      }
    } else {
      const height = await rpc.getBlockHeight({ commitment: "confirmed" } as never).send();
      if (BigInt(height) > lastValidBlockHeight) return "expired";
    }

    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  return "timeout";
}
