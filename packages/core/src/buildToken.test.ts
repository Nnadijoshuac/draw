import { describe, expect, it } from "vitest";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
} from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { createNoopSigner } from "@solana/kit";
import {
  BUILD_TOKEN_TTL_SECONDS,
  deriveBuildTokenKey,
  issueBuildToken,
  issueReceipt,
  messageHashOf,
  RECEIPT_TTL_SECONDS,
  verifyReceipt,
  verifyBuildToken,
  type BuildClaims,
} from "./buildToken";

/**
 * S-1: the fee payer must only ever co-sign a transaction Draw built.
 *
 * Every test here uses throwaway keypairs generated in memory for the test
 * run. No real key is read or stored.
 */

const KEY = deriveBuildTokenKey("test-only-secret-material");
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" as Blockhash;

async function buildTx(feePayer: Address, from: Address, to: Address, lamports: bigint) {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: BLOCKHASH, lastValidBlockHeight: 100n }, m),
    (m) =>
      appendTransactionMessageInstructions(
        [getTransferSolInstruction({ source: createNoopSigner(from), destination: to, amount: lamports })],
        m,
      ),
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

async function signAs(wire: string, signer: Awaited<ReturnType<typeof generateKeyPairSigner>>) {
  const tx = getTransactionDecoder().decode(new Uint8Array(getBase64Encoder().encode(wire)));
  return getBase64EncodedWireTransaction(await partiallySignTransaction([signer.keyPair], tx));
}

async function scenario() {
  const feePayer = await generateKeyPairSigner();
  const user = await generateKeyPairSigner();
  const merchant = await generateKeyPairSigner();
  const built = await buildTx(feePayer.address, user.address, merchant.address, 1_000n);
  const claims: Omit<BuildClaims, "messageHash" | "issuedAt"> = {
    kind: "draw",
    user: user.address,
    sessionId: "order-42",
    merchantOrigin: "https://shop.example",
    amountMinor: 4000,
    lastValidBlockHeight: "100",
  };
  const now = 1_700_000_000;
  const token = issueBuildToken(KEY, built, claims, now);
  return { feePayer, user, merchant, built, token, now };
}

describe("build tokens (safety checklist S-1)", () => {
  it("accepts the exact transaction Draw built, after the user signs it", async () => {
    const { built, token, user, now } = await scenario();
    const signed = await signAs(built, user);
    const result = verifyBuildToken(KEY, token, signed, now + 5);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // The merchant and amount come from the token, not from the request.
      expect(result.claims.merchantOrigin).toBe("https://shop.example");
      expect(result.claims.amountMinor).toBe(4000);
    }
  });

  it("refuses a different transaction presented with a real token (fee-payer drain)", async () => {
    const { feePayer, user, token, now } = await scenario();
    // Attacker's own transaction: the fee payer sends SOL to the attacker.
    // Only the fee payer has to sign it, which is the whole point of the attack.
    const drain = await buildTx(feePayer.address, feePayer.address, user.address, 5_000_000_000n);
    expect(verifyBuildToken(KEY, token, drain, now + 5)).toMatchObject({ ok: false, reason: "mismatch" });
  });

  it("refuses a transaction with no token at all", async () => {
    const { built, user, now } = await scenario();
    const signed = await signAs(built, user);
    expect(verifyBuildToken(KEY, "", signed, now)).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("refuses a token whose claims were edited (e.g. a bigger amount)", async () => {
    const { built, token, user, now } = await scenario();
    const [payload, mac] = token.split(".");
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
    claims.amountMinor = 50_000;
    const forged = `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${mac}`;
    const signed = await signAs(built, user);
    expect(verifyBuildToken(KEY, forged, signed, now + 5)).toMatchObject({ ok: false, reason: "bad-signature" });
  });

  it("refuses a token signed with a different key", async () => {
    const { built, token, user, now } = await scenario();
    const signed = await signAs(built, user);
    const otherKey = deriveBuildTokenKey("another-environment");
    expect(verifyBuildToken(otherKey, token, signed, now + 5)).toMatchObject({ ok: false, reason: "bad-signature" });
  });

  it("refuses an expired token", async () => {
    const { built, token, user, now } = await scenario();
    const signed = await signAs(built, user);
    expect(verifyBuildToken(KEY, token, signed, now + BUILD_TOKEN_TTL_SECONDS + 1)).toMatchObject({
      ok: false,
      reason: "expired",
    });
  });

  it("hashes the message only, so signatures don't change it", async () => {
    const { built, user } = await scenario();
    expect(messageHashOf(await signAs(built, user))).toBe(messageHashOf(built));
  });
});

describe("receipts: finishing a payment after the submit wait timed out (review M3)", () => {
  const claims: BuildClaims = {
    kind: "draw",
    user: "4D939xuRkkNst6KGTArf1bQWfvvQL2Ec5hrJGTxrbLPc",
    sessionId: "s1",
    merchantOrigin: "https://shop.test",
    amountMinor: 4000,
    lastValidBlockHeight: "100",
    messageHash: "ab".repeat(32),
    issuedAt: 1_000,
  };

  it("round-trips the signature and the build-time claims", () => {
    const token = issueReceipt(KEY, "SIG", claims, 2_000);
    const result = verifyReceipt(KEY, token, 2_000 + 60);
    expect(result).toEqual({ ok: true, signature: "SIG", claims });
  });

  it("rejects an edited receipt (different amount)", () => {
    const token = issueReceipt(KEY, "SIG", claims, 2_000);
    const [payload, mac] = token.split(".") as [string, string];
    const body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    body.claims.amountMinor = 999_999;
    const forged = `${Buffer.from(JSON.stringify(body)).toString("base64url")}.${mac}`;
    expect(verifyReceipt(KEY, forged, 2_000)).toMatchObject({ ok: false, reason: "bad-signature" });
  });

  it("expires", () => {
    const token = issueReceipt(KEY, "SIG", claims, 2_000);
    expect(verifyReceipt(KEY, token, 2_000 + RECEIPT_TTL_SECONDS + 1)).toMatchObject({ ok: false, reason: "expired" });
  });

  it("a build token is not a receipt, and a receipt is not a build token", async () => {
    const { built: wire } = await scenario();
    const build = issueBuildToken(KEY, wire, { kind: "draw", user: claims.user, lastValidBlockHeight: "1" }, 2_000);
    expect(verifyReceipt(KEY, build, 2_000).ok).toBe(false);
    const receipt = issueReceipt(KEY, "SIG", claims, 2_000);
    expect(verifyBuildToken(KEY, receipt, wire, 2_000).ok).toBe(false);
  });
});
