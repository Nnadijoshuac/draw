import { describe, expect, it } from "vitest";
import { allowlistRequired, canDraw, parseAllowlist, sponsorshipRecord } from "./access";

const A = "4D939xuRkkNst6KGTArf1bQWfvvQL2Ec5hrJGTxrbLPc";
const B = "12SB1RzAufFsGdDK4AtezQazkQ2SyxaBhcfsE9r5no9u";

describe("beta allowlist (S-3, S-4)", () => {
  it("parses a comma or whitespace separated list", () => {
    expect(parseAllowlist(` ${A}, ${B}\n`)).toEqual(new Set([A, B]));
  });

  it("is open when no list is configured (local fork)", () => {
    expect(canDraw(A, parseAllowlist(undefined), { requireAllowlist: false })).toBe(true);
  });

  it("is closed when a list is required but missing (production beta fails closed)", () => {
    expect(canDraw(A, parseAllowlist(undefined), { requireAllowlist: true })).toBe(false);
    expect(canDraw(A, parseAllowlist(""), { requireAllowlist: true })).toBe(false);
  });

  it("lets listed wallets draw and refuses everyone else", () => {
    const list = parseAllowlist(A);
    expect(canDraw(A, list, { requireAllowlist: true })).toBe(true);
    expect(canDraw(B, list, { requireAllowlist: true })).toBe(false);
  });
});

describe("sponsorship ledger record", () => {
  it("records who got how much rent, and when", () => {
    const rec = sponsorshipRecord({ wallet: A, lamports: 50_000_000n, stage: "built", sessionId: "s1", at: new Date("2026-12-02T00:00:00Z") });
    expect(JSON.parse(rec)).toEqual({
      event: "rent_sponsorship",
      stage: "built",
      wallet: A,
      lamports: "50000000",
      sol: "0.05",
      sessionId: "s1",
      at: "2026-12-02T00:00:00.000Z",
    });
  });
});

describe("allowlistRequired: fails closed in production (review M4)", () => {
  it("is required in production even if the flag is unset", () => {
    expect(allowlistRequired({ flag: undefined, nodeEnv: "production" })).toBe(true);
  });
  it("is required in production even if the flag says false", () => {
    expect(allowlistRequired({ flag: "false", nodeEnv: "production" })).toBe(true);
  });
  it("is required whenever the flag says true", () => {
    expect(allowlistRequired({ flag: "true", nodeEnv: "development" })).toBe(true);
  });
  it("is open on a local fork in development with no flag", () => {
    expect(allowlistRequired({ flag: undefined, nodeEnv: "development" })).toBe(false);
  });
});
