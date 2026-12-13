import { createHash } from "node:crypto";
import type { Observation } from "@coredrive/protocol";

export { normaliseObservation, type NormalisedObservation } from "@coredrive/protocol";

export function dedupeKey(
  username: string,
  obs: Observation,
  lat: number,
  lon: number,
): string {
  const material = [
    username,
    obs.packetHash.toLowerCase(),
    obs.time,
    lat.toFixed(5),
    lon.toFixed(5),
    obs.heardId ?? "",
  ].join("|");
  return createHash("sha256").update(material).digest("hex");
}