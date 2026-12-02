/**
 * Who may draw, and a record of every rent sponsorship.
 *
 * A first draw sends the user's wallet SOL to pay rent on their Kamino accounts
 * (SETUP_RENT_LAMPORTS). Anyone able to make fresh wallets could collect that
 * over and over (safety checklist S-3). During the beta only allowlisted
 * wallets may draw.
 *
 * Only *drawing* is gated. Repay, withdraw and send are never restricted: a
 * user must always be able to pay back and take their shares out, allowlist
 * or not.
 */

export function parseAllowlist(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean));
}

/**
 * Whether drawing needs the allowlist. Fails closed: in production it is always
 * required, whatever the flag says, so a deploy that forgot to set it cannot
 * hand rent top-ups to every fresh wallet (independent review, M4). Only a
 * local fork in development may run open.
 */
export function allowlistRequired({ flag, nodeEnv }: { flag: string | undefined; nodeEnv: string | undefined }): boolean {
  if (nodeEnv === "production") return true;
  return flag === "true";
}

export function canDraw(
  wallet: string,
  allowlist: Set<string>,
  { requireAllowlist }: { requireAllowlist: boolean },
): boolean {
  if (allowlist.size === 0) return !requireAllowlist;
  return allowlist.has(wallet);
}

/**
 * One line per sponsorship, written to the server log at build ("built") and
 * again once the transaction confirms ("confirmed"). It isn't a database, but
 * every lamport Draw gives away can be found and added up. Replace with a real
 * table before mainnet.
 */
export function sponsorshipRecord(params: {
  wallet: string;
  lamports: bigint;
  stage: "built" | "confirmed";
  sessionId?: string;
  signature?: string;
  at?: Date;
}): string {
  const { wallet, lamports, stage, sessionId, signature, at = new Date() } = params;
  const whole = lamports / 1_000_000_000n;
  const frac = (lamports % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return JSON.stringify({
    event: "rent_sponsorship",
    stage,
    wallet,
    lamports: lamports.toString(),
    sol: frac ? `${whole}.${frac}` : whole.toString(),
    ...(sessionId ? { sessionId } : {}),
    ...(signature ? { signature } : {}),
    at: at.toISOString(),
  });
}
