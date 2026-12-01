import {
  createKeyPairSignerFromBytes,
  getBase58Encoder,
  getBase64Encoder,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  partiallySignTransaction,
  type KeyPairSigner,
} from "@solana/kit";
import {
  KAMINO_MAX_AMOUNT,
  buildRepayTransaction,
  buildWithdrawTransaction,
  createChainClient,
  getObligationSummary,
  getTokenBalance,
  waitForConfirmation,
  type BuiltTransaction,
} from "@draw/core";
import { env } from "./env";

// The other half of the product, end to end on the fork:
//   1. optional partial repayment (exact amount), debt must fall by that much
//   2. full repayment with Kamino's max amount, debt must be exactly zero (S-9)
//   3. withdraw every share, deposits must be zero and the wallet gets them (S-8)
//
//   pnpm --filter @draw/scripts exec tsx src/e2e-repay.ts <user-secret-key> [partial-cents]
//
// Run a draw first (e2e-draw). Fork only: the keys here are the fork's test keys.

type Rpc = ReturnType<typeof createChainClient>["rpc"];

async function land(rpc: Rpc, built: BuiltTransaction, signers: KeyPairSigner[], label: string) {
  console.log(`\n${label}: ${built.labels.length} ixs, ${built.sizeBytes}/1232 bytes`);
  const decoded = getTransactionDecoder().decode(new Uint8Array(getBase64Encoder().encode(built.wireTransaction)));
  const wire = getBase64EncodedWireTransaction(await partiallySignTransaction(signers.map((s) => s.keyPair), decoded));

  const sim = await rpc.simulateTransaction(wire, { encoding: "base64", replaceRecentBlockhash: false, sigVerify: false }).send();
  if (sim.value.err) {
    console.error(`  simulation failed: ${JSON.stringify(sim.value.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    for (const log of sim.value.logs ?? []) console.error(`    ${log}`);
    process.exit(1);
  }

  const signature = await rpc.sendTransaction(wire, { encoding: "base64", skipPreflight: true }).send();
  const outcome = await waitForConfirmation(rpc, signature, built.lastValidBlockHeight);
  console.log(`  ${outcome}: ${signature}`);
  if (outcome !== "confirmed") process.exit(1);
}

function check(ok: boolean, what: string) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) process.exitCode = 1;
}

async function main(): Promise<void> {
  const [userSecret, partialCents] = process.argv.slice(2);
  if (!userSecret) {
    console.error("Usage: e2e-repay <user-secret-key> [partial-cents]");
    process.exit(1);
  }

  const { rpc } = createChainClient({ rpcUrl: env.rpcUrl });
  const user = await createKeyPairSignerFromBytes(new Uint8Array(getBase58Encoder().encode(userSecret)));
  const feePayer = await createKeyPairSignerFromBytes(
    new Uint8Array(getBase58Encoder().encode(process.env.FEE_PAYER_SECRET_KEY ?? "")),
  );
  const common = { rpc, user: user.address, feePayer: feePayer.address, lookupTableAddresses: env.lookupTables };

  const start = await getObligationSummary(rpc, user.address, env.debtMint);
  const walletSharesStart = await getTokenBalance(rpc, env.collateralMint, user.address);
  console.log(`owed       $${start.borrowedUsd.toFixed(6)}  (${start.borrowedBaseUnits} base units)`);
  console.log(`deposited  $${start.depositedUsd.toFixed(2)}`);
  if (start.borrowedBaseUnits === 0n) {
    console.log("\nNothing owed. Run a draw first.");
    return;
  }

  // 1. Partial repayment, exact amount.
  if (partialCents) {
    const partial = BigInt(partialCents) * 10_000n; // USDC: 6 decimals
    await land(rpc, await buildRepayTransaction({ ...common, debtMint: env.debtMint, amount: partial }), [user, feePayer], "partial repay");
    const mid = await getObligationSummary(rpc, user.address, env.debtMint);
    const fell = start.borrowedBaseUnits - mid.borrowedBaseUnits;
    // Interest accrues while we wait, so the drop is the repayment less a few units.
    check(fell <= partial && fell > partial - 1_000n, `debt fell by ~${partial} (fell ${fell})`);
    check(mid.borrowedBaseUnits > 0n, "position still open after a partial repayment");
  }

  // 2. Full repayment with Kamino's max amount: no dust.
  await land(rpc, await buildRepayTransaction({ ...common, debtMint: env.debtMint, amount: KAMINO_MAX_AMOUNT }), [user, feePayer], "full repay");
  const repaid = await getObligationSummary(rpc, user.address, env.debtMint);
  check(repaid.borrowedBaseUnits === 0n, `nothing owed (${repaid.borrowedBaseUnits} base units)`);

  // 3. Every share back.
  await land(rpc, await buildWithdrawTransaction({ ...common, collateralMint: env.collateralMint, amount: KAMINO_MAX_AMOUNT }), [user, feePayer], "withdraw all");
  const end = await getObligationSummary(rpc, user.address, env.debtMint);
  const walletSharesEnd = await getTokenBalance(rpc, env.collateralMint, user.address);
  check(end.depositedUsd.isZero(), `nothing deposited ($${end.depositedUsd.toFixed(2)})`);
  check(walletSharesEnd > walletSharesStart, `shares back in the wallet (${walletSharesStart} → ${walletSharesEnd})`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
