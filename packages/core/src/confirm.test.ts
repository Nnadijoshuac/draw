import { describe, expect, it } from "vitest";
import { waitForConfirmation, type ConfirmRpc } from "./confirm";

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
