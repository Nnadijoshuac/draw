import "server-only";

import {
  deriveBuildTokenKey,
  issueBuildToken,
  issueReceipt,
  verifyBuildToken,
  verifyReceipt,
  type BuildClaims,
  type ReceiptResult,
  type VerifyResult,
} from "@draw/core";
import { serverEnv } from "./env";

/**
 * The key is derived from the fee payer's secret, which the server already
 * holds, so rotating the fee payer also rotates every outstanding token and no
 * extra secret has to be created or stored. See packages/core/src/buildToken.ts.
 */
let cachedKey: Buffer | null = null;
function key(): Buffer {
  if (!cachedKey) cachedKey = deriveBuildTokenKey(serverEnv.feePayerSecretKey.trim());
  return cachedKey;
}

export function issueFor(
  unsignedWireBase64: string,
  claims: Omit<BuildClaims, "messageHash" | "issuedAt">,
): string {
  return issueBuildToken(key(), unsignedWireBase64, claims);
}

export function verify(token: string, signedWireBase64: string): VerifyResult {
  return verifyBuildToken(key(), token, signedWireBase64);
}

export function receiptFor(signature: string, claims: BuildClaims): string {
  return issueReceipt(key(), signature, claims);
}

export function readReceipt(token: string): ReceiptResult {
  return verifyReceipt(key(), token);
}
