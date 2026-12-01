import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { getBase64Encoder, getTransactionDecoder } from "@solana/kit";

/**
 * Build tokens: the fee payer only ever co-signs a transaction Draw built.
 *
 * Without this, /api/tx/submit would add the fee payer's signature to any
 * transaction a client posted. Anyone could then write a transfer *from* the
 * fee payer to themselves and have Draw sign it (safety checklist S-1).
 *
 * Every build route returns a token: an HMAC over the SHA-256 of the exact
 * transaction message it built, plus the facts that matter downstream (who,
 * which merchant, how much). Submit re-hashes the message it receives and
 * refuses anything that is not byte-for-byte what was built. Signatures are
 * outside the message, so the user signing does not change the hash.
 *
 * Stateless on purpose: serverless instances share no memory, and there is no
 * database yet. Replaying a token is harmless: it can only resubmit the same
 * transaction, which the network deduplicates.
 */

/** Long enough to sign on a phone; shorter than a blockhash survives anyway. */
export const BUILD_TOKEN_TTL_SECONDS = 120;

export interface BuildClaims {
  kind: "draw" | "repay" | "send" | "withdraw";
  /** The wallet that must sign. */
  user: string;
  sessionId?: string;
  /** Merchant to notify, resolved by the server at build time. */
  merchantOrigin?: string | null;
  /** What the merchant charged, resolved at build time. */
  amountMinor?: number;
  /** Lamports this transaction sends the user for account rent, if any (S-3). */
  sponsoredLamports?: string;
  /** Last block height the transaction's blockhash is valid for. */
  lastValidBlockHeight: string;
  /** Hex SHA-256 of the transaction message bytes. */
  messageHash: string;
  /** Unix seconds. */
  issuedAt: number;
}

export type VerifyResult =
  | { ok: true; claims: BuildClaims }
  | { ok: false; reason: "malformed" | "bad-signature" | "expired" | "mismatch" };

/**
 * Key for signing tokens, derived from secret material the server already
 * holds (the fee payer's secret), so no new secret has to be created. A
 * domain-separation prefix keeps the derived key unrelated to any signature
 * the fee payer makes.
 */
export function deriveBuildTokenKey(secretMaterial: string): Buffer {
  if (!secretMaterial) throw new Error("Build token key needs secret material");
  return createHash("sha256").update("draw/build-token/v1\0").update(secretMaterial).digest();
}

/** SHA-256 of the message bytes of a base64 wire transaction. */
export function messageHashOf(wireBase64: string): string {
  const tx = getTransactionDecoder().decode(new Uint8Array(getBase64Encoder().encode(wireBase64)));
  return createHash("sha256").update(Uint8Array.from(tx.messageBytes)).digest("hex");
}

function mac(key: Buffer, payload: string): Buffer {
  return createHmac("sha256", key).update(payload).digest();
}

export function issueBuildToken(
  key: Buffer,
  unsignedWireBase64: string,
  claims: Omit<BuildClaims, "messageHash" | "issuedAt">,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const full: BuildClaims = {
    ...claims,
    messageHash: messageHashOf(unsignedWireBase64),
    issuedAt: nowSeconds,
  };
  const payload = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
  return `${payload}.${mac(key, payload).toString("base64url")}`;
}

export function verifyBuildToken(
  key: Buffer,
  token: string,
  signedWireBase64: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): VerifyResult {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "malformed" };
  const [payload, given] = parts as [string, string];

  const expected = mac(key, payload);
  const presented = Buffer.from(given, "base64url");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return { ok: false, reason: "bad-signature" };
  }

  let claims: BuildClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as BuildClaims;
  } catch {
    return { ok: false, reason: "malformed" };
  }

  if (
    typeof claims.issuedAt !== "number" ||
    nowSeconds - claims.issuedAt > BUILD_TOKEN_TTL_SECONDS ||
    claims.issuedAt - nowSeconds > 30
  ) {
    return { ok: false, reason: "expired" };
  }

  let hash: string;
  try {
    hash = messageHashOf(signedWireBase64);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (hash !== claims.messageHash) return { ok: false, reason: "mismatch" };

  return { ok: true, claims };
}
