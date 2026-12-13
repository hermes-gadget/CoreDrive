import { expect, it, vi } from "vitest";
import { handle } from "../src/message.js";

it("returns one error, recycles only the failed stream, and accepts the next commit", async () => {
  const release = vi.fn();
  const recycle = vi.fn();
  const fail = new Error("db unavailable");
  await handle(Promise.reject(fail), release, recycle);
  expect(release.mock.calls).toEqual([[fail]]);
  expect(recycle).toHaveBeenCalledTimes(1);
  let commit!: () => void;
  const next = handle(new Promise<void>(resolve => { commit = resolve; }), release, recycle);
  expect(release).toHaveBeenCalledTimes(1);
  commit();
  await next;
  expect(release.mock.calls).toEqual([[fail], []]);
  expect(recycle).toHaveBeenCalledTimes(1);
});
