import { describe, expect, it } from "vitest";
import { checkSignature, waitForConfirmation, type ConfirmRpc } from "./confirm";

/** A fake RPC that replays a script of statuses and block heights. */
function fakeRpc(statuses: Array<{ confirmationStatus: string; err: unknown } | null>, heights: bigint[]): ConfirmRpc {
  let s = 0;
  let h = 0;
  return {
    getSignatureStatuses: () => ({
      send: async () => ({ value: [statuses[Math.min(s++, statuses.length - 1)] ?? null] }),
    }),
    getBlockHeight: () => ({
      send: async () => heights[Math.min(h++, heights.length - 1)]!,
    }),
  } as unknown as ConfirmRpc;
}

const opts = { pollMs: 1, timeoutMs: 1_000 };

describe("waitForConfirmation (S-2 / S-17)", () => {
  it("reports confirmed once the cluster confirms", async () => {
    const rpc = fakeRpc([null, { confirmationStatus: "processed", err: null }, { confirmationStatus: "confirmed", err: null }], [10n]);
    expect(await waitForConfirmation(rpc, "sig", 100n, opts)).toBe("confirmed");
  });

  it("treats finalized as confirmed", async () => {
    const rpc = fakeRpc([{ confirmationStatus: "finalized", err: null }], [10n]);
    expect(await waitForConfirmation(rpc, "sig", 100n, opts)).toBe("confirmed");
  });

  it("reports failed when the transaction landed with an error", async () => {
    const rpc = fakeRpc([{ confirmationStatus: "confirmed", err: { InstructionError: [3, "Custom"] } }], [10n]);
    expect(await waitForConfirmation(rpc, "sig", 100n, opts)).toBe("failed");
  });

  it("reports expired once the blockhash can no longer land", async () => {
    const rpc = fakeRpc([null], [99n, 100n, 101n]);
    expect(await waitForConfirmation(rpc, "sig", 100n, opts)).toBe("expired");
  });

  it("gives up with timeout rather than hanging", async () => {
    const rpc = fakeRpc([null], [10n]);
    expect(await waitForConfirmation(rpc, "sig", 100n, { pollMs: 1, timeoutMs: 20 })).toBe("timeout");
  });
});

/** Recent-status cache empty, but the transaction is in history: a lagging node. */
function laggingRpc(historyStatus: { confirmationStatus: string; err: unknown } | null, height: bigint): ConfirmRpc {
  return {
    getSignatureStatuses: (_sigs: unknown, config?: { searchTransactionHistory?: boolean }) => ({
      send: async () => ({ value: [config?.searchTransactionHistory ? historyStatus : null] }),
    }),
    getBlockHeight: () => ({ send: async () => height }),
  } as unknown as ConfirmRpc;
}

describe("no false 'expired' from a lagging node (review minor 3)", () => {
  it("returns confirmed when history shows it landed", async () => {
    const rpc = laggingRpc({ confirmationStatus: "finalized", err: null }, 101n);
    expect(await waitForConfirmation(rpc, "sig", 100n, opts)).toBe("confirmed");
  });
  it("returns failed when history shows it failed", async () => {
    const rpc = laggingRpc({ confirmationStatus: "finalized", err: { x: 1 } }, 101n);
    expect(await waitForConfirmation(rpc, "sig", 100n, opts)).toBe("failed");
  });
  it("still returns expired when history has nothing", async () => {
    expect(await waitForConfirmation(laggingRpc(null, 101n), "sig", 100n, opts)).toBe("expired");
  });
});

describe("checkSignature: later look-up for the timeout path (review M3)", () => {
  it("confirmed", async () => {
    expect(await checkSignature(laggingRpc({ confirmationStatus: "confirmed", err: null }, 1n), "sig")).toBe("confirmed");
  });
  it("failed", async () => {
    expect(await checkSignature(laggingRpc({ confirmationStatus: "confirmed", err: {} }, 1n), "sig")).toBe("failed");
  });
  it("pending while only processed", async () => {
    expect(await checkSignature(laggingRpc({ confirmationStatus: "processed", err: null }, 1n), "sig")).toBe("pending");
  });
  it("unknown when not found", async () => {
    expect(await checkSignature(laggingRpc(null, 1n), "sig")).toBe("unknown");
  });
});
