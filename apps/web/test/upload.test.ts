import { afterEach, expect, it, vi } from "vitest";
import { upload } from "../src/lib/api.js";
import type { Observation } from "@coredrive/protocol";

afterEach(() => { vi.unstubAllGlobals(); });
const session = { id: crypto.randomUUID() };
const rows = Array<Observation>(3).fill({ type: "OBS", time: 1, lat: 1, lon: 1,
  routeType: 1, packetType: 5, hops: 0, hashSize: 1, path: [], packetHash: "ab" });
const receipt = { accepted: 1, duplicates: 1, rejected: 1, sessionId: session.id,
  statuses: ["accepted", "duplicate", "rejected"], errors: [{ index: 2, message: "stale" }] };

it("requires a complete receipt for this drive before settling rows", async () => {
  for (const override of [{ statuses: undefined }, { accepted: 2 }, { errors: [] },
    { errors: [{ index: 0, message: "wrong row" }] }, { sessionId: crypto.randomUUID() }]) {
    vi.stubGlobal("fetch", async () => Response.json({ ...receipt, ...override }, { status: 202 }));
    await expect(upload(session, rows, "fixture")).rejects.toThrow(/Incomplete/);
  }
  vi.stubGlobal("fetch", async () => Response.json(receipt, { status: 202 }));
  await expect(upload(session, rows, "fixture")).resolves.toEqual(receipt);
});
