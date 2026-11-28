import { describe, expect, it } from "vitest";
import { USER_DATA_DELETIONS } from "../src/domain/userData.js";

describe("delete own data", () => {
  it("includes precise noise samples and published contacts", () => {
    const keys = USER_DATA_DELETIONS.map((item) => item.key);
    expect(keys).toContain("noiseSamples");
    expect(keys).toContain("repeaters");
  });

  it("covers every table that stores account data", () => {
    expect(USER_DATA_DELETIONS.map((item) => item.table).sort()).toEqual([
      "ingest_outbox",
      "noise_samples",
      "observations",
      "repeaters",
      "sessions",
    ]);
  });

  it("only uses allowlisted identifier columns", () => {
    for (const item of USER_DATA_DELETIONS) {
      expect(["user_id", "username", "owner_id"]).toContain(item.column);
    }
  });
});
